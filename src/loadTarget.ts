import { lookup } from 'node:dns/promises'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { BlockList, isIP } from 'node:net'
import { homedir } from 'node:os'
import path from 'node:path'

export const LOAD_TARGET_INVALID = 'La URL del test tiene que ser http(s), sin usuario ni contraseña.'
export const LOAD_TARGET_BLOCKED = 'El test de carga no puede ir a red interna, loopback ni metadatos.'
export const LOAD_TARGET_UNRESOLVED = 'No se pudo comprobar que el destino sea un host público. El test no se lanza.'

const METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata.tencentyun.com',
  'metadata.azure.com',
])

const blockedAddresses = new BlockList()
blockedAddresses.addSubnet('0.0.0.0', 8, 'ipv4')
blockedAddresses.addSubnet('10.0.0.0', 8, 'ipv4')
blockedAddresses.addSubnet('100.64.0.0', 10, 'ipv4')
blockedAddresses.addSubnet('127.0.0.0', 8, 'ipv4')
blockedAddresses.addSubnet('169.254.0.0', 16, 'ipv4')
blockedAddresses.addSubnet('172.16.0.0', 12, 'ipv4')
blockedAddresses.addSubnet('192.168.0.0', 16, 'ipv4')
blockedAddresses.addSubnet('224.0.0.0', 4, 'ipv4')
blockedAddresses.addSubnet('240.0.0.0', 4, 'ipv4')
blockedAddresses.addAddress('::', 'ipv6')
blockedAddresses.addAddress('::1', 'ipv6')
blockedAddresses.addSubnet('fc00::', 7, 'ipv6')
blockedAddresses.addSubnet('fe80::', 10, 'ipv6')
blockedAddresses.addSubnet('fec0::', 10, 'ipv6')
blockedAddresses.addSubnet('ff00::', 8, 'ipv6')

export type HostLookup = (hostname: string) => Promise<string[]>

export interface TargetCheckOptions {
  allowed?: ReadonlySet<string>
  lookup?: HostLookup
  lookupTimeoutMs?: number
  allowlistPath?: string
}

export type TargetDecision = { ok: true; host: string; origin: string } | { ok: false; message: string }

export function loadTargetConfirmMessage(origin: string): string {
  return `Este equipo no tiene confirmado ${origin}. Para probarlo: dockploy-agent allow-load-test ${origin}`
}

export function allowedHostsPath(home = homedir()): string {
  return path.join(home, '.dockploy-agent', 'allowed-load-hosts.json')
}

export function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').replace(/\.+$/g, '').toLowerCase()
}

export function isBlockedAddress(address: string): boolean {
  const ip = normalizeHost(address)
  const family = isIP(ip)
  if (family === 0) return false
  return blockedAddresses.check(ip, family === 4 ? 'ipv4' : 'ipv6')
}

export function isDisallowedName(host: string): boolean {
  if (!host || host.startsWith('.') || host.includes('..')) return true
  if (isIP(host)) return false
  if (METADATA_HOSTS.has(host)) return true
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localdomain')) return true
  if (host === 'home.arpa' || host.endsWith('.home.arpa')) return true
  if (!host.includes('.')) return true
  return false
}

export function hostsFromAllowlist(raw: string): Set<string> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return new Set()
  }
  const list = parsed && typeof parsed === 'object' && Array.isArray((parsed as { hosts?: unknown }).hosts)
    ? (parsed as { hosts: unknown[] }).hosts
    : []
  const hosts = new Set<string>()
  for (const entry of list) {
    if (typeof entry !== 'string') continue
    const host = canonicalHost(entry)
    if (host) hosts.add(host)
  }
  return hosts
}

export async function loadAllowedHosts(file = allowedHostsPath()): Promise<Set<string>> {
  try {
    return hostsFromAllowlist(await readFile(file, 'utf8'))
  } catch {
    return new Set()
  }
}

export async function confirmLoadTarget(
  raw: string,
  options: { file?: string; lookup?: HostLookup; lookupTimeoutMs?: number } = {},
): Promise<string> {
  const decision = await resolveNavigation(raw, options)
  if (!decision.ok) throw new Error(decision.message)
  const file = options.file ?? allowedHostsPath()
  const hosts = await loadAllowedHosts(file)
  hosts.add(decision.host)
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await writeFile(file, `${JSON.stringify({ hosts: [...hosts].sort() }, null, 2)}\n`, { mode: 0o600 })
  await chmod(file, 0o600)
  return decision.host
}

export async function assessLoadTarget(raw: unknown, options: TargetCheckOptions = {}): Promise<TargetDecision> {
  const decision = await resolveNavigation(raw, options)
  if (!decision.ok) return decision
  const allowed = options.allowed ?? await loadAllowedHosts(options.allowlistPath)
  if (!allowed.has(decision.host)) {
    return { ok: false, message: loadTargetConfirmMessage(decision.origin) }
  }
  return decision
}

export async function vetRequest(raw: string, options: TargetCheckOptions = {}): Promise<TargetDecision> {
  if (typeof raw !== 'string' || raw.length > 2_000) return { ok: false, message: LOAD_TARGET_INVALID }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, message: LOAD_TARGET_INVALID }
  }
  if (url.protocol === 'data:' || url.protocol === 'blob:' || url.protocol === 'about:') {
    return { ok: true, host: '', origin: '' }
  }
  return inspectNetworkUrl(url, options, url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'ws:' || url.protocol === 'wss:')
}

export function decideRequest(
  verdict: TargetDecision,
  mainFrame: boolean,
  allowed: ReadonlySet<string>,
): TargetDecision {
  if (!verdict.ok) return verdict
  if (mainFrame && verdict.host && !allowed.has(verdict.host)) {
    return { ok: false, message: loadTargetConfirmMessage(verdict.origin) }
  }
  return { ok: true, host: verdict.host, origin: verdict.origin }
}

async function resolveNavigation(raw: unknown, options: TargetCheckOptions): Promise<TargetDecision> {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2_000) {
    return { ok: false, message: LOAD_TARGET_INVALID }
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, message: LOAD_TARGET_INVALID }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, message: LOAD_TARGET_INVALID }
  }
  return inspectNetworkUrl(url, options, true)
}

function inspectNetworkUrl(url: URL, options: TargetCheckOptions, networkScheme: boolean): Promise<TargetDecision> {
  if (!networkScheme || url.username || url.password) {
    return Promise.resolve({ ok: false, message: LOAD_TARGET_INVALID })
  }
  const host = normalizeHost(url.hostname)
  if (!host || isDisallowedName(host) || isBlockedAddress(host)) {
    return Promise.resolve({ ok: false, message: LOAD_TARGET_BLOCKED })
  }
  return addressVerdict(host, options).then((verdict) => {
    if (verdict === 'public') return { ok: true, host, origin: safeOrigin(url.origin) }
    if (verdict === 'blocked') return { ok: false, message: LOAD_TARGET_BLOCKED }
    return { ok: false, message: LOAD_TARGET_UNRESOLVED }
  })
}

async function addressVerdict(
  host: string,
  options: TargetCheckOptions,
): Promise<'public' | 'blocked' | 'unresolved'> {
  if (isIP(host)) return isBlockedAddress(host) ? 'blocked' : 'public'
  const resolve = options.lookup ?? defaultLookup
  let addresses: string[]
  try {
    // ponytail: hay una carrera entre este lookup y el de Chromium (DNS rebinding de TTL 0).
    // Si hace falta cerrarla, fijar la IP con --host-resolver-rules al lanzar el navegador.
    addresses = await withTimeout(resolve(host), options.lookupTimeoutMs ?? 5_000)
  } catch {
    return 'unresolved'
  }
  if (addresses.length === 0) return 'unresolved'
  let blocked = false
  for (const address of addresses) {
    const ip = normalizeHost(address)
    if (!isIP(ip)) return 'unresolved'
    if (isBlockedAddress(ip)) blocked = true
  }
  return blocked ? 'blocked' : 'public'
}

function canonicalHost(value: string): string | undefined {
  const host = normalizeHost(value.trim())
  if (!host || host.length > 253 || isDisallowedName(host) || isBlockedAddress(host)) return undefined
  if (isIP(host)) return host
  if (!/^[a-z0-9.-]+$/.test(host)) return undefined
  return host
}

function safeOrigin(origin: string): string {
  return origin.replace(/[\u0000-\u001f\u007f]/g, '')
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms)
    promise.then((value) => {
      clearTimeout(timer)
      resolve(value)
    }, (error: unknown) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

async function defaultLookup(hostname: string): Promise<string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true })
  return records.map((record) => record.address)
}
