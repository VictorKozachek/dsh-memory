/**
 * Identity-дедуп и stale источника (задача 067).
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { indexWorkspace } from '../lib/indexer.js'
import { searchMemory } from '../lib/search.js'
import { openStore } from '../lib/store.js'
import { entryIdentity } from '../lib/write.js'
import { verifyMemory } from '../lib/verify.js'
import { writeMemory } from '../lib/write.js'

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0)
function temp(t) { const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-identity-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir }

test('identity: normalized text+path+ref+class, version+1', (t) => {
  const store = openStore({ dbPath: temp(t), namespace: 'demo', now: () => NOW })
  t.after(() => store.close())
  const first = writeMemory(store, { kind: 'fact', title: 'A', text: 'Текст  знания', sources: [{ path: 'docs/a.md' }] }, { now: () => NOW })
  const second = writeMemory(store, { kind: 'fact', title: 'A', text: 'текст знания', sources: [{ path: 'docs/a.md' }] }, { now: () => NOW + 10 })
  assert.equal(first.id, second.id)
  assert.equal(store.getEntry(first.id).version, 2)
  assert.equal(store.getEntry(first.id).updated_at, NOW + 10)
  assert.notEqual(entryIdentity({ text: 'x', path: 'a', class: 'facts' }), entryIdentity({ text: 'x', path: 'b', class: 'facts' }))
  const otherPath = writeMemory(store, { kind: 'fact', title: 'A', text: 'Текст знания', sources: [{ path: 'docs/b.md' }] }, { now: () => NOW })
  assert.notEqual(otherPath.id, first.id)
})

test('source_changed: verified → stale(source_changed), draft обновляется', (t) => {
  const workspace = temp(t)
  const dbDir = temp(t)
  mkdirSync(join(workspace, 'docs'), { recursive: true })
  const file = join(workspace, 'docs', 'a.md')
  writeFileSync(file, '# A\n\nold body')
  const store = openStore({ dbPath: dbDir, namespace: 'demo', now: () => NOW })
  t.after(() => store.close())
  indexWorkspace({ workspace, store, now: () => NOW })
  const verified = writeMemory(store, { kind: 'fact', title: 'Fact', text: 'fact old', sources: [{ path: 'docs/a.md' }] }, { now: () => NOW })
  verifyMemory(store, { id: verified.id, verified_by: 'reviewer:1' })
  writeFileSync(file, '# A\n\nnew body')
  indexWorkspace({ workspace, store, now: () => NOW + 1_000 })
  const stale = store.getEntry(verified.id)
  assert.equal(stale.status, 'stale')
  assert.equal(stale.stale_reason, 'source_changed')
  assert.ok(store.listEntriesBySource('docs/a.md').some((entry) => entry.title === 'Fact [reverify]' && entry.status === 'draft'))
  assert.equal(searchMemory(store, { query: 'fact old' }).length, 0)

  const draft = writeMemory(store, { kind: 'fact', title: 'Draft', text: 'draft old', sources: [{ path: 'docs/a.md' }] }, { now: () => NOW + 2_000 })
  writeFileSync(file, '# A\n\nnew body 2')
  const updated = writeMemory(store, { kind: 'fact', title: 'Draft', text: 'draft new', sources: [{ path: 'docs/a.md' }] }, { now: () => NOW + 3_000 })
  assert.equal(updated.id, draft.id)
  assert.equal(updated.status, 'draft')
  assert.equal(store.getEntry(draft.id).text, 'draft new')
})

test('source_gone: verified stale(source_gone), draft удалён', (t) => {
  const workspace = temp(t)
  const dbDir = temp(t)
  writeFileSync(join(workspace, 'a.md'), '# A\n\nbody')
  writeFileSync(join(workspace, 'b.md'), '# B\n\nbody b')
  const store = openStore({ dbPath: dbDir, namespace: 'demo', now: () => NOW })
  t.after(() => store.close())
  indexWorkspace({ workspace, store, now: () => NOW })
  const verified = writeMemory(store, { kind: 'fact', title: 'V', text: 'verified body', sources: [{ path: 'a.md' }] }, { now: () => NOW })
  verifyMemory(store, { id: verified.id, verified_by: 'reviewer:1' })
  const draft = writeMemory(store, { kind: 'fact', title: 'D', text: 'draft body', sources: [{ path: 'b.md' }] }, { now: () => NOW })
  unlinkSync(join(workspace, 'a.md'))
  unlinkSync(join(workspace, 'b.md'))
  indexWorkspace({ workspace, store, now: () => NOW + 1_000 })
  assert.equal(store.getEntry(verified.id).status, 'stale')
  assert.equal(store.getEntry(verified.id).stale_reason, 'source_gone')
  assert.equal(store.getEntry(draft.id), null)
})

test('legacy identity NULL backfill и разные draft по class/ref не сливаются', (t) => {
  const store = openStore({ dbPath: temp(t), namespace: 'demo', now: () => NOW })
  t.after(() => store.close())
  const legacy = store.insertEntry({ kind: 'fact', title: 'Legacy', text: 'legacy', status: 'draft', sourcePath: 'docs/a.md', sourceRef: 'r1', hash: 'legacy-hash', class: 'facts' })
  const written = writeMemory(store, { kind: 'fact', title: 'Legacy', text: 'legacy', sources: [{ path: 'docs/a.md', ref: 'r1' }] }, { now: () => NOW })
  assert.equal(written.id, legacy.id)
  assert.ok(store.getEntry(legacy.id).identity)
  const d1 = writeMemory(store, { kind: 'fact', title: 'F', text: 'x', sources: [{ path: 'docs/b.md', ref: 'r1' }], class: 'facts' }, { now: () => NOW })
  const d2 = writeMemory(store, { kind: 'decision', title: 'D', text: 'x', sources: [{ path: 'docs/b.md', ref: 'r1' }], class: 'decisions' }, { now: () => NOW })
  assert.notEqual(d1.id, d2.id)
})

test('source_changed draft touched+metric, source_gone indexer stale_reason', (t) => {
  const workspace = temp(t)
  const dbDir = temp(t)
  writeFileSync(join(workspace, 'a.md'), '# A\n\nold')
  const store = openStore({ dbPath: dbDir, namespace: 'demo', now: () => NOW })
  t.after(() => store.close())
  indexWorkspace({ workspace, store, now: () => NOW })
  const draft = writeMemory(store, { kind: 'fact', title: 'D', text: 'draft', sources: [{ path: 'a.md' }] }, { now: () => NOW })
  writeFileSync(join(workspace, 'a.md'), '# A\n\nnew')
  indexWorkspace({ workspace, store, now: () => NOW + 1_000 })
  assert.equal(store.getEntry(draft.id).status, 'draft')
  assert.equal(store.getEntry(draft.id).version, 2)
  assert.ok(store.listMetrics({ event: 'source_changed' }).some((row) => row.payload.touched >= 1))
  unlinkSync(join(workspace, 'a.md'))
  indexWorkspace({ workspace, store, now: () => NOW + 2_000 })
  const stale = store.database.prepare("SELECT stale_reason, status FROM entries WHERE source_path = 'a.md' AND author = 'indexer' LIMIT 1").get()
  assert.equal(stale.status, 'stale')
  assert.equal(stale.stale_reason, 'source_gone')
})

test('unique identity race: forced miss обновляет существующую, без throw', (t) => {
  const dir = temp(t)
  const a = openStore({ dbPath: dir, namespace: 'demo', now: () => NOW })
  const b = openStore({ dbPath: dir, namespace: 'demo', now: () => NOW })
  t.after(() => { a.close(); b.close() })
  const first = writeMemory(a, { kind: 'fact', title: 'Race', text: 'race', sources: [{ ref: 'r1' }] }, { now: () => NOW })
  // Эмулируем гонку: вторая сессия не увидела identity до вставки.
  const originalFind = b.findEntryByIdentity.bind(b)
  let identityCalls = 0
  b.findEntryByIdentity = (...args) => (identityCalls++ === 0 ? null : originalFind(...args))
  b.findEntryByHash = () => null
  const second = writeMemory(b, { kind: 'fact', title: 'Race', text: 'race', sources: [{ ref: 'r1' }, { ref: 'r2' }] }, { now: () => NOW + 1 })
  assert.equal(second.id, first.id)
  assert.equal(a.getEntry(first.id).version, 2)
  assert.equal(a.getEntry(first.id).deduped, undefined)
  assert.ok(a.listEntrySources(first.id).some((item) => item.ref === 'r2'))
})

test('reverify draft не дублируется при повторном source_changed и не в search', (t) => {
  const workspace = temp(t)
  const dbDir = temp(t)
  writeFileSync(join(workspace, 'a.md'), '# A\n\nold')
  const store = openStore({ dbPath: dbDir, namespace: 'demo', now: () => NOW })
  t.after(() => store.close())
  indexWorkspace({ workspace, store, now: () => NOW })
  const fact = writeMemory(store, { kind: 'fact', title: 'F', text: 'fact', sources: [{ path: 'a.md' }] }, { now: () => NOW })
  verifyMemory(store, { id: fact.id, verified_by: 'reviewer:1' })
  writeFileSync(join(workspace, 'a.md'), '# A\n\nnew1')
  indexWorkspace({ workspace, store, now: () => NOW + 1_000 })
  writeFileSync(join(workspace, 'a.md'), '# A\n\nnew2')
  indexWorkspace({ workspace, store, now: () => NOW + 2_000 })
  const reverify = store.listEntriesBySource('a.md').filter((entry) => entry.title === 'F [reverify]')
  assert.equal(reverify.length, 1)
  assert.equal(searchMemory(store, { query: 'F [reverify]' }).length, 0)
  assert.ok(store.listMetrics({ event: 'source_changed' }).some((row) => row.payload.reverify >= 1))
})
