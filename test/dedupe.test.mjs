/**
 * Тесты near-duplicate merge и retention-архива (задача 053).
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { dedupeStore, normalizeText, similarity } from '../lib/dedupe.js'
import { maintainStore } from '../lib/maintenance.js'
import { memoryStats } from '../lib/metrics.js'
import { searchMemory } from '../lib/search.js'
import { openStore } from '../lib/store.js'

const NOW = Date.UTC(2026, 11, 2, 15, 0, 0)

function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-dedupe-'))
  const store = openStore({ dbPath: dir, namespace: 'demo', now: () => NOW })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  return store
}

test('нормализация и similarity', () => {
  assert.equal(normalizeText('  Память,  ПРОЕКТ! '), 'память проект')
  assert.equal(similarity('Память проекта', 'память, проекта.'), 1)
  assert.ok(similarity('память проекта', 'память проекта хранит знания') < 0.9)
})

test('near-duplicate merge: канон verified, union источников, архив merged_into', (t) => {
  const store = tempStore(t)
  const canonical = store.insertEntry({
    kind: 'fact', title: 'Память проекта', text: 'Память проекта хранится в SQLite.',
    status: 'verified', confidence: 1, sourcePath: 'docs/a.md', createdAt: NOW - 100,
  })
  store.addEntrySources(canonical.id, [{ path: 'docs/a.md' }])
  const duplicate = store.insertEntry({
    kind: 'fact', title: 'память проекта', text: 'память проекта хранится в sqlite',
    status: 'draft', sourcePath: 'docs/b.md', createdAt: NOW,
  })
  store.addEntrySources(duplicate.id, [{ path: 'docs/b.md' }])

  const dry = dedupeStore(store, { dryRun: true, threshold: 0.9 })
  assert.equal(dry.groups.length, 1)
  assert.equal(store.countEntries(), 2, 'dry-run не меняет БД')

  const applied = dedupeStore(store, { threshold: 0.9 })
  assert.equal(applied.merged, 1)
  assert.equal(store.countEntries(), 1)
  const sources = store.listEntrySources(canonical.id).map((source) => source.path).sort()
  assert.deepEqual(sources, ['docs/a.md', 'docs/b.md'])
  const archived = store.getArchived(duplicate.id)
  assert.equal(archived.merged_into, canonical.id)
  assert.equal(archived.reason, 'near-duplicate')
  assert.ok(!searchMemory(store, { query: 'память проекта' }).some((row) => row.id === duplicate.id))
  assert.equal(memoryStats(store).archived, 1)
  assert.equal(dedupeStore(store, { threshold: 0.9 }).merged, 0, 'apply идемпотентен')
})

test('разные факты с общими словами не сливаются', (t) => {
  const store = tempStore(t)
  store.insertEntry({ kind: 'fact', title: 'Память проекта', text: 'память проекта хранит документы в SQLite', status: 'verified', createdAt: NOW })
  store.insertEntry({ kind: 'fact', title: 'Память проекта', text: 'память проекта запускается после перезапуска DSH', status: 'verified', createdAt: NOW })
  assert.equal(dedupeStore(store, { threshold: 0.9 }).merged, 0)
  assert.equal(store.countEntries(), 2)
})

test('retention: 1000 draft/stale → архив, не DELETE; stats/search/размер', (t) => {
  const store = tempStore(t)
  for (let index = 0; index < 1_000; index += 1) {
    const { id } = store.insertEntry({
      kind: index % 2 === 0 ? 'answer' : 'fact',
      title: `Старое ${index}`,
      text: `старый текст ${index}`,
      status: index % 2 === 0 ? 'draft' : 'stale',
      class: index % 2 === 0 ? 'cards' : 'facts',
      createdAt: NOW - 100 * 24 * 60 * 60 * 1_000,
      updatedAt: NOW - 100 * 24 * 60 * 60 * 1_000,
    })
    if (index === 0) {
      store.updateEntry(id, { sourcePath: 'docs/old.md' })
      store.addEntrySources(id, [{ path: 'docs/old.md' }])
    }
  }
  const before = store.countEntries()
  const result = maintainStore(store, { now: () => NOW, vacuumThresholdBytes: 0 })
  assert.equal(before, 1_000)
  assert.equal(result.archived, 1_000)
  assert.equal(store.countEntries(), 0)
  assert.equal(store.countArchived(), 1_000)
  assert.equal(memoryStats(store).archived, 1_000)
  assert.equal(searchMemory(store, { query: 'старый текст' }).length, 0)
  assert.equal(result.vacuumed, true)
  assert.ok(result.after < result.before, 'VACUUM должен уменьшить файл')
  assert.deepEqual(JSON.parse(store.getArchived(1).sources), [{ path: 'docs/old.md', ref: null }])
})


test('CLI dedupe: --dry-run не меняет, --apply сливает', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-dedupe-cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = openStore({ dbPath: dir, namespace: 'demo' })
  store.insertEntry({ kind: 'fact', title: 'Память', text: 'Память проекта в SQLite.', status: 'verified' })
  store.insertEntry({ kind: 'fact', title: 'память', text: 'память проекта в sqlite', status: 'draft' })
  store.close()
  const cli = join(dirname(fileURLToPath(import.meta.url)), '../bin/dsh-memory.js')
  const dry = JSON.parse(execFileSync(process.execPath, [cli, 'dedupe', '--dry-run', '--db-path', dir, '--namespace', 'demo', '--json'], { encoding: 'utf8' }))
  assert.equal(dry.dry_run, true)
  assert.equal(dry.entries_before, 2)
  assert.equal(dry.entries_after, 2)
  const applied = JSON.parse(execFileSync(process.execPath, [cli, 'dedupe', '--apply', '--db-path', dir, '--namespace', 'demo', '--json'], { encoding: 'utf8' }))
  assert.equal(applied.merged, 1)
  assert.equal(applied.entries_after, 1)
})


test('dedupe --dry-run не падает на БД без archive (v6/readOnly)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-dedupe-v6-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = openStore({ dbPath: dir, namespace: 'demo' })
  store.insertEntry({ kind: 'fact', title: 'A', text: 'одинаковый текст' })
  store.insertEntry({ kind: 'fact', title: 'a', text: 'одинаковый текст' })
  store.database.exec('DROP TABLE archive')
  store.close()
  const cli = join(dirname(fileURLToPath(import.meta.url)), '../bin/dsh-memory.js')
  const out = JSON.parse(execFileSync(process.execPath, [cli, 'dedupe', '--dry-run', '--db-path', dir, '--namespace', 'demo', '--json'], { encoding: 'utf8' }))
  assert.equal(out.dry_run, true)
  assert.equal(out.archived, 0)
})

test('maintainStore соблюдает переданные cards/draft TTL', (t) => {
  const store = tempStore(t)
  const old = NOW - 20 * 24 * 60 * 60 * 1_000
  const cardOld = store.insertEntry({ kind: 'answer', title: 'card 20d', text: 'card old', status: 'verified', class: 'cards', createdAt: old, updatedAt: old })
  const cardNew = store.insertEntry({ kind: 'answer', title: 'card 10d', text: 'card new', status: 'verified', class: 'cards', createdAt: NOW - 10 * 24 * 60 * 60 * 1_000, updatedAt: NOW })
  const result = maintainStore(store, { now: () => NOW, cardsTtlMs: 14 * 24 * 60 * 60 * 1_000, draftRetentionMs: 7 * 24 * 60 * 60 * 1_000 })
  assert.equal(result.archived, 1)
  assert.ok(store.getArchived(cardOld.id))
  assert.equal(store.getArchived(cardNew.id), null)
})

test('readOnly memoryStats/metrics без archive не падает (pre-v7)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-nov7-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = openStore({ dbPath: dir, namespace: 'demo' })
  store.insertEntry({ kind: 'fact', title: 'A', text: 'a', status: 'verified' })
  store.database.exec('DROP TABLE archive')
  store.close()
  const ro = openStore({ dbPath: dir, namespace: 'demo', readOnly: true })
  assert.equal(memoryStats(ro).archived, 0)
  ro.close()
  const cli = join(dirname(fileURLToPath(import.meta.url)), '../bin/dsh-memory.js')
  const out = JSON.parse(execFileSync(process.execPath, [cli, 'metrics', '--db-path', dir, '--namespace', 'demo', '--json'], { encoding: 'utf8' }))
  assert.equal(out.namespaces[0].entries, 1)
  assert.equal(out.namespaces[0].archived, 0)
})
