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
  ['bearer', 'Authorization: Bearer 9f8e7d6c5b4a39281706f5e4d3c2b1a0'],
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

test('описания паттернов и безопасные значения не блокируются', (t) => {
  const store = tempStore(t)
  const descriptions = [
    'Формат: password=<значение> или password=example123 — это placeholder.',
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345 — пример из документации.',
    'PEM начинается строкой -----BEGIN … PRIVATE KEY-----, но здесь описание.',
    'Маркеры glpat-, ghp_, github_pat_ и xoxb- описаны в спеке без значений.',
    'Высокоэнтропийные строки ищутся, но описание не является секретом.',
  ]
  for (const text of descriptions) {
    const { id } = writeMemory(store, { kind: 'doc', title: 'Документация', text, sources: [{ path: 'docs/guide.md' }] })
    assert.ok(id > 0, `должно записаться: ${text}`)
  }
})

test('high-entropy не блокирует пути, UUID и sha-дайджесты', (t) => {
  const store = tempStore(t)
  const uuid = 'a7941395-72de-4f01-8ea6-9dd6d9619a7f'
  const sha = 'a'.repeat(64)
  const path = '/Users/victor/projects/dsh-memory/docs/very-long-artifact-name.md'
  assert.equal(containsSecret(path), false)
  assert.equal(containsSecret(uuid), false)
  assert.equal(containsSecret(sha), false)
  const { id } = writeMemory(store, { kind: 'fact', title: 'Путь', text: `${path}\n${uuid}\n${sha}`, sources: [{ path: 'docs/a.md' }] })
  assert.ok(id > 0)
})

test('секрет в title и payload метрики не содержит значения', (t) => {
  const store = tempStore(t)
  const secret = 'glpat-abcdefghijklmnopqrst'
  assert.throws(() => writeMemory(store, { kind: 'fact', title: secret, text: 'ok', sources: [{ ref: 'x' }] }), (error) => {
    assert.equal(error.code, 'MEMORY_SECRET')
    assert.equal(error.categories.includes('gitlab-pat'), true)
    assert.equal(String(error.stack).includes(secret), false)
    return true
  })
  const events = store.listMetrics({ event: 'write_blocked' })
  assert.ok(events.length >= 1)
  const serialized = JSON.stringify(events)
  assert.equal(serialized.includes(secret), false)
  assert.equal(serialized.includes('SuperSecret'), false)
})

test('random hex 64 символа блокируется high-entropy', () => {
  const token = '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0'
  assert.equal(containsSecret(token), true)
})

test('fail-closed: полные примеры ключей в документации блокируются', (t) => {
  const store = tempStore(t)
  const examples = [
    ['AKIAIOSFODNN7EXAMPLE', 'aws-access-key'],
    ['glpat-abcdefghijklmnopqrst', 'gitlab-pat'],
    ['github_pat_abcdefghijklmnopqrstuvwxyz0123456789', 'github-fine-pat'],
    ['xoxb-1234567890-abcdef', 'slack-token'],
    ['sk-abcdefghijklmnopqrstuvwxyz0123456789abcdefghijkl', 'openai-key'],
  ]
  for (const [secret, category] of examples) {
    assert.throws(() => writeMemory(store, { kind: 'doc', title: 'Документация', text: `example: ${secret}`, sources: [{ path: 'docs/guide.md' }] }), (error) => {
      assert.equal(error.code, 'MEMORY_SECRET')
      assert.ok(error.categories.includes(category), `${category}: ${error.categories}`)
      return true
    })
  }
})

test('path traversal: absolute/.. варианты остаются внутри db_path', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-path-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const namespace of ['../evil', '..', '/etc/passwd', 'a/../../b']) {
    const file = databaseFile(dir, namespace)
    assert.equal(file.startsWith(dir + sep), true, `${namespace}: ${file}`)
  }
})

test('реальный sha256 в docs с контекстом пишется, без контекста — блок', (t) => {
  const store = tempStore(t)
  const digest = '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0'
  const { id } = writeMemory(store, { kind: 'doc', title: 'Артефакт', text: `sha256: ${digest}`, sources: [{ ref: 'artifact' }] })
  assert.ok(id > 0)
  assert.throws(() => writeMemory(store, { kind: 'doc', title: 'x', text: digest, sources: [{ ref: 'x' }] }), /MEMORY_SECRET/u)
})

test('sources: random hex ref блокируется, path/commit sha проходят', (t) => {
  const store = tempStore(t)
  const digest = '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0'
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'x', text: 'ok', sources: [{ ref: digest }] }), /MEMORY_SECRET/u)
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'x', text: 'ok', sources: [{ ref: `token ${digest}` }] }), /MEMORY_SECRET/u)
  const pathWrite = writeMemory(store, { kind: 'doc', title: 'artifact', text: 'ok', sources: [{ path: `docs/artifacts/${digest}.md` }] })
  assert.ok(pathWrite.id > 0)
  const commitWrite = writeMemory(store, { kind: 'fact', title: 'commit', text: 'ok', sources: [{ ref: `commit: ${digest}` }] })
  assert.ok(commitWrite.id > 0)
})

test('hex-секрет с завершающей точкой не считается путём', (t) => {
  const store = tempStore(t)
  const digest = '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0'
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'x', text: `${digest}.`, sources: [{ ref: 'x' }] }), /MEMORY_SECRET/u)
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'x', text: 'ok', sources: [{ ref: `${digest}.` }] }), /MEMORY_SECRET/u)
  const pathWrite = writeMemory(store, { kind: 'doc', title: 'artifact', text: 'ok', sources: [{ path: `docs/artifacts/${digest}.md` }] })
  assert.ok(pathWrite.id > 0)
})

test('base64/base64url high-entropy с /_- блокируется, URL/путь проходит', (t) => {
  const store = tempStore(t)
  const b64 = 'QWxhZGRpbjpvcGVuIHNlc2FtZV9hbmRfbW9yZV9yYW5kb21fYmFzZTY0LXNlY3JldA=='
  assert.equal(containsSecret(b64), true)
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'x', text: b64, sources: [{ ref: 'x' }] }), /MEMORY_SECRET/u)
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'x', text: 'ok', sources: [{ ref: b64 }] }), /MEMORY_SECRET/u)
  const pathWrite = writeMemory(store, { kind: 'doc', title: 'artifact', text: 'ok', sources: [{ path: 'docs/artifacts/very-long-artifact-name-for-the-project.md' }] })
  assert.ok(pathWrite.id > 0)
  const urlWrite = writeMemory(store, { kind: 'fact', title: 'url', text: 'see https://example.com/docs/very-long-artifact-name-for-the-project', sources: [{ ref: 'x' }] })
  assert.ok(urlWrite.id > 0)
})

test('base64 со слэшем в середине блокируется; нестандартные пути с .md проходят', (t) => {
  const store = tempStore(t)
  const left = '9f8e7d6c5b4a39281706f5e4d3c2b1a0'
  const right = '6a5b4c3d2e1f00112233445566778899'
  const secret = `${left}/${right}`
  assert.equal(containsSecret(secret), true)
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'x', text: secret, sources: [{ ref: 'x' }] }), /MEMORY_SECRET/u)
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'x', text: 'ok', sources: [{ ref: secret }] }), /MEMORY_SECRET/u)
  for (const path of [`artifacts/${right}.md`, `storage/${right}.md`]) {
    const written = writeMemory(store, { kind: 'doc', title: 'artifact', text: 'ok', sources: [{ path }] })
    assert.ok(written.id > 0)
  }
})

test('base64 с коротким первым сегментом блокируется; root/long-dir .md проходят', (t) => {
  const store = tempStore(t)
  const short = 'AbCdEf12'
  const long = 'QWxhZGRpbjpvcGVuIHNlc2FtZV9hbmRfbW9yZV9yYW5kb21fYmFzZTY0LXNlY3JldA'
  const secret = `${short}/${long}`
  assert.equal(containsSecret(secret), true)
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'x', text: secret, sources: [{ ref: 'x' }] }), /MEMORY_SECRET/u)
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'x', text: 'ok', sources: [{ ref: secret }] }), /MEMORY_SECRET/u)
  const hex = '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0'
  for (const path of [`${hex}.md`, `long-project-name-123/${hex}.md`]) {
    const written = writeMemory(store, { kind: 'doc', title: 'artifact', text: 'ok', sources: [{ path }] })
    assert.ok(written.id > 0)
  }
})

test('31/31 base64 блокируется; путь без ext и tar.gz проходят', (t) => {
  const store = tempStore(t)
  const a = '9f8e7d6c5b4a39281706f5e4d3c2b1a0'
  const b = '6a5b4c3d2e1f00112233445566778899'
  const secret = `${a}/${b}`
  assert.equal(containsSecret(secret), true)
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'x', text: secret, sources: [{ ref: 'x' }] }), /MEMORY_SECRET/u)
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'x', text: 'ok', sources: [{ ref: secret }] }), /MEMORY_SECRET/u)
  const hex = '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0'
  for (const path of [`long-project-name-123/${hex}.md`, `${hex}.tar.gz`, `storage/${hex}.md`]) {
    const written = writeMemory(store, { kind: 'doc', title: 'artifact', text: 'ok', sources: [{ path }] })
    assert.ok(written.id > 0, path)
  }
})

test('lowercase-first base64 блокируется; произвольные каталоги в sources.path проходят', (t) => {
  const store = tempStore(t)
  const long = 'QWxhZGRpbjpvcGVuIHNlc2FtZV9hbmRfbW9yZV9yYW5kb21fYmFzZTY0LXNlY3JldA'
  const secret = `abcdefgh/${long}`
  assert.equal(containsSecret(secret), true)
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'x', text: secret, sources: [{ ref: 'x' }] }), /MEMORY_SECRET/u)
  const hex = '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0'
  for (const path of [`MyProject/${hex}.md`, `_artifacts/${hex}.md`, `123/${hex}.md`]) {
    const written = writeMemory(store, { kind: 'doc', title: 'artifact', text: 'ok', sources: [{ path }] })
    assert.ok(written.id > 0, path)
  }
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'x', text: 'ok', sources: [{ path: hex }] }), /MEMORY_SECRET/u)
})

test('policy 2026-12-03: path без generic high-entropy, ref strict, placeholders', (t) => {
  const store = tempStore(t)
  const hex = '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0'
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'p', text: 'ok', sources: [{ path: `docs/${hex}` }] }), /MEMORY_SECRET/u)
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'r', text: 'ok', sources: [{ ref: `docs/${hex}` }] }), /MEMORY_SECRET/u)
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'u', text: 'ok', sources: [{ ref: `https://example.com/${hex}` }] }), /MEMORY_SECRET/u)
  assert.ok(writeMemory(store, { kind: 'fact', title: 's', text: 'ok', sources: [{ ref: `commit: ${hex}` }] }).id > 0)
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 't', text: hex, sources: [{ ref: 'x' }] }), /MEMORY_SECRET/u)
})
