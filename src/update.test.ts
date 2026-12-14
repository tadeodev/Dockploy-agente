import assert from 'node:assert/strict'
import { test } from 'node:test'
import { commitIsTrusted } from './update.js'

test('acepta el commit oficial aunque GitHub no verifique su firma', () => {
  const sha = 'a'.repeat(40)
  const unsigned = { sha, verified: false }
  assert.equal(commitIsTrusted(sha, unsigned), true)
  assert.equal(commitIsTrusted(sha.toUpperCase() + '\n', { sha }), true)
})

test('rechaza commits distintos y respuestas sin SHA', () => {
  const sha = 'a'.repeat(40)
  assert.equal(commitIsTrusted(sha, { sha: 'b'.repeat(40) }), false)
  assert.equal(commitIsTrusted(sha, undefined), false)
  assert.equal(commitIsTrusted(sha, { sha: '' }), false)
  assert.equal(commitIsTrusted('', { sha: ' ' }), false)
})
