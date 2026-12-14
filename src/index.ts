#!/usr/bin/env node
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import { constants, openSync } from 'node:fs'
import { access, appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { cpus, freemem, homedir, hostname, platform, totalmem } from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import { stdin as stdinStream, stdout as stdoutStream } from 'node:process'
import { HEARTBEAT_MS, nextDelayMs } from './backoff.js'
import { recommendedConcurrency } from './capacity.js'
import { once } from './once.js'
import { installChromium, isChromiumReady } from './chromium.js'
import { assessLoadTarget, confirmLoadTarget, loadAllowedHosts } from './loadTarget.js'
import { runLoadTest } from './loadTest.js'
import { normalizeScenario } from './loadTestTypes.js'
import {
  canonicalId,
  effectiveGrants,
  GRANTS,
  identityFromEnrollment,
  isGrant,
  screenHeartbeat,
  type AgentCommand,
  type Grant,
  type StartCommand,
  type StartDbProxyCommand,
  type StartLoadTestCommand,
} from './commands.js'
import { installRoot, publishedInstallationProblem, shouldAttemptUpdate, updateInstallation, type UpdateState } from './update.js'
import { describeRequestFailure, httpFailureMessage, REQUEST_TIMEOUT_MS } from './connection.js'
import {
  CLOUDFLARED_UPDATE_EVERY_MS,
  cloudflaredBlockReason,
  readCloudflaredVersion,
  updateCloudflared,
} from './cloudflared.js'

const VERSION = '0.5.7'
const CONFIG_DIR = path.join(homedir(), '.dockploy-agent')
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json')
const PID_PATH = path.join(CONFIG_DIR, 'agent.pid')
const LOG_PATH = path.join(CONFIG_DIR, 'agent.log')
const UPDATE_STATE_PATH = path.join(CONFIG_DIR, 'update.json')
const AUDIT_PATH = path.join(CONFIG_DIR, 'audit.log')

interface AgentConfig {
  serverUrl: string
  token: string
  refreshToken?: string
  connectorId?: string
  tenantId?: string
  grants?: Grant[]
}

interface ManagedProcess {
  child: ChildProcess
  stopping: boolean
}

interface ManagedDbProxy {
  server: net.Server
  sockets: Set<net.Socket>
  stopping: boolean
  localPort?: number
  engine?: string
  reachable?: boolean
  probing?: boolean
}

const processes = new Map<string, ManagedProcess>()
const dbProxies = new Map<string, ManagedDbProxy>()
// ponytail: evita repetir la misma línea en cada latido. Crece con los recursos
// de esta ejecución y se vacía al reiniciar el proceso.
const auditedRuns = new Set<string>()
const announced = new Set<string>()
let chromiumReady = false
let installingChromium = false
let activeLoadTest: { runId: string; abort: AbortController } | undefined

function usage(): void {
  console.log(`Dockploy Agent ${VERSION}

Uso:
  dockploy-agent login <URL_DOCKPLOY> <EMAIL_O_NOMBRE>
  dockploy-agent configure <URL_DOCKPLOY> <TOKEN_EQUIPO>
  dockploy-agent start          Arranca en segundo plano
  dockploy-agent stop           Detiene el proceso en segundo plano
  dockploy-agent update         Descarga la última versión y reinicia
  dockploy-agent logs           Muestra el registro
  dockploy-agent run            Arranca en primer plano (ocupa la terminal)
  dockploy-agent prepare        Instala Chromium para simulaciones de carga
  dockploy-agent allow [permiso...]
  dockploy-agent deny [permiso...]
  dockploy-agent status         Dice si el proceso corre y si Dockploy acepta el equipo

Permisos locales: tunnel, db-proxy, load-test.
Sin confirmación en este equipo no se abre una base ni se lanza una simulación.
Los túneles quedan confirmados al emparejar. El agente se actualiza solo.
La simulación solo abre un host público confirmado aquí:
  dockploy-agent allow-load-test https://tu-app.ejemplo

Con start puedes cerrar la terminal: el agente sigue corriendo.
Funciona desde cualquier carpeta y se actualiza solo cuando Dockploy lo pide.
El login usa tu cuenta un momento para crear el token del equipo y no guarda la sesión.

La contraseña del login se pide en la terminal, sin eco. Para un solo uso sin terminal:
  DOCKPLOY_PASSWORD='…' dockploy-agent login <URL> <EMAIL>

Ejemplo:
  dockploy-agent login https://dockployback.gaolania.com.es ana@empresa.com
  dockploy-agent start`)
}

function normalizeServerUrl(value: string): string {
  const url = new URL(value)
  const local = ['localhost', '127.0.0.1', '::1'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error('Dockploy debe usar HTTPS (solo localhost puede usar HTTP)')
  }
  return url.toString().replace(/\/$/, '')
}

async function writeConfig(config: AgentConfig): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 })
  await writeFile(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 })
}

async function saveConfig(config: AgentConfig): Promise<void> {
  if (!config.token.startsWith('dcp_')) throw new Error('El token del equipo no es válido')
  await writeConfig({ ...config, serverUrl: normalizeServerUrl(config.serverUrl) })
}

async function loadConfig(): Promise<AgentConfig> {
  const raw = await readFile(CONFIG_PATH, 'utf8').catch(() => '')
  if (!raw) throw new Error('Agente no configurado. Ejecuta dockploy-agent login <URL> <EMAIL>')
  const parsed = JSON.parse(raw) as Partial<AgentConfig>
  if (!parsed.serverUrl || !parsed.token) throw new Error('Configuración del agente incompleta')
  const connectorId = canonicalId(parsed.connectorId)
  const tenantId = canonicalId(parsed.tenantId)
  return {
    serverUrl: normalizeServerUrl(parsed.serverUrl),
    token: parsed.token,
    refreshToken: parsed.refreshToken,
    ...(connectorId && tenantId ? { connectorId, tenantId } : {}),
    ...(Array.isArray(parsed.grants) ? { grants: effectiveGrants(parsed.grants) } : {}),
  }
}

async function postJson<T>(
  serverUrl: string,
  endpoint: string,
  body: unknown,
  bearer?: string,
): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${serverUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw new Error(describeRequestFailure(error, endpoint))
  }
  const payload = await response.json().catch(() => ({})) as { error?: string }
  if (!response.ok) {
    throw new Error(httpFailureMessage(response.status, endpoint, payload.error))
  }
  return payload as T
}

async function enrollDevice(
  serverUrl: string,
  accessToken: string,
  name: string,
): Promise<{ token: string; connectorId: string; tenantId: string }> {
  const enrolled = await postJson<{ token: string; connector: unknown }>(
    serverUrl,
    '/api/remote-connectors/enroll',
    { name },
    accessToken,
  )
  if (!enrolled.token?.startsWith('dcp_')) throw new Error('Dockploy no devolvió un token de equipo')
  return { token: enrolled.token, ...identityFromEnrollment(enrolled.connector) }
}

/** La sesión de usuario no se queda en el equipo: con ella el código local llamaría a Dockploy como el usuario. */
async function discardUserSession(config: AgentConfig): Promise<AgentConfig> {
  if (!config.refreshToken) return config
  try {
    const session = await postJson<{ accessToken: string }>(
      config.serverUrl,
      '/api/auth/refresh',
      { refreshToken: config.refreshToken },
    )
    await postJson(config.serverUrl, '/api/auth/logout', {}, session.accessToken)
  } catch {
    // Si el token ya no vale, basta con borrarlo del disco.
  }
  const next: AgentConfig = {
    serverUrl: config.serverUrl,
    token: config.token,
    ...(config.connectorId && config.tenantId
      ? { connectorId: config.connectorId, tenantId: config.tenantId }
      : {}),
    ...(config.grants ? { grants: config.grants } : {}),
  }
  await writeConfig(next)
  return next
}

async function readHiddenPassword(): Promise<string> {
  const fromEnv = process.env.DOCKPLOY_PASSWORD
  if (fromEnv) {
    delete process.env.DOCKPLOY_PASSWORD
    return fromEnv
  }
  if (!stdinStream.isTTY) {
    const chunks: Buffer[] = []
    for await (const chunk of stdinStream) chunks.push(Buffer.from(chunk))
    return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '')
  }
  stdoutStream.write('Contraseña: ')
  stdinStream.setRawMode(true)
  stdinStream.resume()
  return new Promise((resolve, reject) => {
    let value = ''
    const cleanup = () => {
      stdinStream.off('data', onData)
      stdinStream.setRawMode(false)
    }
    const onData = (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      if (text.includes('\u0003')) {
        cleanup()
        reject(new Error('Cancelado'))
        return
      }
      if (text.includes('\r') || text.includes('\n') || text.includes('\u0004')) {
        cleanup()
        stdoutStream.write('\n')
        resolve(value)
        return
      }
      if (text === '\u007f' || text === '\b') {
        value = value.slice(0, -1)
        return
      }
      if (text.startsWith('\u001b')) return
      value += text
    }
    stdinStream.on('data', onData)
  })
}

async function loginAndEnroll(serverUrl: string, identifier: string, password: string): Promise<void> {
  const url = normalizeServerUrl(serverUrl)
  const session = await postJson<{ accessToken: string; refreshToken: string }>(
    url,
    '/api/auth/login',
    { email: identifier, password },
  )
  const enrolled = await enrollDevice(url, session.accessToken, hostname())
  await postJson(url, '/api/auth/logout', {}, session.accessToken).catch(() => undefined)
  let grants: Grant[] = ['tunnel']
  const previous = await loadConfig().catch(() => null)
  if (
    previous?.connectorId === enrolled.connectorId
    && previous.tenantId === enrolled.tenantId
    && previous.grants
  ) {
    grants = previous.grants
  }
  await saveConfig({
    serverUrl: url,
    token: enrolled.token,
    connectorId: enrolled.connectorId,
    tenantId: enrolled.tenantId,
    grants,
  })
}

async function api<T>(
  config: AgentConfig,
  endpoint: string,
  init: RequestInit = {},
): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${config.serverUrl}${endpoint}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json',
        ...(init.headers || {}),
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw new Error(describeRequestFailure(error, endpoint))
  }
  const body = await response.json().catch(() => ({})) as { error?: string }
  if (!response.ok) {
    const retryAfter = Number(response.headers.get('retry-after'))
    throw Object.assign(new Error(httpFailureMessage(response.status, endpoint, body.error)), {
      statusCode: response.status,
      retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
    })
  }
  return body as T
}

async function reportStatus(
  config: AgentConfig,
  tunnelId: string,
  status: 'starting' | 'running' | 'error' | 'stopped',
  error?: string,
): Promise<void> {
  await api(config, `/api/remote-agent/tunnels/${tunnelId}/status`, {
    method: 'POST',
    body: JSON.stringify({ status, error }),
  }).catch((statusError) => {
    console.error(`[${tunnelId}] No se pudo reportar estado:`, statusError.message)
  })
}

async function portIsOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    const done = (result: boolean) => {
      socket.destroy()
      resolve(result)
    }
    socket.setTimeout(2_000)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

async function startTunnel(config: AgentConfig, command: StartCommand): Promise<void> {
  if (processes.has(command.tunnelId)) return
  const cloudflaredViejo = cloudflaredBlockReason(cloudflaredVersion, expectedCloudflaredVersion)
  if (cloudflaredViejo) {
    await reportStatus(config, command.tunnelId, 'error', cloudflaredViejo)
    return
  }
  if (!await portIsOpen(command.port)) {
    await reportStatus(
      config,
      command.tunnelId,
      'error',
      `No hay ninguna aplicación escuchando en localhost:${command.port}`,
    )
    return
  }

  console.log(`[${command.alias}] Abriendo ${command.port} mediante Cloudflare...`)
  const child = spawn('cloudflared', [
    'tunnel',
    '--no-autoupdate',
    'run',
    '--token',
    command.connectorToken,
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  const managed: ManagedProcess = { child, stopping: false }
  processes.set(command.tunnelId, managed)
  await reportStatus(config, command.tunnelId, 'starting')

  let registered = false
  const handleOutput = (chunk: Buffer) => {
    const output = chunk.toString('utf8')
    process.stdout.write(`[${command.alias}] ${output}`)
    if (!registered && /registered tunnel connection/i.test(output)) {
      registered = true
      void reportStatus(config, command.tunnelId, 'running')
    }
  }
  child.stdout?.on('data', handleOutput)
  child.stderr?.on('data', handleOutput)
  child.once('error', (error) => {
    processes.delete(command.tunnelId)
    void reportStatus(config, command.tunnelId, 'error', error.message)
  })
  child.once('exit', (code, signal) => {
    processes.delete(command.tunnelId)
    if (managed.stopping) {
      void reportStatus(config, command.tunnelId, 'stopped')
      return
    }
    void reportStatus(
      config,
      command.tunnelId,
      'error',
      `cloudflared terminó (${signal || `código ${code ?? 'desconocido'}`})`,
    )
  })
}

async function reportDbStatus(
  config: AgentConfig,
  sessionId: string,
  status: 'starting' | 'running' | 'error' | 'stopped',
  extra: { error?: string; localPort?: number; reachable?: boolean } = {},
): Promise<void> {
  await api(config, `/api/remote-agent/db-proxies/${sessionId}/status`, {
    method: 'POST',
    body: JSON.stringify({ status, ...extra }),
  }).catch((statusError) => {
    console.error(`[db ${sessionId}] No se pudo reportar estado:`, statusError.message)
  })
}

function websocketUrl(serverUrl: string, path: string, token: string): string {
  const url = new URL(path, `${serverUrl}/`)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.searchParams.set('token', token)
  return url.toString()
}

function pipeClientToDatabase(
  config: AgentConfig,
  sessionId: string,
  client: net.Socket,
  alias: string,
): void {
  const WebSocketImpl = (globalThis as typeof globalThis & { WebSocket?: typeof WebSocket }).WebSocket
  if (!WebSocketImpl) {
    client.destroy()
    return
  }
  const ws = new WebSocketImpl(websocketUrl(config.serverUrl, `/api/remote-agent/db-proxy/${sessionId}`, config.token))
  ws.binaryType = 'arraybuffer'
  const pending: Buffer[] = []
  let sent = 0
  let received = 0
  const send = (chunk: Buffer) => {
    sent += chunk.length
    if (ws.readyState === WebSocketImpl.OPEN) ws.send(new Uint8Array(chunk))
    else pending.push(chunk)
  }
  client.on('data', (chunk) => send(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
  ws.addEventListener('open', () => {
    console.log(`[${alias}] túnel abierto, pendientes=${pending.reduce((sum, chunk) => sum + chunk.length, 0)} bytes`)
    for (const chunk of pending) ws.send(new Uint8Array(chunk))
    pending.length = 0
  })
  ws.addEventListener('message', (event) => {
    const raw = event.data
    if (client.destroyed) return
    if (raw instanceof ArrayBuffer) {
      received += raw.byteLength
      client.write(Buffer.from(raw))
    } else if (Buffer.isBuffer(raw)) {
      received += raw.length
      client.write(raw)
    } else if (typeof raw === 'string') {
      received += Buffer.byteLength(raw)
      client.write(raw)
    } else {
      console.error(`[${alias}] mensaje del túnel ignorado`)
    }
  })
  const closeBoth = once(() => {
    client.destroy()
    if (ws.readyState === WebSocketImpl.OPEN || ws.readyState === WebSocketImpl.CONNECTING) {
      try {
        ws.close()
      } catch {
        // El socket ya se estaba cerrando por su cuenta.
      }
    }
  })
  ws.addEventListener('close', (event) => {
    // Un cierre del servidor deja al cliente SQL esperando un saludo que no llega.
    // Sin esta línea el fallo es mudo y parece que el puerto local no funciona.
    const { code, reason } = event as CloseEvent
    console.error(`[${alias}] túnel cerrado (${code || 0}${reason ? `: ${reason}` : ''}) enviados=${sent} recibidos=${received}`)
    closeBoth()
  })
  ws.addEventListener('error', (event) => {
    const detail = (event as ErrorEvent).message
      || (event as unknown as { error?: { message?: string } }).error?.message
    console.error(`[${alias}] No se pudo abrir el túnel con Dockploy${detail ? `: ${detail}` : ''}`)
    closeBoth()
  })
  client.on('error', closeBoth)
  client.on('close', closeBoth)
}

async function startDbProxy(config: AgentConfig, command: StartDbProxyCommand): Promise<void> {
  const existing = dbProxies.get(command.sessionId)
  if (existing) {
    if (existing.reachable || existing.probing || !existing.localPort) return
    existing.probing = true
    const reachable = await probeLocalDatabase(existing.engine || command.engine, existing.localPort)
    existing.probing = false
    if (!reachable || !dbProxies.has(command.sessionId)) return
    existing.reachable = true
    await reportDbStatus(config, command.sessionId, 'running', { localPort: existing.localPort, reachable: true })
    console.log(`[${command.alias}] La base contesta en 127.0.0.1:${existing.localPort}`)
    return
  }
  console.log(`[${command.alias}] Abriendo ${command.engine} en este equipo...`)
  const sockets = new Set<net.Socket>()
  const server = net.createServer((client) => {
    sockets.add(client)
    client.on('close', () => sockets.delete(client))
    pipeClientToDatabase(config, command.sessionId, client, command.alias)
  })
  const managed: ManagedDbProxy = { server, sockets, stopping: false, engine: command.engine }
  dbProxies.set(command.sessionId, managed)
  await reportDbStatus(config, command.sessionId, 'starting')

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
  } catch (error: any) {
    dbProxies.delete(command.sessionId)
    await reportDbStatus(config, command.sessionId, 'error', { error: error.message })
    return
  }

  const address = server.address()
  if (!address || typeof address === 'string') {
    dbProxies.delete(command.sessionId)
    await reportDbStatus(config, command.sessionId, 'error', { error: 'No se pudo reservar un puerto local' })
    return
  }
  await reportDbStatus(config, command.sessionId, 'running', { localPort: address.port })
  console.log(`[${command.alias}] Listo en 127.0.0.1:${address.port}. Comprobando que la base contesta...`)
  const reachable = await probeLocalDatabase(command.engine, address.port)
  managed.localPort = address.port
  managed.reachable = reachable
  if (reachable) {
    await reportDbStatus(config, command.sessionId, 'running', { localPort: address.port, reachable: true })
  }
  console.log(reachable
    ? `[${command.alias}] La base contesta en 127.0.0.1:${address.port}`
    : `[${command.alias}] El puerto está abierto, pero la base no contesta`)
}

function probeLocalDatabase(engine: string, port: number, timeoutMs = 5_000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    socket.once('data', () => finish(true))
    socket.once('error', () => finish(false))
    socket.once('connect', () => {
      if (engine === 'mysql') return
      socket.write(probePayload(engine))
    })
  })
}

function probePayload(engine: string): Buffer {
  if (engine === 'redis') return Buffer.from('*1\r\n$4\r\nPING\r\n')
  if (engine === 'postgres') {
    const user = Buffer.from('user\0postgres\0\0')
    const body = Buffer.alloc(8 + user.length)
    body.writeInt32BE(body.length, 0)
    body.writeInt32BE(196608, 4)
    user.copy(body, 8)
    return body
  }
  const query = Buffer.concat([
    Buffer.from([0x10]),
    Buffer.from('hello\0'),
    Buffer.from([1, 0, 0, 0]),
    Buffer.from([0x02]),
    Buffer.from('$db\0'),
    Buffer.from([6, 0, 0, 0]),
    Buffer.from('admin\0'),
    Buffer.from([0]),
  ])
  const document = Buffer.alloc(4 + query.length)
  document.writeInt32LE(document.length, 0)
  query.copy(document, 4)
  const header = Buffer.alloc(16 + 4 + 1)
  header.writeInt32LE(header.length + document.length, 0)
  header.writeInt32LE(1, 4)
  header.writeInt32LE(2013, 12)
  header.writeUInt8(0, 20)
  return Buffer.concat([header, document])
}

async function stopDbProxy(config: AgentConfig, sessionId: string): Promise<void> {
  const managed = dbProxies.get(sessionId)
  if (!managed) {
    await reportDbStatus(config, sessionId, 'stopped')
    return
  }
  managed.stopping = true
  for (const socket of managed.sockets) socket.destroy()
  await new Promise<void>((resolve) => managed.server.close(() => resolve()))
  dbProxies.delete(sessionId)
  await reportDbStatus(config, sessionId, 'stopped')
}

async function stopTunnel(config: AgentConfig, tunnelId: string): Promise<void> {
  const managed = processes.get(tunnelId)
  if (!managed) {
    await reportStatus(config, tunnelId, 'stopped')
    return
  }
  managed.stopping = true
  managed.child.kill('SIGTERM')
  setTimeout(() => {
    if (processes.has(tunnelId)) managed.child.kill('SIGKILL')
  }, 5_000).unref()
}

async function reportLoadTest(
  config: AgentConfig,
  runId: string,
  endpoint: 'status' | 'progress' | 'users' | 'complete',
  body: unknown,
): Promise<void> {
  await api(config, `/api/remote-agent/load-tests/${runId}/${endpoint}`, {
    method: 'POST',
    body: JSON.stringify(body),
  }).catch((error) => {
    console.error(`[load-test ${runId}] No se pudo reportar ${endpoint}:`, error.message)
  })
}

async function ensureChromium(config: AgentConfig, runId?: string): Promise<boolean> {
  if (chromiumReady || await isChromiumReady()) {
    chromiumReady = true
    return true
  }
  if (installingChromium) return false
  installingChromium = true
  try {
    if (runId) await reportLoadTest(config, runId, 'status', { status: 'preparing', message: 'Instalando Chromium...' })
    console.log('Instalando Chromium para simulaciones de carga...')
    await installChromium((line) => console.log(line))
    chromiumReady = true
    if (runId) await reportLoadTest(config, runId, 'status', { status: 'queued', message: 'Chromium listo' })
    return true
  } catch (error: any) {
    if (runId) {
      await reportLoadTest(config, runId, 'complete', {
        status: 'failed',
        failureReason: error.message || 'No se pudo instalar Chromium',
      })
    }
    throw error
  } finally {
    installingChromium = false
  }
}

async function startLoadTest(config: AgentConfig, command: StartLoadTestCommand): Promise<void> {
  if (activeLoadTest) {
    if (activeLoadTest.runId === command.runId) return
    await reportLoadTest(config, command.runId, 'complete', {
      status: 'failed',
      failureReason: 'Este equipo ya tiene una simulación en curso',
    })
    return
  }
  const abort = new AbortController()
  activeLoadTest = { runId: command.runId, abort }
  try {
    const allowed = await loadAllowedHosts()
    const decision = await assessLoadTarget(command.targetUrl, { allowed })
    if (!decision.ok) {
      console.error(`[load-test ${command.runId}] ${decision.message}`)
      await reportLoadTest(config, command.runId, 'complete', {
        status: 'failed',
        failureReason: decision.message,
      })
      return
    }
    if (!await ensureChromium(config, command.runId)) return
    await reportLoadTest(config, command.runId, 'status', { status: 'running', message: 'Lanzando usuarios virtuales' })
    console.log(`[load-test ${command.runId}] ${command.virtualUsers} usuarios → ${command.targetUrl}`)
    const result = await runLoadTest({
      ...command,
      scenario: normalizeScenario(command.scenario),
    }, {
      signal: abort.signal,
      onProgress: async (progress, batch) => {
        await reportLoadTest(config, command.runId, 'progress', progress)
        if (batch.length > 0) {
          await reportLoadTest(config, command.runId, 'users', {
            users: batch,
          })
        }
      },
    })
    if (result.status === 'failed' && result.failureReason) {
      console.error(`[load-test ${command.runId}] ${result.failureReason}`)
    }
    await reportLoadTest(config, command.runId, 'complete', {
      status: result.status,
      failureReason: result.failureReason,
      timeline: result.timeline,
    })
  } catch (error: any) {
    await reportLoadTest(config, command.runId, 'complete', {
      status: 'failed',
      failureReason: error.message || 'La simulación falló',
    })
  } finally {
    if (activeLoadTest?.runId === command.runId) activeLoadTest = undefined
  }
}

function cancelLoadTest(runId: string): void {
  if (activeLoadTest?.runId === runId) activeLoadTest.abort.abort()
}

function loadTestingHeartbeatPayload() {
  return {
    supported: true,
    chromiumReady,
    installing: installingChromium,
    busy: Boolean(activeLoadTest),
    recommendedConcurrency: recommendedConcurrency({ cpus: cpus().length, freeMem: freemem() }),
    cpuCount: cpus().length,
    memoryBytes: totalmem(),
    freeMemoryBytes: freemem(),
  }
}

interface HeartbeatBody {
  connectorId?: string
  commands?: AgentCommand[]
  expectedAgentVersion?: string
  expectedCloudflaredVersion?: string
  forceUpdate?: boolean
}

let cloudflaredVersion: string | null = null
let expectedCloudflaredVersion: string | undefined
let lastCloudflaredUpdateAt = 0
let cloudflaredRetriedFor: string | undefined

function maintainCloudflared(): void {
  if (Date.now() - lastCloudflaredUpdateAt < CLOUDFLARED_UPDATE_EVERY_MS) {
    cloudflaredVersion = readCloudflaredVersion()
    return
  }
  lastCloudflaredUpdateAt = Date.now()
  const outcome = updateCloudflared()
  console.log(outcome.ok
    ? `cloudflared: ${outcome.message}`
    : `No se pudo actualizar cloudflared: ${outcome.message}`)
  cloudflaredVersion = readCloudflaredVersion()
  if (cloudflaredVersion) console.log(`cloudflared ${cloudflaredVersion}`)
}

interface HeartbeatInfo {
  connectorId?: string
  commandCount: number
  elapsedMs: number
}

const HEARTBEAT_ENDPOINT = '/api/remote-agent/heartbeat'
const CONNECTED_LOG_EVERY = 12

function heartbeatBody(): string {
  return JSON.stringify({
    hostname: hostname(),
    platform: `${platform()}-${process.arch}`,
    version: VERSION,
    cloudflaredVersion: cloudflaredVersion || undefined,
    loadTesting: loadTestingHeartbeatPayload(),
  })
}

async function postHeartbeat(config: AgentConfig): Promise<{ body: HeartbeatBody; elapsedMs: number }> {
  const started = Date.now()
  const body = await api<HeartbeatBody>(config, HEARTBEAT_ENDPOINT, {
    method: 'POST',
    body: heartbeatBody(),
  })
  return { body, elapsedMs: Date.now() - started }
}

function logConnection(serverUrl: string, info: HeartbeatInfo, kind: 'connected' | 'still' | 'restored'): void {
  const id = info.connectorId ? ` Equipo ${info.connectorId}.` : ''
  const orders = info.commandCount > 0
    ? ` Órdenes pendientes: ${info.commandCount}.`
    : ' Sin órdenes pendientes.'
  if (kind === 'restored') {
    console.log(`Conexión con Dockploy restablecida (${info.elapsedMs} ms).${id}${orders}`)
    return
  }
  if (kind === 'still') {
    console.log(`Sigue conectado a ${serverUrl} (${info.elapsedMs} ms).${id}${orders}`)
    return
  }
  console.log(`Conectado a ${serverUrl} (${info.elapsedMs} ms).${id}${orders}`)
}

function announce(line: string): void {
  if (announced.has(line)) return
  announced.add(line)
  console.error(line)
}

function commandResourceId(command: AgentCommand): string {
  switch (command.action) {
    case 'start':
    case 'stop':
      return command.tunnelId
    case 'start-db-proxy':
    case 'stop-db-proxy':
      return command.sessionId
    default:
      return command.runId
  }
}

function hasLocalEffect(command: AgentCommand): boolean {
  switch (command.action) {
    case 'start': return !processes.has(command.tunnelId)
    case 'stop': return processes.has(command.tunnelId)
    case 'start-db-proxy': return !dbProxies.has(command.sessionId)
    case 'stop-db-proxy': return dbProxies.has(command.sessionId)
    case 'prepare-load-testing': return !chromiumReady && !installingChromium
    case 'start-load-test': return activeLoadTest?.runId !== command.runId
    case 'cancel-load-test': return activeLoadTest?.runId === command.runId
  }
}

async function auditLocal(entry: Record<string, unknown>): Promise<void> {
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 }).catch(() => undefined)
  await appendFile(AUDIT_PATH, line, { mode: 0o600 }).catch((error) => {
    console.error('No se pudo auditar la orden:', error instanceof Error ? error.message : error)
  })
}

function noteCommand(config: AgentConfig, command: AgentCommand): void {
  if (command.action === 'stop') auditedRuns.delete(`start:${command.tunnelId}`)
  if (command.action === 'stop-db-proxy') auditedRuns.delete(`start-db-proxy:${command.sessionId}`)
  if (command.action === 'cancel-load-test') {
    auditedRuns.delete(`start-load-test:${command.runId}`)
    auditedRuns.delete(`prepare-load-testing:${command.runId}`)
  }
  if (!hasLocalEffect(command)) return
  const key = `${command.action}:${commandResourceId(command)}`
  if (auditedRuns.has(key)) return
  auditedRuns.add(key)
  void auditLocal({
    action: command.action,
    connectorId: config.connectorId,
    tenantId: config.tenantId,
    resourceId: commandResourceId(command),
  })
}

async function heartbeat(config: AgentConfig): Promise<{ config: AgentConfig; info: HeartbeatInfo }> {
  const { body, elapsedMs } = await postHeartbeat(config)
  const screened = screenHeartbeat({
    body,
    pinned: { connectorId: config.connectorId, tenantId: config.tenantId },
    grants: config.grants,
    version: VERSION,
  })

  let next = config
  if (screened.mismatch) {
    announce('Latido de otro equipo o de otro usuario. No se ejecuta ninguna orden.')
  } else if (
    screened.identity
    && (config.connectorId !== screened.identity.connectorId || config.tenantId !== screened.identity.tenantId)
  ) {
    next = { ...config, connectorId: screened.identity.connectorId, tenantId: screened.identity.tenantId }
    await writeConfig(next)
  }

  if (!screened.mismatch && screened.expectedCloudflaredVersion) {
    expectedCloudflaredVersion = screened.expectedCloudflaredVersion
  }
  if (
    expectedCloudflaredVersion
    && cloudflaredBlockReason(cloudflaredVersion, expectedCloudflaredVersion)
    && cloudflaredRetriedFor !== expectedCloudflaredVersion
  ) {
    cloudflaredRetriedFor = expectedCloudflaredVersion
    lastCloudflaredUpdateAt = 0
    maintainCloudflared()
  }

  for (const rejected of screened.rejected) {
    announce(`Orden rechazada (${rejected.action}): ${rejected.reason}`)
  }

  for (const command of screened.commands) {
    noteCommand(next, command)
    if (command.action === 'start') await startTunnel(next, command)
    else if (command.action === 'stop') await stopTunnel(next, command.tunnelId)
    else if (command.action === 'start-db-proxy') await startDbProxy(next, command)
    else if (command.action === 'stop-db-proxy') await stopDbProxy(next, command.sessionId)
    else if (command.action === 'prepare-load-testing') void ensureChromium(next, command.runId)
    else if (command.action === 'start-load-test') void startLoadTest(next, command)
    else cancelLoadTest(command.runId)
  }

  if (screened.forceUpdate) await forceUpdate(next)
  else if (screened.expectedAgentVersion) await maybeAutoUpdate(screened.expectedAgentVersion)
  return {
    config: next,
    info: {
      connectorId: screened.mismatch ? config.connectorId : screened.identity?.connectorId,
      commandCount: screened.commands.length,
      elapsedMs,
    },
  }
}

async function heartbeatWithRenewal(config: AgentConfig): Promise<{ config: AgentConfig; info: HeartbeatInfo }> {
  return heartbeat(config)
}

function assertCloudflaredInstalled(): void {
  const result = spawnSync('cloudflared', ['--version'], { stdio: 'ignore' })
  if (result.error || result.status !== 0) {
    throw new Error('No se encontró cloudflared. Instálalo antes de arrancar Dockploy Agent.')
  }
}

async function runAgent(): Promise<void> {
  const tampered = await publishedInstallationProblem(installRoot(import.meta.url))
  if (tampered) throw new Error(tampered)
  let config = await discardUserSession(await loadConfig())
  assertCloudflaredInstalled()
  maintainCloudflared()
  chromiumReady = await isChromiumReady()
  console.log(`Dockploy Agent ${VERSION} iniciado en ${hostname()}`)
  console.log(`Conectando con ${config.serverUrl}${HEARTBEAT_ENDPOINT} (timeout ${REQUEST_TIMEOUT_MS / 1000} s)`)
  if (!chromiumReady) {
    console.log('Chromium no está instalado. Las simulaciones pedirán instalarlo o ejecuta: dockploy-agent prepare')
  }

  let stopping = false
  const shutdown = () => {
    if (stopping) return
    stopping = true
    for (const managed of processes.values()) {
      managed.stopping = true
      managed.child.kill('SIGTERM')
    }
    for (const [sessionId, managed] of dbProxies) {
      managed.stopping = true
      for (const socket of managed.sockets) socket.destroy()
      managed.server.close()
      dbProxies.delete(sessionId)
    }
    activeLoadTest?.abort.abort()
    setTimeout(() => process.exit(0), 1_000).unref()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)

  // Un fallo aislado en un socket no debe llevarse por delante los túneles abiertos.
  process.on('uncaughtException', (error) => {
    console.error('Error no controlado:', error instanceof Error ? error.stack || error.message : error)
  })
  process.on('unhandledRejection', (reason) => {
    console.error('Promesa rechazada sin gestionar:', reason instanceof Error ? reason.message : reason)
  })

  let failures = 0
  let successes = 0
  let retryAfterSeconds: number | undefined

  while (!stopping) {
    const hadFailures = failures > 0
    try {
      maintainCloudflared()
      const beat = await heartbeatWithRenewal(config)
      config = beat.config
      successes += 1
      if (hadFailures || successes === 1 || successes % CONNECTED_LOG_EVERY === 0) {
        const kind = hadFailures ? 'restored' : successes === 1 ? 'connected' : 'still'
        logConnection(config.serverUrl, beat.info, kind)
      }
      failures = 0
      retryAfterSeconds = undefined
    } catch (error: any) {
      failures += 1
      successes = 0
      retryAfterSeconds = error.retryAfterSeconds
      const delay = nextDelayMs({ failures, retryAfterSeconds })
      console.error(
        `Sin conexión con ${config.serverUrl} (intento ${failures}): ${error.message}. Reintento en ${Math.round(delay / 1000)} s.`,
      )
      if (/Invalid connector token/i.test(error.message)) {
        console.error('El panel no puede marcarlo conectado: Dockploy no reconoce el token de este equipo.')
        console.error('Vuelve a emparejar con: dockploy-agent login <URL> <EMAIL>')
        shutdown()
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, delay))
      continue
    }
    await new Promise((resolve) => setTimeout(resolve, HEARTBEAT_MS))
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error: any) {
    return error?.code === 'EPERM'
  }
}

async function readDaemonPid(): Promise<number | null> {
  let raw: string
  try {
    raw = await readFile(PID_PATH, 'utf8')
  } catch {
    return null
  }
  const pid = Number.parseInt(raw.trim(), 10)
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (processAlive(pid)) return pid
  await rm(PID_PATH, { force: true })
  return null
}

async function readUpdateState(): Promise<UpdateState | undefined> {
  try {
    return JSON.parse(await readFile(UPDATE_STATE_PATH, 'utf8')) as UpdateState
  } catch {
    return undefined
  }
}

async function writeUpdateState(state: UpdateState): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 })
  await writeFile(UPDATE_STATE_PATH, JSON.stringify(state), { mode: 0o600 })
}

/** Arranca el agente recién compilado y termina el proceso antiguo. */
async function relaunchAfterUpdate(): Promise<void> {
  await rm(PID_PATH, { force: true })
  const log = openSync(LOG_PATH, 'a', 0o600)
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'start'], {
    detached: true,
    stdio: ['ignore', log, log],
  })
  child.unref()
  process.exit(0)
}

async function forceUpdate(config: AgentConfig): Promise<void> {
  void auditLocal({
    action: 'update',
    connectorId: config.connectorId,
    tenantId: config.tenantId,
    resourceId: 'agent',
  })
  try {
    await api(config, '/api/remote-agent/update-ack', { method: 'POST', body: '{}' })
  } catch (error: any) {
    console.error(`No se pudo confirmar la actualización pedida: ${error.message}`)
    return
  }
  console.log('Dockploy pidió actualizar ahora.')
  const outcome = await updateInstallation(installRoot(import.meta.url), (line) => console.log(line))
  if (!outcome.ok) {
    console.error(`No se pudo actualizar: ${outcome.message}`)
    return
  }
  console.log('Actualización aplicada. Reiniciando el agente...')
  await relaunchAfterUpdate()
}

async function maybeAutoUpdate(expected?: string): Promise<void> {
  if (!expected) return
  const state = await readUpdateState()
  if (!shouldAttemptUpdate(expected, VERSION, state)) return

  // Se anota antes de empezar: si la versión pedida no llega a publicarse, el
  // agente no repite el git pull en cada latido.
  await writeUpdateState({ target: expected, attemptedAt: Date.now() })
  void auditLocal({ action: 'update', resourceId: 'agent', target: expected })
  console.log(`Dockploy espera la versión ${expected} y esta es la ${VERSION}. Actualizando...`)

  const outcome = await updateInstallation(installRoot(import.meta.url), (line) => console.log(line))
  if (!outcome.ok) {
    console.error(`No se pudo actualizar: ${outcome.message}`)
    return
  }
  console.log('Actualización aplicada. Reiniciando el agente...')
  await relaunchAfterUpdate()
}

async function rememberStartupFailure(error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : String(error)
  const line = `[${new Date().toISOString()}] No se pudo arrancar: ${message}\n`
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 }).catch(() => undefined)
  await appendFile(LOG_PATH, line).catch(() => undefined)
}

async function startDaemon(): Promise<void> {
  const running = await readDaemonPid()
  if (running) {
    console.log(`El agente ya está funcionando en segundo plano (PID ${running}).`)
    return
  }
  try {
    await loadConfig()
    assertCloudflaredInstalled()
    const tampered = await publishedInstallationProblem(installRoot(import.meta.url))
    if (tampered) throw new Error(tampered)
  } catch (error) {
    await rememberStartupFailure(error)
    throw error
  }
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 })
  const log = openSync(LOG_PATH, 'a', 0o600)
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'run'], {
    detached: true,
    stdio: ['ignore', log, log],
  })
  child.unref()
  if (!child.pid) throw new Error('No se pudo arrancar el agente en segundo plano')
  await writeFile(PID_PATH, `${child.pid}\n`, { mode: 0o600 })
  console.log(`Agente arrancado en segundo plano (PID ${child.pid}). Ya puedes cerrar la terminal.`)
  console.log(`Registro: ${LOG_PATH}`)
}

async function stopDaemon(): Promise<void> {
  const pid = await readDaemonPid()
  if (!pid) {
    console.log('No hay ningún agente en segundo plano.')
    await rm(PID_PATH, { force: true })
    return
  }
  process.kill(pid, 'SIGTERM')
  for (let i = 0; i < 50 && processAlive(pid); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  if (processAlive(pid)) process.kill(pid, 'SIGKILL')
  await rm(PID_PATH, { force: true })
  console.log('Agente detenido. Los túneles publicados dejan de estar accesibles.')
}

async function showLogs(count: number): Promise<void> {
  let content: string
  try {
    content = await readFile(LOG_PATH, 'utf8')
  } catch {
    console.log('Todavía no hay registro. Arranca el agente con: dockploy-agent start')
    return
  }
  const lines = content.split('\n').filter((line) => line.length > 0)
  console.log(lines.slice(-count).join('\n'))
  console.log(`\n(${LOG_PATH})`)
}

async function main(): Promise<void> {
  const [, , command, ...args] = process.argv
  if (command === 'login') {
    if (args.length !== 2) {
      console.error('La contraseña no se pasa como argumento. Se pide en la terminal, o en DOCKPLOY_PASSWORD para un solo uso.')
      usage()
      process.exitCode = 1
      return
    }
    const password = await readHiddenPassword()
    if (!password) {
      console.error('Falta la contraseña')
      process.exitCode = 1
      return
    }
    await loginAndEnroll(args[0], args[1], password)
    console.log(`Token de equipo guardado en ${CONFIG_PATH}`)
    return
  }
  if (command === 'configure') {
    if (args.length !== 2) {
      usage()
      process.exitCode = 1
      return
    }
    await saveConfig({ serverUrl: args[0], token: args[1], grants: ['tunnel'] })
    console.log(`Configuración guardada en ${CONFIG_PATH}`)
    console.log('Confirmado en este equipo: tunnel. Para el resto: dockploy-agent allow db-proxy')
    return
  }
  if (command === 'allow' || command === 'deny') {
    const config = await loadConfig()
    const requested = args.filter((arg) => arg !== 'update')
    if (args.includes('update')) {
      console.log('La actualización del agente es automática. No se confirma en el equipo.')
      if (requested.length === 0) return
    }
    if (requested.length === 0 || requested.some((arg) => !isGrant(arg))) {
      const current = effectiveGrants(config.grants)
      console.log(`Confirmado en este equipo: ${current.join(', ') || 'ninguno'}`)
      console.log(`Permisos: ${GRANTS.join(', ')}`)
      console.log('Uso: dockploy-agent allow db-proxy')
      console.log('     dockploy-agent deny load-test')
      if (requested.some((arg) => !isGrant(arg))) {
        console.error('Hay un permiso que este equipo no reconoce.')
        process.exitCode = 1
      }
      return
    }
    const next = new Set(effectiveGrants(config.grants))
    for (const arg of requested.filter(isGrant)) {
      if (command === 'allow') next.add(arg)
      else next.delete(arg)
    }
    await writeConfig({ ...config, grants: [...next] })
    console.log(`Confirmado en este equipo: ${[...next].join(', ') || 'ninguno'}`)
    console.log('El token del equipo, en Dockploy, tiene que incluir el mismo permiso.')
    return
  }
  if (command === 'status') {
    await access(CONFIG_PATH, constants.R_OK)
    const config = await loadConfig()
    const pid = await readDaemonPid()
    const cloudflared = spawnSync('cloudflared', ['--version'], { stdio: 'ignore' })
    console.log(`Dockploy Agent ${VERSION}`)
    console.log(`Servidor: ${config.serverUrl}`)
    console.log(pid ? `Proceso: en segundo plano (PID ${pid})` : 'Proceso: parado. Arráncalo con: dockploy-agent start')
    const versionInstalada = readCloudflaredVersion()
    console.log(cloudflared.error || cloudflared.status !== 0
      ? 'cloudflared: no está instalado. Sin él el agente no arranca y el panel no lo marca conectado.'
      : `cloudflared: ${versionInstalada || 'instalado'}`)
    console.log(`Simulaciones: Chromium ${(await isChromiumReady()) ? 'listo' : 'pendiente (dockploy-agent prepare)'}`)
    const confirmed = effectiveGrants(config.grants)
    console.log(`Confirmado en este equipo: ${confirmed.join(', ') || 'ninguno'}`)
    console.log(`Comprobando ${config.serverUrl}${HEARTBEAT_ENDPOINT} ...`)
    try {
      const { body, elapsedMs } = await postHeartbeat(config)
      const screened = screenHeartbeat({
        body,
        pinned: { connectorId: config.connectorId, tenantId: config.tenantId },
        grants: config.grants,
        version: VERSION,
      })
      const id = screened.identity?.connectorId || config.connectorId || 'sin id'
      console.log(`Conectado. Dockploy aceptó el equipo ${id} en ${elapsedMs} ms. Órdenes aceptadas: ${screened.commands.length}. Rechazadas: ${screened.rejected.length}.`)
      if (!pid) {
        console.log('El token vale, pero el proceso está parado: el panel volverá a offline en unos 30 segundos.')
        console.log('Déjalo en marcha con: dockploy-agent start')
      }
    } catch (error: any) {
      console.error(`No conecta: ${error.message}`)
      if (/Invalid connector token/i.test(error.message)) {
        console.error('Vuelve a emparejar con: dockploy-agent login <URL> <EMAIL>')
      }
      process.exitCode = 1
    }
    return
  }
  if (command === 'prepare') {
    const ready = await isChromiumReady()
    if (ready) {
      console.log('Chromium ya está instalado.')
      return
    }
    if (stdinStream.isTTY) {
      const rl = createInterface({ input: stdinStream, output: stdoutStream })
      const answer = await new Promise<string>((resolve) => {
        rl.question('¿Instalar Chromium para las simulaciones de carga? [s/N] ', resolve)
      })
      rl.close()
      if (!/^s(i|í)?$/i.test(answer.trim())) {
        console.log('Instalación cancelada.')
        return
      }
    }
    await installChromium((line) => console.log(line))
    console.log('Chromium listo para simulaciones.')
    return
  }
  if (command === 'allow-load-test') {
    if (args.length > 1) {
      usage()
      process.exitCode = 1
      return
    }
    if (args.length === 0) {
      const hosts = [...await loadAllowedHosts()].sort()
      console.log(hosts.length > 0 ? hosts.join('\n') : 'No hay hosts confirmados para simulaciones.')
      return
    }
    const host = await confirmLoadTarget(args[0])
    console.log(`Host confirmado en este equipo: ${host}`)
    console.log('Si ese DNS pasa a apuntar a una red interna, el test se rechaza igual.')
    return
  }
  if (command === 'update') {
    const root = installRoot(import.meta.url)
    console.log(`Actualizando ${root}`)
    const outcome = await updateInstallation(root, (line) => console.log(line))
    if (!outcome.ok) {
      console.error(outcome.message)
      process.exitCode = 1
      return
    }
    if (await readDaemonPid()) {
      await stopDaemon()
      await startDaemon()
    }
    console.log(outcome.message)
    return
  }
  if (command === 'start') {
    await startDaemon()
    return
  }
  if (command === 'stop') {
    await stopDaemon()
    return
  }
  if (command === 'logs') {
    const count = Number.parseInt(args[0] ?? '', 10)
    await showLogs(Number.isInteger(count) && count > 0 ? count : 50)
    return
  }
  if (command === 'run') {
    const running = await readDaemonPid()
    if (running && running !== process.pid) {
      throw new Error(`Ya hay un agente en segundo plano (PID ${running}). Detenlo con: dockploy-agent stop`)
    }
    await runAgent()
    return
  }
  usage()
  if (command) process.exitCode = 1
}

main().catch((error) => {
  console.error(error.message || error)
  process.exitCode = 1
})
