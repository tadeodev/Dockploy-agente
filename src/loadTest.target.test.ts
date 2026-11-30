import assert from 'node:assert/strict'
import test from 'node:test'
import { blockedAddress, loadTargetProblem } from './loadTest.js'

test('bloquea loopback, privadas y enlace local, también tras el DNS', async () => {
  assert.equal(blockedAddress('127.0.0.1'), true)
  assert.equal(blockedAddress('10.1.2.3'), true)
  assert.equal(blockedAddress('192.168.1.9'), true)
  assert.equal(blockedAddress('169.254.169.254'), true)
  assert.equal(blockedAddress('::1'), true)
  assert.equal(blockedAddress('8.8.8.8'), false)

  const resolve = async (host: string) => host === 'publico.test' ? ['8.8.8.8'] : ['127.0.0.1']
  assert.equal(await loadTargetProblem('https://publico.test/app', { resolve }), null)
  assert.equal(await loadTargetProblem('https://rebind.test/app', { resolve }), 'El destino resuelve a una dirección local, privada o de enlace local')
  assert.match(await loadTargetProblem('http://127.0.0.1/') ?? '', /local, privada o de enlace local/)
  assert.equal(await loadTargetProblem('file:///etc/passwd'), 'Solo se permiten URLs http o https')
  assert.equal(await loadTargetProblem('http://user:pass@publico.test/', { resolve }), 'La URL no puede llevar usuario ni contraseña')
  assert.equal(await loadTargetProblem('http://127.0.0.1/', { allowPrivate: true }), null)
})
