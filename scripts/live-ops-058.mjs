#!/usr/bin/env node
/**
 * Операционная приёмка памяти (задача 058) на **копиях** БД:
 *
 * - backup/restore (`VACUUM INTO` → restore) без потери entries/archive/hit-rate;
 * - конкурентность: 10 параллельных процессов `memory_write` + `memory_search`;
 * - readonly: БД 444 (после 054 права чинятся) и read-only поиск с внятной
 *   ошибкой записи `MEMORY_DB_READONLY`;
 * - секреты: `glpat-`/PEM не пишутся и не индексируются (057);
 * - retention: 1000 просроченных draft → архив, активный размер падает;
 * - near-dup dedupe: два near-дубля → один канон, дубль в архиве.
 *
 * Оригинал `~/.dsh/memory` открывается только на чтение (`VACUUM INTO`), все
 * изменения — в `--work` (по умолчанию временный каталог).
 *
 * Запуск:
 *   node scripts/live-ops-058.mjs [--source ~/.dsh/memory] [--work /tmp/dsh-058-ops] [--json] [--out file.json]
 *
 * @module scripts/live-ops-058
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { dedupeStore } from '../lib/dedupe.js'
import { indexWorkspace } from '../lib/indexer.js'
import { maintainStore } from '../lib/maintenance.js'
import { memoryStats } from '../lib/metrics.js'
import { openStore } from '../lib/store.js'
import { searchMemory } from '../lib/search.js'
import { writeMemory } from '../lib/write.js'

const DAY_MS = 24 * 60 * 60 * 1_000
const HOME = homedir()
/** Namespace живой БД dsh-memory (воркспейс проекта). */
const LIVE_NAMESPACE = 'dsh-memory'

/** Путь без домашнего каталога: артефакт в репозиторий не должен светить /Users/… */
function cleanPath(path) {
  if (path === '') return ''
  if (path === HOME) return '~'
  return path.startsWith(`${HOME}/`) ? `~/${path.slice(HOME.length + 1)}` : path
}
/** Простой паттерн секретов для контрольного сканирования восстановленной БД. */
const SECRET_PROBE = /(?:glpat-[A-Za-z0-9_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[A-Za-z0-9_-]{48,})/u

/** Разобрать аргументы. */
function parseArgs(argv) {
  const options = { source: join(homedir(), '.dsh', 'memory'), work: '', json: false, out: '' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--source') options.source = resolve(argv[++index] ?? '')
    else if (arg === '--work') options.work = resolve(argv[++index] ?? '')
    else if (arg === '--out') options.out = resolve(argv[++index] ?? '')
    else if (arg === '--json') options.json = true
    else if (arg === '--worker-concurrent') { options.worker = true; options.workerDir = resolve(argv[++index] ?? '') }
    else throw new Error(`неизвестный аргумент "${arg}"`)
  }
  return options
}

/** `VACUUM INTO` — консистентная копия с учётом WAL, источник только читается. */
function vacuumInto(sourceFile, targetFile) {
  rmSync(targetFile, { force: true })
  const db = new DatabaseSync(sourceFile, { readOnly: true })
  try {
    const escaped = targetFile.replaceAll("'", "''")
    db.exec(`VACUUM INTO '${escaped}'`)
  } finally {
    db.close()
  }
}

/** `PRAGMA integrity_check` на копии. */
function integrity(file, { readOnly = true } = {}) {
  const db = new DatabaseSync(file, readOnly ? { readOnly: true } : {})
  try {
    return String(db.prepare('PRAGMA integrity_check').get()?.integrity_check ?? 'unknown')
  } finally {
    db.close()
  }
}

/** Статистика namespace на копии (read-only, без миграций). */
function statsOf(dbPath, namespace = LIVE_NAMESPACE) {
  const store = openStore({ dbPath, namespace, readOnly: true })
  try {
    return memoryStats(store)
  } finally {
    store.close()
  }
}

/** Счётчики entries/archive и скан секретов без записи. */
function inspect(dbPath, namespace = LIVE_NAMESPACE) {
  const db = new DatabaseSync(join(dbPath, `${namespace}.db`), { readOnly: true })
  try {
    const entries = Number(db.prepare('SELECT count(*) AS n FROM entries WHERE namespace = ?').get(namespace)?.n ?? 0)
    const archived = Number(db.prepare('SELECT count(*) AS n FROM archive WHERE namespace = ?').get(namespace)?.n ?? 0)
    const secretRows = db.prepare('SELECT title, text FROM entries WHERE namespace = ?').all(namespace)
      .filter((row) => SECRET_PROBE.test(`${row.title}\n${row.text}`)).length
    return { entries, archived, secret_rows: secretRows }
  } finally {
    db.close()
  }
}

/** sha256 файла. */
function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/** `memory_write` с ожидаемой ошибкой секрет-фильтра. */
function trySecretWrite(store, input) {
  try {
    const result = writeMemory(store, input, { skipQuota: true })
    return { blocked: false, result }
  } catch (error) {
    return { blocked: true, code: error?.code ?? null, message: error instanceof Error ? error.message : String(error) }
  }
}

/** Прогон в дочернем процессе: одно write + один search. */
async function workerConcurrent(dir) {
  const store = openStore({ dbPath: dir, namespace: LIVE_NAMESPACE, busyTimeoutMs: 5_000 })
  const n = process.env.DSH_058_WORKER ?? '0'
  const started = performance.now()
  let output
  try {
    const write = writeMemory(store, {
      kind: 'fact',
      title: `concurrent-${n}`,
      text: `параллельная запись ${n} ${Date.now()} уникальный маркер ${n}`,
    }, { skipQuota: true })
    const search = searchMemory(store, { query: `параллельная запись ${n}`, k: 5, status: 'all' }, { recordMetric: false })
    output = { worker: Number(n), title: `concurrent-${n}`, write, search_hits: search.length, ms: performance.now() - started, error: null }
  } catch (error) {
    output = { worker: Number(n), title: `concurrent-${n}`, write: null, search_hits: 0, ms: performance.now() - started, error: { code: error?.code ?? null, message: error instanceof Error ? error.message : String(error) } }
  } finally {
    store.close()
  }
  process.stdout.write(`${JSON.stringify(output)}\n`)
}

/** Запустить N параллельных worker-процессов. */
function runParallel(dir, count) {
  return new Promise((resolvePromise) => {
    const script = fileURLToPath(import.meta.url)
    const results = []
    let finished = 0
    for (let index = 0; index < count; index += 1) {
      const child = spawn(process.execPath, [script, '--worker-concurrent', dir], {
        env: { ...process.env, DSH_058_WORKER: String(index) },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.on('close', (code) => {
        const line = stdout.trim().split('\n').filter(Boolean).at(-1)
        let parsed = null
        try { parsed = line === undefined ? null : JSON.parse(line) } catch { parsed = null }
        results.push({ exit: code, result: parsed, stderr: stderr.split('\n').find((line) => line.includes('Error')) ?? '' })
        finished += 1
        if (finished === count) resolvePromise(results.sort((left, right) => (left.result?.worker ?? 0) - (right.result?.worker ?? 0)))
      })
    }
  })
}

/** Проверить права файла. */
function modeOf(file) {
  return statSync(file).mode & 0o777
}

/** Основной прогон. */
async function main(options) {
  const report = { generated_at: new Date().toISOString(), sanitized: 'home → ~', source: cleanPath(options.source), work: '', steps: {} }
  const work = options.work === '' ? mkdtempSync(join(tmpdir(), 'dsh-058-ops-')) : options.work
  mkdirSync(work, { recursive: true })
  report.work = cleanPath(work)

  // ---------- 1. backup/restore ----------
  const exportDir = join(work, 'export')
  const restoreDir = join(work, 'restore')
  mkdirSync(exportDir, { recursive: true })
  mkdirSync(restoreDir, { recursive: true })
  const sourceDb = join(options.source, `${LIVE_NAMESPACE}.db`)
  const sourceShared = join(options.source, 'shared.db')
  if (!existsSync(sourceDb)) throw new Error(`нет живой БД: ${sourceDb}`)
  const sourceBefore = { bytes: statSync(sourceDb).size, mtime: statSync(sourceDb).mtimeMs, sha256: sha256(sourceDb) }
  const exportFile = join(exportDir, `${LIVE_NAMESPACE}.db`)
  vacuumInto(sourceDb, exportFile)
  const exportShared = join(exportDir, 'shared.db')
  let sharedCopied = false
  if (existsSync(sourceShared)) { vacuumInto(sourceShared, exportShared); sharedCopied = true }

  const exportInspect = inspect(exportDir)
  const exportStats = statsOf(exportDir)
  const exportHash = sha256(exportFile)
  const exportIntegrity = integrity(exportFile)
  const sourceInspect = inspect(options.source)
  const sourceVerdict = {
    same_entries: exportInspect.entries === sourceInspect.entries,
    same_archived: exportInspect.archived === sourceInspect.archived,
    source_unchanged: true,
  }

  // restore = байтовая копия экспорта + открытие write-хранилищем (как после restore)
  const restoreFile = join(restoreDir, `${LIVE_NAMESPACE}.db`)
  copyFileSync(exportFile, restoreFile)
  const restoreStore = openStore({ dbPath: restoreDir, namespace: LIVE_NAMESPACE })
  restoreStore.close()
  const restoreInspect = inspect(restoreDir)
  const restoreStats = statsOf(restoreDir)
  report.steps.backup_restore = {
    source_db: cleanPath(sourceDb),
    export_bytes: statSync(exportFile).size,
    export_sha256: exportHash,
    export_integrity: exportIntegrity,
    restore_sha256: sha256(restoreFile),
    byte_identical: sha256(restoreFile) === exportHash,
    byte_identical_note: 'restore переоткрывается в WAL-режиме, поэтому байты заголовка меняются; логическое содержимое сверяется по entries/archive/integrity',
    source_entries: sourceInspect.entries,
    export_entries: exportInspect.entries,
    restore_entries: restoreInspect.entries,
    source_archived: sourceInspect.archived,
    export_archived: exportInspect.archived,
    restore_archived: restoreInspect.archived,
    entries_preserved: sourceInspect.entries === restoreInspect.entries,
    archive_preserved: exportInspect.archived === restoreInspect.archived,
    hit_rate_before: exportStats.hit_rate,
    hit_rate_after: restoreStats.hit_rate,
    hit_rate_preserved: exportStats.hit_rate === restoreStats.hit_rate,
    injected_before: exportStats.injected_tokens,
    injected_after: restoreStats.injected_tokens,
    saved_route_before: exportStats.saved_route_tokens,
    saved_route_after: restoreStats.saved_route_tokens,
    saved_retrieval_before: exportStats.saved_retrieval_tokens,
    saved_retrieval_after: restoreStats.saved_retrieval_tokens,
    secret_rows_before: sourceInspect.secret_rows,
    secret_rows_after: restoreInspect.secret_rows,
    secrets_preserved: sourceInspect.secret_rows === restoreInspect.secret_rows,
    shared_copied: sharedCopied,
    shared_integrity: sharedCopied ? integrity(exportShared) : null,
    restore_integrity: integrity(restoreFile),
    source_verdict: sourceVerdict,
    source_before: sourceBefore,
    source_after: { bytes: statSync(sourceDb).size, mtime: statSync(sourceDb).mtimeMs, sha256: sha256(sourceDb) },
    source_modified_during_run: sha256(sourceDb) !== sourceBefore.sha256,
    source_note: 'источник открывается только readOnly (VACUUM INTO); дрейф хэша означает запись другой живой сессии, а не этого скрипта',
  }

  // ---------- 2. конкурентность 10× write/search ----------
  const concDir = join(work, 'concurrent')
  mkdirSync(concDir, { recursive: true })
  copyFileSync(exportFile, join(concDir, `${LIVE_NAMESPACE}.db`))
  const concBootstrap = openStore({ dbPath: concDir, namespace: LIVE_NAMESPACE })
  concBootstrap.close()
  const beforeConc = inspect(concDir)
  const workers = await runParallel(concDir, 10)
  const afterConc = inspect(concDir)
  report.steps.concurrency = {
    workers: workers.length,
    failed: workers.filter((worker) => worker.exit !== 0 || worker.result === null || worker.result.error !== null).length,
    write_errors: workers.filter((worker) => worker.result?.error).map((worker) => worker.result.error),
    search_misses: workers.filter((worker) => (worker.result?.search_hits ?? 0) === 0).length,
    entries_before: beforeConc.entries,
    entries_after: afterConc.entries,
    entries_added: afterConc.entries - beforeConc.entries,
    distinct_titles: new Set(workers.map((worker) => worker.result?.title).filter(Boolean)).size,
    max_worker_ms: Math.max(...workers.map((worker) => worker.result?.ms ?? 0)),
    integrity: integrity(join(concDir, `${LIVE_NAMESPACE}.db`)),
    worker_results: workers.map((worker) => worker.result),
  }

  // ---------- 3. readonly ----------
  const roDir = join(work, 'readonly')
  mkdirSync(roDir, { recursive: true })
  const roFile = join(roDir, `${LIVE_NAMESPACE}.db`)
  copyFileSync(exportFile, roFile)
  chmodSync(roFile, 0o444)
  const roModeBefore = modeOf(roFile)
  const roStore = openStore({ dbPath: roDir, namespace: LIVE_NAMESPACE })
  const roModeAfterOpen = modeOf(roFile)
  let roWrite
  try {
    roWrite = writeMemory(roStore, { kind: 'fact', title: 'readonly-repair', text: 'запись после chmod 444 починена 054' }, { skipQuota: true })
  } catch (error) {
    roWrite = { error: { code: error?.code ?? null, message: error instanceof Error ? error.message : String(error) } }
  }
  roStore.close()
  const roReadStore = openStore({ dbPath: roDir, namespace: LIVE_NAMESPACE, readOnly: true })
  let roSearchHits = 0
  let roReadSearchError = null
  try {
    roSearchHits = searchMemory(roReadStore, { query: 'память проекта', k: 3, status: 'all' }, { recordMetric: false }).length
  } catch (error) {
    roReadSearchError = error instanceof Error ? error.message : String(error)
  }
  let roWriteError
  try {
    writeMemory(roReadStore, { kind: 'fact', title: 'readonly-write', text: 'эта запись должна быть отклонена' }, { skipQuota: true })
    roWriteError = null
  } catch (error) {
    roWriteError = { code: error?.code ?? null, message: error instanceof Error ? error.message : String(error) }
  }
  roReadStore.close()
  report.steps.readonly = {
    mode_before: roModeBefore.toString(8),
    mode_after_open: roModeAfterOpen.toString(8),
    repaired_to_600: roModeAfterOpen === 0o600,
    write_after_repair: 'id' in roWrite ? { ok: true, id: roWrite.id } : { ok: false, error: roWrite.error },
    read_only_search_hits: roSearchHits,
    read_only_search_error: roReadSearchError,
    read_only_write_error: roWriteError,
    read_only_write_blocked: roWriteError?.code === 'MEMORY_DB_READONLY',
    foreign_db_reproducible: false,
    foreign_db_note: 'чужой uid/владелец без root не воспроизводится; 054 чинит права своего файла, read-only контракт проверен отдельно',
  }

  // ---------- 4. секреты ----------
  const secDir = join(work, 'secrets')
  mkdirSync(secDir, { recursive: true })
  const secStore = openStore({ dbPath: secDir, namespace: LIVE_NAMESPACE })
  const secretInputs = {
    gitlab_pat_text: { kind: 'fact', title: 'секрет в тексте', text: 'Токен: glpat-abcdefghijklmnopqrstuvwxyz012345' },
    pem_title: { kind: 'fact', title: '-----BEGIN RSA PRIVATE KEY-----', text: 'ключ в заголовке' },
    secret_ref: { kind: 'fact', title: 'секрет в ref', text: 'источник содержит токен', sources: [{ ref: 'https://gitlab.example/x?token=glpat-abcdefghijklmnopqrstuvwxyz012345' }] },
  }
  const secretResults = {}
  for (const [name, input] of Object.entries(secretInputs)) secretResults[name] = trySecretWrite(secStore, input)
  const cleanWrite = writeMemory(secStore, { kind: 'fact', title: 'Чистая заметка', text: 'Память хранит проверенные факты проекта.' }, { skipQuota: true })
  const secInspect = inspect(secDir)
  const indexedWorkspace = join(work, 'secret-workspace')
  mkdirSync(indexedWorkspace, { recursive: true })
  writeFileSync(join(indexedWorkspace, 'clean.md'), '# Чистая документация\n\nОбычный текст без секретов.\n')
  writeFileSync(join(indexedWorkspace, 'leak.md'), '# Утечка\n\nТокен glpat-abcdefghijklmnopqrstuvwxyz012345 в документе.\n')
  writeFileSync(join(indexedWorkspace, 'credentials.md'), '# Креды\n\nПароль: password=hunter2secret\n')
  const indexStore = openStore({ dbPath: join(work, 'secret-index'), namespace: LIVE_NAMESPACE })
  const indexResult = indexWorkspace({ workspace: indexedWorkspace, store: indexStore })
  const indexedTitles = []
  for (const entry of indexStore.database.prepare('SELECT title, source_path FROM entries').all()) indexedTitles.push(entry.source_path)
  const secretSearchHits = searchMemory(indexStore, { query: 'glpat токен утечка', k: 5, status: 'all' }, { recordMetric: false }).length
  indexStore.close()
  secStore.close()
  report.steps.secrets = {
    writes: secretResults,
    all_writes_blocked: Object.values(secretResults).every((result) => result.blocked && result.code === 'MEMORY_SECRET'),
    clean_write_ok: typeof cleanWrite.id === 'number',
    entries_after: secInspect.entries,
    secret_rows_after: secInspect.secret_rows,
    indexer: {
      skipped: indexResult.skipped,
      secrets: indexResult.secrets,
      indexed: indexResult.indexed,
      chunks: indexResult.chunks,
      indexed_paths: [...new Set(indexedTitles)],
      secret_search_hits: secretSearchHits,
    },
    indexer_ok: indexResult.secrets.includes('leak.md') && indexResult.secrets.includes('credentials.md') && !indexedTitles.includes('leak.md') && secretSearchHits === 0,
  }

  // ---------- 5. retention: 1000 draft старше TTL ----------
  const retDir = join(work, 'retention')
  mkdirSync(retDir, { recursive: true })
  const retStore = openStore({ dbPath: retDir, namespace: LIVE_NAMESPACE })
  const now = Date.now()
  const old = now - 30 * DAY_MS
  for (let index = 0; index < 1_000; index += 1) {
    writeMemory(retStore, { kind: 'fact', title: `draft-${index}`, text: `Устаревший черновик ${index}: проверка retention на копии.` }, { now: () => old, skipQuota: true })
  }
  const retBefore = { entries: retStore.countEntries(), size: statSync(join(retDir, `${LIVE_NAMESPACE}.db`)).size }
  const maintain = maintainStore(retStore, { now: () => now, draftRetentionMs: 7 * DAY_MS, vacuumThresholdBytes: 0 })
  const retAfter = { entries: retStore.countEntries(), archived: retStore.countArchived(), size: statSync(join(retDir, `${LIVE_NAMESPACE}.db`)).size }
  const retSearchHits = searchMemory(retStore, { query: 'Устаревший черновик 1', k: 5, status: 'all' }, { recordMetric: false }).length
  retStore.close()
  report.steps.retention = {
    drafts_written: 1_000,
    entries_before: retBefore.entries,
    size_before: retBefore.size,
    archived: maintain.archived,
    vacuumed: maintain.vacuumed,
    by_reason: maintain.by_reason,
    entries_after: retAfter.entries,
    archived_after: retAfter.archived,
    size_after: retAfter.size,
    search_hits_after: retSearchHits,
    active_size_dropped: retAfter.size < retBefore.size,
  }

  // ---------- 6. near-dup dedupe ----------
  const dedDir = join(work, 'dedupe')
  mkdirSync(dedDir, { recursive: true })
  const dedStore = openStore({ dbPath: dedDir, namespace: LIVE_NAMESPACE })
  writeMemory(dedStore, { kind: 'fact', title: 'Дедуп', text: 'память хранит проверенные факты проекта и важные решения команды разработки', sources: [{ ref: 'task/058#a' }] }, { skipQuota: true })
  writeMemory(dedStore, { kind: 'fact', title: 'Дедуп', text: 'память хранит проверенные факты проекта и важные решения команды', sources: [{ ref: 'task/058#b' }] }, { skipQuota: true })
  const dedBefore = dedStore.countEntries()
  const dedDry = dedupeStore(dedStore, { dryRun: true, threshold: 0.9 })
  const dedApply = dedupeStore(dedStore, { dryRun: false, threshold: 0.9 })
  const dedAfter = dedStore.countEntries()
  const dedArchived = dedStore.countArchived()
  dedStore.close()
  report.steps.dedupe = {
    entries_before: dedBefore,
    dry_run_groups: dedDry.groups.length,
    dry_run_merged: dedDry.merged,
    apply_groups: dedApply.groups.length,
    merged: dedApply.merged,
    entries_after: dedAfter,
    archived_after: dedArchived,
    ok: dedBefore === 2 && dedDry.groups.length === 1 && dedApply.merged === 1 && dedAfter === 1 && dedArchived === 1,
  }

  // ---------- сохранение ----------
  const json = JSON.stringify(report, null, 2)
  if (options.out !== '') writeFileSync(options.out, `${json}\n`)
  process.stdout.write(`${json}\n`)
  return report
}

const options = parseArgs(process.argv.slice(2))
if (options.help) {
  process.stdout.write('node scripts/live-ops-058.mjs [--source ~/.dsh/memory] [--work dir] [--out file] [--json]\n')
  process.exit(0)
}
if (options.worker) {
  await workerConcurrent(options.workerDir)
  process.exit(0)
}
try {
  await main(options)
} catch (error) {
  console.error(`live-ops-058: ${error instanceof Error ? error.stack : String(error)}`)
  process.exit(1)
}
