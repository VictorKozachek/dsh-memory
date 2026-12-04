/**
 * Интеграционный тест ops-приёмки 058: backup/restore, конкурентность 10×,
 * readonly, секреты, retention и dedupe — всё на временной копии, источник
 * остаётся неизменным.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { openStore } from '../lib/store.js'
import { writeMemory } from '../lib/write.js'

const CLI = new URL('../scripts/live-ops-058.mjs', import.meta.url).pathname
const T = new Date(2026, 11, 4, 12, 0, 0).getTime()

test('live-ops-058: restore, конкурентность, readonly, секреты, retention, dedupe', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-live-ops-058-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  const work = join(root, 'work')
  const out = join(root, 'ops.json')

  const store = openStore({ dbPath: source, namespace: 'dsh-memory' })
  writeMemory(store, { kind: 'fact', title: 'Память проекта', text: 'память проекта хранит проверенные факты и решения команды' }, { skipQuota: true })
  writeMemory(store, { kind: 'fact', title: 'Каскад', text: 'каскад L0 L1 L2 L3 вызывает основную модель только при промахе' }, { skipQuota: true })
  store.recordMetric('search', { query_hash: 'h1', hits: 1, latency_ms: 2, tokens_saved: 10 }, T)
  store.recordMetric('route', { layer: 'L1', injected_tokens: 10, tokens_saved_estimate: 0 }, T + 1)
  store.close()

  execFileSync(process.execPath, [CLI, '--source', source, '--work', work, '--out', out], { encoding: 'utf8', timeout: 120_000 })
  const report = JSON.parse(readFileSync(out, 'utf8'))
  const steps = report.steps

  // 1. Backup/restore: те же entries/archive/hit-rate, integrity ok, источник не изменён.
  assert.equal(steps.backup_restore.entries_preserved, true)
  assert.equal(steps.backup_restore.archive_preserved, true)
  assert.equal(steps.backup_restore.restore_integrity, 'ok')
  assert.equal(steps.backup_restore.export_integrity, 'ok')
  assert.equal(steps.backup_restore.hit_rate_before, steps.backup_restore.hit_rate_after)
  assert.equal(steps.backup_restore.source_modified_during_run, false, 'источник должен открываться только на чтение')
  assert.equal(steps.backup_restore.source_entries, 2)
  assert.equal(steps.backup_restore.restore_entries, 2)

  // 2. Конкурентность: 10 процессов, без ошибок и потери записей.
  assert.equal(steps.concurrency.workers, 10)
  assert.equal(steps.concurrency.failed, 0)
  assert.equal(steps.concurrency.entries_added, 10)
  assert.equal(steps.concurrency.distinct_titles, 10)
  assert.equal(steps.concurrency.integrity, 'ok')

  // 3. Readonly: 444 чинится до 600, запись идёт; read-only запись отклонена.
  assert.equal(steps.readonly.repaired_to_600, true)
  assert.equal(steps.readonly.write_after_repair.ok, true)
  assert.equal(steps.readonly.read_only_search_error, null)
  assert.ok(steps.readonly.read_only_search_hits > 0)
  assert.equal(steps.readonly.read_only_write_blocked, true)
  assert.equal(steps.readonly.read_only_write_error.code, 'MEMORY_DB_READONLY')

  // 4. Секреты: записи блокируются, индексатор пропускает файлы.
  assert.equal(steps.secrets.all_writes_blocked, true)
  assert.equal(steps.secrets.clean_write_ok, true)
  assert.equal(steps.secrets.secret_rows_after, 0)
  assert.equal(steps.secrets.indexer_ok, true)
  assert.equal(steps.secrets.indexer.secret_search_hits, 0)

  // 5. Retention: 1000 просроченных draft уходят в архив, активный размер падает.
  assert.equal(steps.retention.drafts_written, 1_000)
  assert.equal(steps.retention.archived, 1_000)
  assert.equal(steps.retention.entries_after, 0)
  assert.equal(steps.retention.archived_after, 1_000)
  assert.equal(steps.retention.active_size_dropped, true)

  // 6. Dedupe: near-дубль → один канон, дубль в архиве.
  assert.equal(steps.dedupe.ok, true)
  assert.equal(steps.dedupe.merged, 1)
  assert.equal(steps.dedupe.entries_after, 1)
})
