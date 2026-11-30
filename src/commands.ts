import { normalizeScenario, type LoadTestScenario, type StartLoadTestCommand } from './loadTestTypes.js'

export type { StartLoadTestCommand }
import { isNewerVersion } from './update.js'

// El latido no es una consola remota. Cada orden tiene que coincidir con el
// equipo y el usuario fijados en este ordenador, estar en la lista blanca y,
// si abre un túnel, una base, una simulación o sustituye el agente, tener
// confirmación local (`dockploy-agent allow`). Parar no abre nada: apaga un
// proceso que este agente levantó o le dice al servidor que aquí no hay nada.

export const GRANTS = ['tunnel', 'db-proxy', 'load-test', 'update'] as const
export type Grant = (typeof GRANTS)[number]

const OBJECT_ID = /^[a-f\d]{24}$/i
const VERSION = /^\d+\.\d+\.\d+$/
const ENGINES = new Set(['mongo', 'mysql', 'postgres', 'redis'])
const MAX_COMMANDS = 64

export interface AgentIdentity {
  connectorId: string
  tenantId: string
}

export interface StartCommand {
  action: 'start'
  tunnelId: string
  alias: string
  port: number
  connectorToken: string
}

export interface StopCommand {
  action: 'stop'
  tunnelId: string
}

export interface StartDbProxyCommand {
  action: 'start-db-proxy'
  sessionId: string
  alias: string
  engine: string
}

export interface StopDbProxyCommand {
  action: 'stop-db-proxy'
  sessionId: string
}

export interface PrepareLoadTestingCommand {
  action: 'prepare-load-testing'
  runId: string
}

export interface CancelLoadTestCommand {
  action: 'cancel-load-test'
  runId: string
}

export type AgentCommand =
  | StartCommand
  | StopCommand
  | StartDbProxyCommand
  | StopDbProxyCommand
  | PrepareLoadTestingCommand
  | StartLoadTestCommand
  | CancelLoadTestCommand

export interface ScreenResult {
  identity: AgentIdentity | null
  mismatch: boolean
  commands: AgentCommand[]
  rejected: Array<{ action: string; reason: string }>
  expectedAgentVersion?: string
  expectedCloudflaredVersion?: string
  forceUpdate: boolean
  updateNeedsConfirmation: boolean
}

export function isGrant(value: string): value is Grant {
  return (GRANTS as readonly string[]).includes(value)
}

/** Sin lista guardada, el emparejamiento ya confirmó los túneles. Una lista vacía no confirma nada. */
export function effectiveGrants(value: unknown): Grant[] {
  if (!Array.isArray(value)) return ['tunnel']
  const grants: Grant[] = []
  for (const item of value) {
    if (typeof item === 'string' && isGrant(item) && !grants.includes(item)) grants.push(item)
  }
  return grants
}

export function canonicalId(value: unknown): string | undefined {
  return idOf(value) || undefined
}

export function identityFromEnrollment(connector: unknown): AgentIdentity {
  if (!connector || typeof connector !== 'object') {
    throw new Error('Dockploy no indicó el equipo')
  }
  const record = connector as { _id?: unknown; createdBy?: unknown }
  const connectorId = idOf(record._id)
  const tenantId = idOf(record.createdBy)
  if (!connectorId || !tenantId) {
    throw new Error('Dockploy no indicó a quién pertenece el equipo')
  }
  return { connectorId, tenantId }
}

export function screenHeartbeat(input: {
  body: unknown
  pinned?: { connectorId?: string; tenantId?: string }
  grants?: readonly string[]
  version: string
}): ScreenResult {
  const grants = effectiveGrants(input.grants)
  const rejected: ScreenResult['rejected'] = []
  const none: ScreenResult = {
    identity: null,
    mismatch: false,
    commands: [],
    rejected,
    forceUpdate: false,
    updateNeedsConfirmation: false,
  }
  if (!input.body || typeof input.body !== 'object' || Array.isArray(input.body)) {
    rejected.push({ action: 'latido', reason: 'la respuesta no es válida' })
    return none
  }
  const record = input.body as Record<string, unknown>
  const pin = readPin(input.pinned)
  const bodyIdentity = readIdentity(record)
  if (pin === 'invalid' || (pin && (!bodyIdentity || pin.connectorId !== bodyIdentity.connectorId || pin.tenantId !== bodyIdentity.tenantId))) {
    return { ...none, identity: bodyIdentity, mismatch: true }
  }
  const identity = pin || bodyIdentity
  if (!identity) {
    if (Array.isArray(record.commands) && record.commands.length > 0) {
      rejected.push({ action: 'latido', reason: 'el latido no indica el equipo y el usuario' })
    }
    return none
  }

  const commands: AgentCommand[] = []
  if (!Array.isArray(record.commands)) {
    rejected.push({ action: 'latido', reason: 'el listado de órdenes no es válido' })
  } else {
    if (record.commands.length > MAX_COMMANDS) {
      rejected.push({ action: 'latido', reason: 'demasiadas órdenes' })
    }
    for (const item of record.commands.slice(0, MAX_COMMANDS)) {
      const accepted = acceptCommand(item, identity, grants)
      if (typeof accepted === 'string') rejected.push({ action: actionName(item), reason: accepted })
      else commands.push(accepted)
    }
  }

  const expected = versionOf(record.expectedAgentVersion)
  const newer = Boolean(expected && isNewerVersion(expected, input.version))
  const asked = record.forceUpdate === true
  const canUpdate = grants.includes('update')
  return {
    identity,
    mismatch: false,
    commands,
    rejected,
    expectedAgentVersion: newer && canUpdate ? expected || undefined : undefined,
    expectedCloudflaredVersion: versionOf(record.expectedCloudflaredVersion) || undefined,
    forceUpdate: asked && canUpdate,
    updateNeedsConfirmation: (newer || asked) && !canUpdate,
  }
}

function readPin(pinned?: { connectorId?: string; tenantId?: string }): AgentIdentity | 'invalid' | null {
  if (!pinned?.connectorId && !pinned?.tenantId) return null
  const connectorId = idOf(pinned?.connectorId)
  const tenantId = idOf(pinned?.tenantId)
  if (!connectorId || !tenantId) return 'invalid'
  return { connectorId, tenantId }
}

function readIdentity(record: Record<string, unknown>): AgentIdentity | null {
  const connectorId = idOf(record.connectorId)
  const tenantId = idOf(record.tenantId)
  if (!connectorId || !tenantId) return null
  return { connectorId, tenantId }
}

function idOf(value: unknown, depth = 0): string {
  if (depth > 3) return ''
  if (typeof value === 'string' && OBJECT_ID.test(value)) return value.toLowerCase()
  if (value && typeof value === 'object' && '_id' in value && (value as { _id: unknown })._id !== value) {
    return idOf((value as { _id: unknown })._id, depth + 1)
  }
  return ''
}

function requiredGrant(action: string): Grant | 'cleanup' | null {
  switch (action) {
    case 'start': return 'tunnel'
    case 'stop':
    case 'stop-db-proxy':
    case 'cancel-load-test':
      return 'cleanup'
    case 'start-db-proxy': return 'db-proxy'
    case 'prepare-load-testing':
    case 'start-load-test':
      return 'load-test'
    default: return null
  }
}

function acceptCommand(raw: unknown, identity: AgentIdentity, grants: readonly Grant[]): AgentCommand | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'parámetros no permitidos'
  const command = raw as Record<string, unknown>
  if (idOf(command.connectorId) !== identity.connectorId || idOf(command.tenantId) !== identity.tenantId) {
    return 'no pertenece a este equipo'
  }
  if (typeof command.action !== 'string') return 'acción no permitida'
  const grant = requiredGrant(command.action)
  if (!grant) return 'acción no permitida'
  if (grant !== 'cleanup' && !grants.includes(grant)) {
    return `falta confirmación local (dockploy-agent allow ${grant})`
  }
  return parseFields(command)
}

function parseFields(command: Record<string, unknown>): AgentCommand | string {
  const action = command.action
  if (action === 'start') {
    const tunnelId = idOf(command.tunnelId)
    const alias = plainText(command.alias, 80)
    const port = portOf(command.port)
    const connectorToken = tokenOf(command.connectorToken)
    if (!tunnelId || !alias || port === null || !connectorToken) return 'parámetros no permitidos'
    return { action: 'start', tunnelId, alias, port, connectorToken }
  }
  if (action === 'stop') {
    const tunnelId = idOf(command.tunnelId)
    if (!tunnelId) return 'parámetros no permitidos'
    return { action: 'stop', tunnelId }
  }
  if (action === 'start-db-proxy') {
    const sessionId = idOf(command.sessionId)
    const alias = plainText(command.alias, 120)
    const engine = typeof command.engine === 'string' && ENGINES.has(command.engine) ? command.engine : ''
    if (!sessionId || !alias || !engine) return 'parámetros no permitidos'
    return { action: 'start-db-proxy', sessionId, alias, engine }
  }
  if (action === 'stop-db-proxy') {
    const sessionId = idOf(command.sessionId)
    if (!sessionId) return 'parámetros no permitidos'
    return { action: 'stop-db-proxy', sessionId }
  }
  if (action === 'prepare-load-testing' || action === 'cancel-load-test') {
    const runId = idOf(command.runId)
    if (!runId) return 'parámetros no permitidos'
    return { action, runId }
  }
  if (action === 'start-load-test') {
    const runId = idOf(command.runId)
    const targetUrl = httpUrl(command.targetUrl)
    const scenario = scenarioOf(command.scenario)
    const virtualUsers = intOf(command.virtualUsers, 1, 1_000)
    const concurrency = intOf(command.concurrency, 1, 50)
    const navigationTimeoutMs = intOf(command.navigationTimeoutMs, 1_000, 120_000)
    const afterClickTimeoutMs = intOf(command.afterClickTimeoutMs, 1_000, 60_000)
    if (!runId || !targetUrl || !scenario || virtualUsers === null || concurrency === null || navigationTimeoutMs === null || afterClickTimeoutMs === null) {
      return 'parámetros no permitidos'
    }
    return {
      action: 'start-load-test',
      runId,
      targetUrl,
      scenario,
      virtualUsers,
      concurrency,
      navigationTimeoutMs,
      afterClickTimeoutMs,
    }
  }
  return 'acción no permitida'
}

function plainText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.length > max) return null
  if (/[\u0000-\u001f\u007f]/.test(text)) return null
  return text
}

function portOf(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65_535) return null
  return value
}

function intOf(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) return null
  return value
}

function tokenOf(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (value.length < 20 || value.length > 4_096) return null
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return null
  return value
}

function httpUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2_000) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.username || url.password) return null
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  return url.toString()
}

function scenarioOf(value: unknown): LoadTestScenario | null {
  if (!value || typeof value !== 'object') return null
  let encoded = ''
  try {
    encoded = JSON.stringify(value)
  } catch {
    return null
  }
  if (!encoded || encoded.length > 20_000) return null
  const steps = (value as { steps?: unknown }).steps
  if (Array.isArray(steps) && steps.length > 20) return null
  try {
    return normalizeScenario(value)
  } catch {
    return null
  }
}

function versionOf(value: unknown): string | null {
  if (typeof value !== 'string' || !VERSION.test(value)) return null
  return value
}

function actionName(value: unknown): string {
  if (value && typeof value === 'object' && typeof (value as { action?: unknown }).action === 'string') {
    return (value as { action: string }).action.slice(0, 40)
  }
  return 'desconocida'
}
