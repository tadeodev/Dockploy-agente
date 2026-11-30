import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTargetAllowed } from './loadTest.js'

test('el test de carga acepta http(s), también en la red del despliegue', () => {
  assert.equal(loadTargetAllowed('http://127.0.0.1:3000/'), true)
  assert.equal(loadTargetAllowed('https://app.interno/health'), true)
  assert.equal(loadTargetAllowed('http://10.1.2.3:8080/'), true)
  assert.equal(loadTargetAllowed('file:///etc/passwd'), false)
  assert.equal(loadTargetAllowed('http://169.254.169.254/latest/meta-data'), false)
  assert.equal(loadTargetAllowed('http://user:pass@app.interno/'), false)
  assert.equal(loadTargetAllowed('no-es-una-url'), false)
})
