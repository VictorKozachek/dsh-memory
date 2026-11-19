/**
 * Тесты следа памяти (задача 043): stale TTL/VACUUM, размер и namespace в
 * memory_stats, CLI doctor по нескольким БД.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { main } from '../lib/cli.js'
import { maintainStore } from '../lib/maintenance.js'
import { memoryStats } from '../lib/metrics.js'
import { openStore } from '../lib/store.js'

/** Временный каталог. */
function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-maintenance-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('maintainStore удаляет stale по TTL и делает VACUUM по порогу', (t) => {
  const dir = tempDir(t)
  const store = openStore({ dbPath: dir, namespace: 'demo', now: () => 1_000 })
  t.after(() => store.close())
  store.insertEntry({
    kind: 'fact',
    title: 'Устаревшая',
    text: 'устаревшая запись',
    status: 'verified',
    confidence: 1,
    sourcePath: 'docs/old.md',
    createdAt: 1_000,
    updatedAt: 1_000,
  })
  store.invalidateBySource({ path: 'docs/old.md' }, 1_000)
  assert.equal(store.countEntries(), 1)
  const result = maintainStore(store, { now: () => 100_000, staleRetentionMs: 0, vacuumThresholdBytes: 0 })
  assert.equal(result.pruned, 1)
  assert.equal(result.vacuumed, true)
  assert.equal(store.countEntries(), 0)
  assert.ok(result.after <= result.before)
})

test('memoryStats показывает namespace и размер БД', (t) => {
  const dir = tempDir(t)
  const store = openStore({ dbPath: dir, namespace: 'demo' })
  t.after(() => store.close())
  store.insertEntry({ kind: 'fact', title: 'A', text: 'текст', status: 'verified', confidence: 1 })
  const stats = memoryStats(store)
  assert.equal(stats.namespace, 'demo')
  assert.ok(stats.db_bytes > 0)
  assert.equal(stats.entries, 1)
})

test('CLI doctor показывает БД по namespace и размеры (--json)', (t) => {
  const dir = tempDir(t)
  const a = openStore({ dbPath: dir, namespace: 'alpha' })
  a.insertEntry({ kind: 'fact', title: 'A', text: 'alpha', status: 'verified', confidence: 1 })
  a.close()
  const b = openStore({ dbPath: dir, namespace: 'beta' })
  b.insertEntry({ kind: 'fact', title: 'B', text: 'beta', status: 'verified', confidence: 1 })
  b.close()

  let output = ''
  const code = main(['doctor', '--db-path', dir, '--json'], {
    env: {},
    stdout: { write: (chunk) => { output += chunk } },
    stderr: { write: () => {} },
  })
  assert.equal(code, 0)
  const report = JSON.parse(output)
  assert.equal(report.databases.length, 2)
  const alpha = report.databases.find((row) => row.namespace === 'alpha')
  assert.ok(alpha)
  assert.equal(alpha.entries, 1)
  assert.ok(alpha.bytes > 0)
})
