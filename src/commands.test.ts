import assert from 'node:assert/strict'
import test from 'node:test'
import {
  effectiveGrants,
  identityFromEnrollment,
  screenHeartbeat,
  type AgentCommand,
} from './commands.js'

const CONNECTOR = 'a'.repeat(24)
const TENANT = 'b'.repeat(24)
const TUNNEL = 'c'.repeat(24)
const TOKEN = 't'.repeat(40)

function heartbeat(commands: unknown[], extra: Record<string, unknown> = {}) {
  return screenHeartbeat({
    version: '0.5.5',
    pinned: { connectorId: CONNECTOR, tenantId: TENANT },
    body: {
      connectorId: CONNECTOR,
      tenantId: TENANT,
      commands,
      ...extra,
    },
  })
}

function start(extra: Record<string, unknown> = {}) {
  return {
    action: 'start',
    connectorId: CONNECTOR,
    tenantId: TENANT,
    tunnelId: TUNNEL,
    alias: 'api',
    port: 3000,
    connectorToken: TOKEN,
    ...extra,
  }
}

test('un túnel del equipo fijado pasa la lista blanca y pierde campos ajenos', () => {
  const screened = heartbeat([start({ evil: 'rm -rf', connectorToken: TOKEN })])
  assert.equal(screened.mismatch, false)
  assert.deepEqual(screened.commands, [{
    action: 'start',
    tunnelId: TUNNEL,
    alias: 'api',
    port: 3000,
    connectorToken: TOKEN,
  }])
  assert.equal('evil' in (screened.commands[0] as AgentCommand), false)
})

test('sin permisos guardados el emparejamiento confirma túneles y nada más', () => {
  assert.deepEqual(effectiveGrants(undefined), ['tunnel'])
  const screened = heartbeat([
    start(),
    { action: 'start-db-proxy', connectorId: CONNECTOR, tenantId: TENANT, sessionId: TUNNEL, alias: 'db', engine: 'mysql' },
  ])
  assert.deepEqual(screened.commands.map((command) => command.action), ['start'])
  assert.match(screened.rejected[0].reason, /allow db-proxy/)
})

test('una lista vacía no arranca túneles y sí acepta apagarlos', () => {
  const screened = screenHeartbeat({
    version: '0.5.5',
    grants: [],
    pinned: { connectorId: CONNECTOR, tenantId: TENANT },
    body: {
      connectorId: CONNECTOR,
      tenantId: TENANT,
      commands: [start(), { action: 'stop', connectorId: CONNECTOR, tenantId: TENANT, tunnelId: TUNNEL }],
    },
  })
  assert.deepEqual(screened.commands, [{ action: 'stop', tunnelId: TUNNEL }])
  assert.match(screened.rejected[0].reason, /allow tunnel/)
})

test('una orden de otro equipo o sin vínculo se rechaza entera', () => {
  const other = 'd'.repeat(24)
  const screened = heartbeat([
    start({ connectorId: other }),
    start({ tenantId: other }),
    { action: 'stop', tunnelId: TUNNEL },
    { action: 'exec', connectorId: CONNECTOR, tenantId: TENANT, cmd: 'id' },
  ])
  assert.equal(screened.commands.length, 0)
  assert.deepEqual(screened.rejected.map((item) => item.reason), [
    'no pertenece a este equipo',
    'no pertenece a este equipo',
    'no pertenece a este equipo',
    'acción no permitida',
  ])
})

test('un latido de otro usuario no ejecuta nada ni cambia la versión pedida', () => {
  const screened = screenHeartbeat({
    version: '0.5.5',
    grants: ['tunnel', 'update'],
    pinned: { connectorId: CONNECTOR, tenantId: TENANT },
    body: {
      connectorId: CONNECTOR,
      tenantId: 'e'.repeat(24),
      commands: [start()],
      forceUpdate: true,
      expectedAgentVersion: '9.0.0',
    },
  })
  assert.equal(screened.mismatch, true)
  assert.equal(screened.commands.length, 0)
  assert.equal(screened.forceUpdate, false)
  assert.equal(screened.expectedAgentVersion, undefined)
})

test('el primer latido válido fija la identidad que el llamador puede guardar', () => {
  const screened = screenHeartbeat({
    version: '0.5.5',
    body: { connectorId: CONNECTOR.toUpperCase(), tenantId: TENANT, commands: [start()] },
  })
  assert.deepEqual(screened.identity, { connectorId: CONNECTOR, tenantId: TENANT })
  assert.equal(screened.commands.length, 1)
})

test('parámetros fuera de la lista blanca no se ejecutan y el motivo no repite el secreto', () => {
  const screened = screenHeartbeat({
    version: '0.5.5',
    grants: ['tunnel', 'db-proxy', 'load-test'],
    pinned: { connectorId: CONNECTOR, tenantId: TENANT },
    body: {
      connectorId: CONNECTOR,
      tenantId: TENANT,
      commands: [
    start({ port: 0 }),
    start({ port: 65_536 }),
    start({ connectorToken: 'corto' }),
    start({ connectorToken: `${TOKEN}\n` }),
    { action: 'start-load-test', connectorId: CONNECTOR, tenantId: TENANT, runId: TUNNEL, targetUrl: 'javascript:alert(1)', scenario: { text: 'Entrar' }, virtualUsers: 1, concurrency: 1, navigationTimeoutMs: 1000, afterClickTimeoutMs: 1000 },
    { action: 'start-db-proxy', connectorId: CONNECTOR, tenantId: TENANT, sessionId: TUNNEL, alias: 'db', engine: 'ssh' },
      ],
    },
  })
  assert.equal(screened.commands.length, 0)
  assert.ok(screened.rejected.every((item) => item.reason === 'parámetros no permitidos'))
  assert.equal(JSON.stringify(screened.rejected).includes(TOKEN), false)
})

test('una simulación https con el permiso local sí pasa, con límites del servidor', () => {
  const ok = screenHeartbeat({
    version: '0.5.5',
    grants: ['tunnel', 'load-test'],
    pinned: { connectorId: CONNECTOR, tenantId: TENANT },
    body: {
      connectorId: CONNECTOR,
      tenantId: TENANT,
      commands: [{
        action: 'start-load-test',
        connectorId: CONNECTOR,
        tenantId: TENANT,
        runId: TUNNEL,
        targetUrl: 'https://app.example.test/ruta',
        scenario: { text: 'Entrar' },
        virtualUsers: 10,
        concurrency: 2,
        navigationTimeoutMs: 30_000,
        afterClickTimeoutMs: 8_000,
        shell: 'ignored',
      }],
    },
  })
  assert.equal(ok.commands.length, 1)
  assert.equal(ok.commands[0].action, 'start-load-test')
  if (ok.commands[0].action === 'start-load-test') {
    assert.equal('shell' in ok.commands[0], false)
    assert.deepEqual(ok.commands[0].scenario, { steps: [{ type: 'click', text: 'Entrar' }] })
  }

  const tooMany = screenHeartbeat({
    version: '0.5.5',
    grants: ['load-test'],
    pinned: { connectorId: CONNECTOR, tenantId: TENANT },
    body: {
      connectorId: CONNECTOR,
      tenantId: TENANT,
      commands: [{
        action: 'start-load-test',
        connectorId: CONNECTOR,
        tenantId: TENANT,
        runId: TUNNEL,
        targetUrl: 'https://app.example.test/',
        scenario: { text: 'Entrar' },
        virtualUsers: 1001,
        concurrency: 2,
        navigationTimeoutMs: 30_000,
        afterClickTimeoutMs: 8_000,
      }],
    },
  })
  assert.equal(tooMany.commands.length, 0)
})

test('actualizar exige confirmación local y una versión con forma de semver', () => {
  const blocked = heartbeat([], { forceUpdate: true, expectedAgentVersion: '9.0.0', expectedCloudflaredVersion: '2025.8.1' })
  assert.equal(blocked.forceUpdate, false)
  assert.equal(blocked.expectedAgentVersion, undefined)
  assert.equal(blocked.updateNeedsConfirmation, true)
  assert.equal(blocked.expectedCloudflaredVersion, '2025.8.1')

  const allowed = screenHeartbeat({
    version: '0.5.5',
    grants: ['tunnel', 'update'],
    pinned: { connectorId: CONNECTOR, tenantId: TENANT },
    body: {
      connectorId: CONNECTOR,
      tenantId: TENANT,
      commands: [],
      forceUpdate: true,
      expectedAgentVersion: '9.0.0',
      expectedCloudflaredVersion: 'latest; rm -rf /',
    },
  })
  assert.equal(allowed.forceUpdate, true)
  assert.equal(allowed.expectedAgentVersion, '9.0.0')
  assert.equal(allowed.expectedCloudflaredVersion, undefined)
  assert.equal(allowed.updateNeedsConfirmation, false)
})

test('el alta del equipo lee el usuario aunque venga anidado', () => {
  assert.deepEqual(identityFromEnrollment({
    _id: CONNECTOR.toUpperCase(),
    createdBy: { _id: TENANT, name: 'Ana' },
  }), { connectorId: CONNECTOR, tenantId: TENANT })
  assert.throws(() => identityFromEnrollment({ _id: CONNECTOR }), /pertenece/)
})
