/**
 * Секрет-фильтр на записи и изоляция namespace (задача 057).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import test from 'node:test'

import { MemorySecretError, containsSecret, detectSecrets } from '../lib/secrets.js'
import { databaseFile, openStore } from '../lib/store.js'
import { searchMemory } from '../lib/search.js'
import { writeMemory } from '../lib/write.js'

function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-secrets-'))
  const store = openStore({ dbPath: dir, namespace: 'demo' })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  return store
}

const CASES = [
  ['gitlab', 'glpat-abcdefghijklmnopqrst'],
  ['github', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
  ['github-fine', 'github_pat_abcdefghijklmnopqrstuvwxyz0123456789'],
  ['openai', 'sk-abcdefghijklmnopqrstuvwxyz0123456789'],
  ['slack', 'xoxb-1234567890-abcdef'],
  ['aws', 'AKIAIOSFODNN7EXAMPLE'],
  ['pem', '-----BEGIN RSA PRIVATE KEY-----\nMIIE'],
  ['bearer', 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345'],
  ['password', 'password=SuperSecret123'],
]

test('каждая категория секрета отклоняется без эха значения', (t) => {
  const store = tempStore(t)
  for (const [name, secret] of CASES) {
    assert.ok(containsSecret(secret), `${name}: detector`)
    let error
    try {
      writeMemory(store, { kind: 'fact', title: 'x', text: secret, sources: [{ ref: 'x' }] })
    } catch (caught) {
      error = caught
    }
    assert.ok(error instanceof MemorySecretError, `${name}: MemorySecretError`)
    assert.equal(error.code, 'MEMORY_SECRET')
    assert.ok(error.categories.length > 0)
    assert.equal(error.message.includes(secret), false, `${name}: сообщение не эхо-ит секрет`)
  }
  assert.equal(store.countEntries(), 0)
  assert.ok(store.listMetrics({ event: 'write_blocked' }).length >= CASES.length)
})

test('обычный текст и документация о паттернах не блокируются', (t) => {
  const store = tempStore(t)
  assert.equal(containsSecret('Документация: используйте заголовок PRIVATE KEY только в примере'), false)
  assert.equal(containsSecret('маркеры ghp_ и sk- описаны в спеке'), false)
  const { id } = writeMemory(store, { kind: 'doc', title: 'Про ключи', text: 'В документации описан формат PRIVATE KEY, но ключа нет.', sources: [{ path: 'docs/a.md' }] })
  assert.ok(id > 0)
})

test('секрет в sources.ref/path отклоняется', (t) => {
  const store = tempStore(t)
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'ok', text: 'ok', sources: [{ ref: 'glpat-abcdefghijklmnopqrst' }] }), /MEMORY_SECRET/u)
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'ok', text: 'ok', sources: [{ path: 'AKIAIOSFODNN7EXAMPLE' }] }), /MEMORY_SECRET/u)
  assert.equal(store.countEntries(), 0)
})

test('namespace A не читает/не пишет B; ../ не выходит из db_path', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-isolation-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const a = openStore({ dbPath: dir, namespace: 'a' })
  const b = openStore({ dbPath: dir, namespace: 'b' })
  t.after(() => { a.close(); b.close() })
  writeMemory(a, { kind: 'fact', title: 'A secret-free', text: 'только для A', status: 'draft' })
  assert.equal(searchMemory(b, { query: 'только для A', status: 'all' }).length, 0)
  const traversal = databaseFile(dir, '../evil')
  const rel = relative(dir, traversal)
  assert.equal(rel.startsWith('..' + sep), false, `path traversal: ${traversal}`)
  assert.equal(traversal.startsWith(dir + sep), true)
})
