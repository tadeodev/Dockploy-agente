import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { runLoadTest } from './loadTest.js'
import {
  LOAD_TARGET_BLOCKED,
  LOAD_TARGET_INVALID,
  LOAD_TARGET_UNRESOLVED,
  assessLoadTarget,
  confirmLoadTarget,
  decideRequest,
  hostsFromAllowlist,
  isBlockedAddress,
  loadTargetConfirmMessage,
  vetRequest,
  type HostLookup,
} from './loadTarget.js'

const failLookup: HostLookup = async () => {
  throw new Error('no debe resolver')
}

test('rechaza loopback, privadas, enlace local, metadatos e IPv6 local', async () => {
  assert.equal(isBlockedAddress('127.0.0.1'), true)
  assert.equal(isBlockedAddress('10.1.2.3'), true)
  assert.equal(isBlockedAddress('192.168.1.9'), true)
  assert.equal(isBlockedAddress('172.16.0.1'), true)
  assert.equal(isBlockedAddress('172.31.255.255'), true)
  assert.equal(isBlockedAddress('169.254.169.254'), true)
  assert.equal(isBlockedAddress('100.64.0.1'), true)
  assert.equal(isBlockedAddress('0.0.0.0'), true)
  assert.equal(isBlockedAddress('::1'), true)
  assert.equal(isBlockedAddress('::'), true)
  assert.equal(isBlockedAddress('fd00:ec2::254'), true)
  assert.equal(isBlockedAddress('fe80::1'), true)
  assert.equal(isBlockedAddress('fec0::1'), true)
  assert.equal(isBlockedAddress('ff02::1'), true)
  assert.equal(isBlockedAddress('::ffff:7f00:1'), true)
  assert.equal(isBlockedAddress('::ffff:a9fe:a9fe'), true)
  assert.equal(isBlockedAddress('8.8.8.8'), false)
  assert.equal(isBlockedAddress('172.32.0.1'), false)
  assert.equal(isBlockedAddress('::ffff:808:808'), false)

  const blocked = [
    'http://127.0.0.1/',
    'http://127.1/',
    'http://2130706433/',
    'http://0x7f000001/',
    'http://0177.0.0.1/',
    'http://0/',
    'http://10.1.2.3:8080/',
    'http://192.168.1.9/',
    'http://169.254.169.254/latest/meta-data',
    'http://100.100.100.200/',
    'http://[::1]/',
    'http://[fd00:ec2::254]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:10.1.2.3]/',
    'http://localhost/',
    'http://localhost./',
    'http://foo.localhost/',
    'http://foo.local/',
    'http://foo.internal/',
    'http://metadata.google.internal./computeMetadata/v1/',
    'http://metadata.goog/',
    'http://router/',
  ]
  for (const url of blocked) {
    const decision = await assessLoadTarget(url, { lookup: failLookup, allowed: new Set([new URL(url).hostname]) })
    assert.equal(decision.ok, false, url)
    if (!decision.ok) assert.equal(decision.message, LOAD_TARGET_BLOCKED, url)
  }
})

test('un host público no confirmado no se abre, y el DNS privado tampoco aunque esté confirmado', async () => {
  const lookup: HostLookup = async (host) => {
    if (host === 'publico.test') return ['8.8.8.8']
    if (host === 'mixto.test') return ['8.8.8.8', '10.0.0.1']
    if (host === 'rebind.test') return ['::ffff:7f00:1']
    throw new Error('ENOTFOUND')
  }
  const allowed = new Set(['publico.test', 'rebind.test', 'mixto.test', 'roto.test'])

  const confirmed = await assessLoadTarget('https://publico.test/app', { lookup, allowed })
  assert.equal(confirmed.ok, true)

  assert.equal(await reason('https://publico.test/app', { lookup, allowed: new Set() }), loadTargetConfirmMessage('https://publico.test'))
  assert.equal(await reason('https://rebind.test/app', { lookup, allowed }), LOAD_TARGET_BLOCKED)
  assert.equal(await reason('https://mixto.test/', { lookup, allowed }), LOAD_TARGET_BLOCKED)
  assert.equal(await reason('https://roto.test/', { lookup, allowed }), LOAD_TARGET_UNRESOLVED)
  assert.equal(await reason('https://lento.test/', {
    allowed: new Set(['lento.test']),
    lookup: () => new Promise(() => undefined),
    lookupTimeoutMs: 30,
  }), LOAD_TARGET_UNRESOLVED)
  assert.equal(await reason('https://127.0.0.1.nip.io/', { lookup: async () => ['127.0.0.1'], allowed }), LOAD_TARGET_BLOCKED)
  assert.equal(await reason('file:///etc/passwd', { lookup: failLookup }), LOAD_TARGET_INVALID)
  assert.equal(await reason('http://user:pass@publico.test/', { lookup: failLookup, allowed }), LOAD_TARGET_INVALID)
  assert.equal(await reason('http://8.8.8.8/secret', { lookup: failLookup }), loadTargetConfirmMessage('http://8.8.8.8'))
})

async function reason(raw: string, options: Parameters<typeof assessLoadTarget>[1]): Promise<string> {
  const decision = await assessLoadTarget(raw, options)
  assert.equal(decision.ok, false)
  return decision.ok ? '' : decision.message
}

test('la redirección a otro host o a metadatos no sigue, y un recurso público sí', async () => {
  const lookup: HostLookup = async () => ['1.1.1.1']
  const allowed = new Set(['app.example.com'])
  const metadata = await vetRequest('http://169.254.169.254/latest/meta-data')
  assert.equal(metadata.ok, false)
  const asset = decideRequest(await vetRequest('https://cdn.example/app.js', { lookup }), false, allowed)
  assert.equal(asset.ok, true)
  const redirect = decideRequest(await vetRequest('https://otro.example/', { lookup }), true, allowed)
  assert.equal(redirect.ok, false)
  if (!redirect.ok) assert.equal(redirect.message, loadTargetConfirmMessage('https://otro.example'))
  const same = decideRequest(await vetRequest('https://app.example.com/ruta', { lookup }), true, allowed)
  assert.equal(same.ok, true)
  assert.equal((await vetRequest('ws://127.0.0.1/socket')).ok, false)
  assert.equal((await vetRequest('wss://cdn.example/socket', { lookup })).ok, true)
  assert.equal((await vetRequest('data:text/html,hi')).ok, true)
})

test('la confirmación local solo guarda hosts públicos', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dockploy-allow-'))
  const file = path.join(dir, 'allowed-load-hosts.json')
  const lookup: HostLookup = async (host) => host === 'app.example.com' ? ['1.2.3.4'] : ['10.0.0.1']
  try {
    await assert.rejects(() => confirmLoadTarget('http://10.1.2.3/', { file, lookup: failLookup }), new RegExp(LOAD_TARGET_BLOCKED))
    await assert.rejects(() => confirmLoadTarget('https://interno.example/', { file, lookup }), new RegExp(LOAD_TARGET_BLOCKED))
    const host = await confirmLoadTarget('https://App.Example.COM/ruta', { file, lookup })
    assert.equal(host, 'app.example.com')
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    const decision = await assessLoadTarget('https://app.example.com./health', {
      lookup,
      allowlistPath: file,
    })
    assert.equal(decision.ok, true)
    assert.deepEqual(
      [...hostsFromAllowlist(JSON.stringify({ hosts: ['app.example.com', '127.0.0.1', 'localhost', 'metadata.google.internal'] }))],
      ['app.example.com'],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('runLoadTest no abre el navegador contra loopback', async () => {
  const result = await runLoadTest({
    action: 'start-load-test',
    runId: 'test',
    targetUrl: 'http://127.0.0.1/',
    scenario: { steps: [] },
    virtualUsers: 1,
    concurrency: 1,
    navigationTimeoutMs: 1_000,
    afterClickTimeoutMs: 1_000,
  }, {
    signal: new AbortController().signal,
    onProgress: async () => undefined,
  })
  assert.equal(result.status, 'failed')
  assert.equal(result.failureReason, LOAD_TARGET_BLOCKED)
  assert.equal(result.users.length, 0)
})
