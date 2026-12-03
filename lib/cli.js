/**
 * CLI `dsh-memory` (задачи 003, 015): `index` и `bench`.
 *
 *   dsh-memory index --workspace <путь> [--db-path <каталог>] [--namespace <имя>] [--shared] [--json]
 *   dsh-memory bench [--workspace <путь>] [--questions <файл>] [--db-path <каталог>] [--namespace <имя>] [--report <файл>] [--compare] [--with-fixture] [--json]
  dsh-memory doctor [--db-path <каталог>] [--namespace <имя>] [--maintain] [--json]
  dsh-memory dedupe [--dry-run|--apply] [--db-path <каталог>] [--namespace <имя>] [--threshold 0.9] [--limit N] [--json]
  dsh-memory share --from <namespace> [--db-path <каталог>] [--to shared] [--dry-run|--apply] [--json]
  dsh-memory metrics [--db-path <каталог>] [--namespace <имя>] [--json] [--out <файл>]
 *
 * `bench` гоняет 20 вопросов бенчмарка MVP по фикстурам пакета (`bench/`),
 * печатает hit-rate/экономию токенов и пишет markdown-отчёт (`--report`).
 *
 * Путь к БД берётся из `--db-path` или `DSH_MEMORY_DB`, по умолчанию
 * `~/.dsh/memory`; namespace — из `--namespace` или имя каталога воркспейса.
 * Печать — человекочитаемая или JSON (`--json`) для тестов и агентов.
 *
 * @module dsh-memory/cli
 */

import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

import {
  BENCH_QUESTIONS_FILE,
  BENCH_WORKSPACE,
  createBenchStore,
  compareBenchmark,
  loadBenchQuestions,
  renderBenchmarkReport,
  runBenchmark,
  writeBenchmarkReport,
} from './benchmark.js'
import { DEFAULT_EXCLUDE, DEFAULT_INCLUDE, DEFAULT_MAX_BYTES, DEFAULT_MAX_CHUNK_TOKENS, DEFAULT_MAX_FILES, indexWorkspace } from './indexer.js'
import { dedupeStore } from './dedupe.js'
import { loadPolicy } from './policy.js'
import { containsSecret } from './indexer.js'
import { maintainStore, sizeOf } from './maintenance.js'
import { memoryStats } from './metrics.js'
import { databaseFile, openStore } from './store.js'
import { writeMemory } from './write.js'

const USAGE = `dsh-memory — долгосрочная память проекта для DSH

Использование:
  dsh-memory index --workspace <путь> [--db-path <каталог>] [--namespace <имя>] [--shared] [--json]
  dsh-memory bench [--workspace <путь>] [--questions <файл>] [--db-path <каталог>] [--namespace <имя>] [--report <файл>] [--compare] [--with-fixture] [--json]
  dsh-memory doctor [--db-path <каталог>] [--namespace <имя>] [--maintain] [--json]
  dsh-memory dedupe [--dry-run|--apply] [--db-path <каталог>] [--namespace <имя>] [--threshold 0.9] [--limit N] [--json]
  dsh-memory share --from <namespace> [--db-path <каталог>] [--to shared] [--dry-run|--apply] [--json]
  dsh-memory metrics [--db-path <каталог>] [--namespace <имя>] [--json] [--out <файл>]

Команда index обходит markdown-файлы воркспейса (${DEFAULT_INCLUDE.join(', ')}
минус ${DEFAULT_EXCLUDE.join(', ')}), режет их по заголовкам ## на чанки
не длиннее ${DEFAULT_MAX_CHUNK_TOKENS} токенов (оценка) и пишет в SQLite-память.
Секреты (*.env, *secret*, *credential*, ключи) не индексируются.

Команда bench прогоняет 20 вопросов бенчмарка MVP по фикстурам пакета
(bench/questions/questions.json) и печатает hit-rate и экономию токенов; с
--report пишет markdown-отчёт (например, docs/benchmark-mvp.md). Воркспейс по
умолчанию — встроенные фикстуры; --db-path задаёт постоянную БД вместо
временной. --questions задаёт файл вопросов (например, bench/questions/real.json
для реального корпуса), --compare прогоняет сценарий на лексическом движке
(Snowball + триграммы + синонимы) и на чистом unicode61, --with-fixture
добавляет к сравнению фикстурный прогон 015. Временная БД используется всегда,
если не задан --db-path; DSH_MEMORY_DB на bench не влияет.

Окружение:
  DSH_MEMORY_DB   каталог файлов БД (по умолчанию ~/.dsh/memory)
`

/** Ошибка разбора аргументов: печатается без стека и даёт код 2. */
class UsageError extends Error {}

/**
 * Точка входа CLI. Синхронная: хранилище и индексатор синхронные.
 *
 * @param {string[]} [argv] — аргументы без `node` и имени скрипта.
 * @param {{ env?: Record<string, string | undefined>, stdout?: { write(chunk: string): unknown }, stderr?: { write(chunk: string): unknown } }} [io] — потоки и окружение для тестов.
 * @returns {number} код возврата: 0 — успех, 1 — ошибка индексации, 2 — аргументы.
 */
export function main(argv = [], { env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  const [command, ...args] = argv

  if (command === undefined) {
    stderr.write(`${USAGE}\n`)
    return 2
  }
  if (command === '--help' || command === '-h' || command === 'help') {
    stdout.write(`${USAGE}\n`)
    return 0
  }
  if (command === 'bench') return runBenchCommand(args, { env, stdout, stderr })
  if (command === 'doctor') return runDoctorCommand(args, { env, stdout, stderr })
  if (command === 'dedupe') return runDedupeCommand(args, { env, stdout, stderr })
  if (command === 'share') return runShareCommand(args, { env, stdout, stderr })
  if (command === 'metrics') return runMetricsCommand(args, { env, stdout, stderr })
  if (command !== 'index') {
    stderr.write(`dsh-memory: неизвестная команда "${command}"\n\n${USAGE}\n`)
    return 2
  }

  let options
  try {
    options = parseIndexArgs(args, env)
  } catch (error) {
    if (error instanceof UsageError) {
      stderr.write(`dsh-memory: ${error.message}\n\n${USAGE}\n`)
      return 2
    }
    throw error
  }
  if (options.help) {
    stdout.write(`${USAGE}\n`)
    return 0
  }

  const workspace = resolve(options.workspace)
  const namespace = options.namespace ?? namespaceFor(workspace)
  let store
  try {
    store = openStore({ dbPath: options.dbPath, namespace, shared: options.shared === true })
    const loaded = loadPolicy(workspace, { warn: (message) => stderr.write(`dsh-memory: warn: ${message}\n`) })
    const summary = indexWorkspace({
      workspace,
      store,
      policy: loaded.configured ? loaded.policy : null,
      maxChunkTokens: options.maxChunkTokens,
      maxFiles: options.maxFiles,
      maxBytes: options.maxBytes,
      log: (level, message) => stderr.write(`dsh-memory: ${level}: ${message}\n`),
    })
    stdout.write(`${options.json ? JSON.stringify(summary, null, 2) : renderSummary(summary)}\n`)
    return 0
  } catch (error) {
    stderr.write(`dsh-memory: индексация не удалась: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  } finally {
    store?.close()
  }
}

/** Развернуть `~` в CLI-путях. */
function expandCliPath(value) {
  return String(value).replace(/^~(?=$|\/)/u, homedir())
}

/**
 * `dsh-memory doctor`: размеры БД и число записей по namespace.
 *
 * @param {string[]} argv — аргументы после doctor.
 * @param {{ env: object, stdout: object, stderr: object }} io — потоки.
 * @returns {number} код.
 */
function runDoctorCommand(argv, { env, stdout, stderr }) {
  let dbPath = env.DSH_MEMORY_DB?.trim() || '~/.dsh/memory'
  let namespace = ''
  let maintain = false
  let json = false
  let cardsDays = 21
  let draftDays = 7
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--help' || argument === '-h') {
      stdout.write(`${USAGE}\n`)
      return 0
    } else if (argument === '--json') json = true
    else if (argument === '--maintain') maintain = true
    else if (argument === '--cards-days') cardsDays = Number(takeValue(argv, ++index, '--cards-days'))
    else if (argument === '--draft-days') draftDays = Number(takeValue(argv, ++index, '--draft-days'))
    else if (argument === '--db-path') dbPath = takeValue(argv, ++index, '--db-path')
    else if (argument.startsWith('--db-path=')) dbPath = requireValue(argument.slice('--db-path='.length), '--db-path')
    else if (argument === '--namespace') namespace = takeValue(argv, ++index, '--namespace')
    else if (argument.startsWith('--namespace=')) namespace = requireValue(argument.slice('--namespace='.length), '--namespace')
    else {
      stderr.write(`dsh-memory: неизвестный аргумент "${argument}"\n\n${USAGE}\n`)
      return 2
    }
  }
  const directory = resolve(expandCliPath(dbPath))
  let names
  try {
    names = namespace !== ''
      ? [`${namespace}.db`]
      : readdirSync(directory).filter((name) => name.endsWith('.db')).sort()
  } catch (error) {
    stderr.write(`dsh-memory: каталог БД не прочитан: ${directory} (${error instanceof Error ? error.message : String(error)})\n`)
    return 1
  }
  if (namespace !== '' && !existsSync(join(directory, names[0]))) {
    stderr.write(`dsh-memory: БД namespace "${namespace}" не найдена в ${directory}; doctor не создаёт файл\n`)
    return 1
  }
  const rows = []
  for (const name of names) {
    const path = join(directory, name)
    const dbNamespace = namespace !== '' ? namespace : name.slice(0, -3)
    let store
    try {
      store = openStore({ dbPath: directory, namespace: dbNamespace, readOnly: !maintain })
      const entries = store.countEntries()
      const bytes = statSync(path).size
      let maintenance = null
      if (maintain) maintenance = maintainStore(store, {
        cardsTtlMs: (Number.isFinite(cardsDays) ? cardsDays : 21) * 24 * 60 * 60 * 1_000,
        draftRetentionMs: (Number.isFinite(draftDays) ? draftDays : 7) * 24 * 60 * 60 * 1_000,
      })
      rows.push({ namespace: dbNamespace, entries, bytes, maintenance })
    } catch (error) {
      rows.push({ namespace: dbNamespace, error: error instanceof Error ? error.message : String(error) })
    } finally {
      store?.close()
    }
  }
  if (json) {
    stdout.write(`${JSON.stringify({ directory, databases: rows }, null, 2)}\n`)
  } else {
    const lines = rows.map((row) => row.error !== undefined
      ? `- ${row.namespace}: ERROR ${row.error}`
      : `- ${row.namespace}: ${row.entries} записей, ${row.bytes} байт${row.maintenance === null ? '' : `, archived=${row.maintenance.archived}, merged=0, bytes ${row.maintenance.before}->${row.maintenance.after}, vacuumed=${row.maintenance.vacuumed}`}`)
    stdout.write(`dsh-memory doctor: ${directory}\n${lines.join('\n')}\n`)
  }
  return 0
}

/**
 * `dsh-memory share`: скопировать verified fact/decision в shared.
 *
 * @param {string[]} argv — аргументы после share.
 * @param {{ env: object, stdout: object, stderr: object }} io — потоки.
 * @returns {number} код.
 */
function runShareCommand(argv, { env, stdout, stderr }) {
  let dbPath = env.DSH_MEMORY_DB?.trim() || '~/.dsh/memory'
  let from = ''
  let namespace = ''
  let to = 'shared'
  let apply = false
  let json = false
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--help' || argument === '-h') { stdout.write(`${USAGE}\n`); return 0 }
    else if (argument === '--apply') apply = true
    else if (argument === '--dry-run') apply = false
    else if (argument === '--json') json = true
    else if (argument === '--from') from = takeValue(argv, ++index, '--from')
    else if (argument.startsWith('--from=')) from = requireValue(argument.slice('--from='.length), '--from')
    else if (argument === '--namespace') namespace = takeValue(argv, ++index, '--namespace')
    else if (argument.startsWith('--namespace=')) namespace = requireValue(argument.slice('--namespace='.length), '--namespace')
    else if (argument === '--to') to = takeValue(argv, ++index, '--to')
    else if (argument.startsWith('--to=')) to = requireValue(argument.slice('--to='.length), '--to')
    else if (argument === '--db-path') dbPath = takeValue(argv, ++index, '--db-path')
    else if (argument.startsWith('--db-path=')) dbPath = requireValue(argument.slice('--db-path='.length), '--db-path')
    else { stderr.write(`dsh-memory: неизвестный аргумент "${argument}"\n\n${USAGE}\n`); return 2 }
  }
  if (from === '') { stderr.write('dsh-memory: share требует --from <db-path|namespace>\n'); return 2 }

  // --from: существующий файл — сам файл; каталог — с --namespace; иначе namespace.
  let sourceNamespace = namespace
  const rawFrom = resolve(expandCliPath(from))
  if (existsSync(rawFrom)) {
    try {
      const stat = statSync(rawFrom)
      if (stat.isDirectory()) {
        dbPath = rawFrom
      } else if (stat.isFile()) {
        dbPath = resolve(rawFrom, '..')
        sourceNamespace = basename(rawFrom).replace(/\.db$/u, '')
      }
    } catch {
      sourceNamespace = namespace || from
    }
  } else {
    sourceNamespace = namespace || from
  }
  if (sourceNamespace === '') { stderr.write('dsh-memory: share: укажите --namespace для каталога БД\n'); return 2 }
  const directory = resolve(expandCliPath(dbPath))
  const sourceFile = databaseFile(directory, sourceNamespace)
  if (!existsSync(sourceFile)) { stderr.write(`dsh-memory: БД ${sourceFile} не найдена\n`); return 1 }
  let source
  let shared
  try {
    source = openStore({ dbPath: directory, namespace: sourceNamespace, readOnly: true })
    // Сканируем все записи, чтобы отчёт показывал причины пропуска docs/cards/answers.
    const rows = source.database.prepare(`
      SELECT * FROM entries WHERE namespace = ? AND superseded_by IS NULL ORDER BY id
    `).all(sourceNamespace)
    const reasons = {}
    const skip = (reason) => { reasons[reason] = (reasons[reason] ?? 0) + 1 }
    const sharedFile = databaseFile(directory, to)
    if (apply) shared = openStore({ dbPath: directory, namespace: to })
    else if (existsSync(sharedFile)) shared = openStore({ dbPath: directory, namespace: to, readOnly: true })
    let copied = 0
    let merged = 0
    let skipped = 0
    let wouldCopy = 0
    let wouldMerge = 0
    let wouldSkip = 0
    let candidates = 0
    for (const row of rows) {
      if (row.status !== 'verified') { skipped += 1; wouldSkip += 1; skip(`status:${row.status}`); continue }
      if (row.kind !== 'fact' && row.kind !== 'decision') { skipped += 1; wouldSkip += 1; skip(`kind:${row.kind}`); continue }
      candidates += 1
      if (containsSecret(`${row.title}\n${row.text}`)) { skipped += 1; wouldSkip += 1; skip('secret'); continue }
      if (containsPii(`${row.title}\n${row.text}`)) { skipped += 1; wouldSkip += 1; skip('pii'); continue }
      const sources = source.listEntrySources(row.id)
      if (sources.length === 0 && !row.source_path && !row.source_ref) { skipped += 1; wouldSkip += 1; skip('no-source'); continue }
      const existing = shared?.findEntryByHash(row.hash) ?? null
      if (existing !== null) {
        if (apply) {
          shared.addEntrySources(existing.id, sources)
          if (existing.status !== 'verified') shared.updateEntry(existing.id, { status: 'verified' })
          merged += 1
        } else wouldMerge += 1
        continue
      }
      if (!apply) { wouldCopy += 1; continue }
      const written = writeMemory(shared, {
        kind: row.kind,
        title: row.title,
        text: row.text,
        sources: sources.length > 0 ? sources : [{ path: row.source_path ?? undefined, ref: row.source_ref ?? undefined }],
        confidence: row.confidence,
        author: row.author ?? 'share',
        class: row.kind === 'decision' ? 'decisions' : 'facts',
      })
      shared.updateEntry(written.id, { status: 'verified' })
      copied += 1
    }
    const result = {
      from: sourceNamespace,
      to,
      dry_run: !apply,
      scanned: rows.length,
      candidates,
      copied,
      merged,
      skipped,
      would_copy: wouldCopy,
      would_merge: wouldMerge,
      would_skip: wouldSkip,
      reasons,
      bytes: { source_before: sizeOf(sourceFile), shared_after: shared === null ? 0 : sizeOf(sharedFile) },
    }
    if (json) stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    else stdout.write(`dsh-memory share ${sourceNamespace}->${to}: scanned=${result.scanned}, candidates=${candidates}, copied=${copied}, merged=${merged}, skipped=${skipped}, dry_run=${!apply}\n`)
    return 0
  } catch (error) {
    stderr.write(`dsh-memory: share не выполнен: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  } finally {
    source?.close()
    shared?.close()
  }
}

/** PII-эвристика для share: email, телефон, длинный номер карты. */
function containsPii(text) {
  const value = String(text ?? '')
  return /[\w.+-]+@[\w-]+\.[\w.-]+/u.test(value)
    || /\b\+?\d[\d ()-]{8,}\d\b/u.test(value)
    || /\b\d{4}[- ]?\d{4}[- ]?\d{4}[- ]?\d{4}\b/u.test(value)
}

/**
 * `dsh-memory dedupe`: near-duplicate merge, по умолчанию dry-run.
 *
 * @param {string[]} argv — аргументы после dedupe.
 * @param {{ env: object, stdout: object, stderr: object }} io — потоки.
 * @returns {number} код.
 */
function runDedupeCommand(argv, { env, stdout, stderr }) {
  let dbPath = env.DSH_MEMORY_DB?.trim() || '~/.dsh/memory'
  let namespace = ''
  let apply = false
  let threshold = 0.9
  let limit = 100_000
  let json = false
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--help' || argument === '-h') { stdout.write(`${USAGE}\n`); return 0 }
    else if (argument === '--dry-run') apply = false
    else if (argument === '--apply') apply = true
    else if (argument === '--json') json = true
    else if (argument === '--db-path') dbPath = takeValue(argv, ++index, '--db-path')
    else if (argument.startsWith('--db-path=')) dbPath = requireValue(argument.slice('--db-path='.length), '--db-path')
    else if (argument === '--namespace') namespace = takeValue(argv, ++index, '--namespace')
    else if (argument.startsWith('--namespace=')) namespace = requireValue(argument.slice('--namespace='.length), '--namespace')
    else if (argument === '--threshold') threshold = Number(takeValue(argv, ++index, '--threshold'))
    else if (argument.startsWith('--threshold=')) threshold = Number(requireValue(argument.slice('--threshold='.length), '--threshold'))
    else if (argument === '--limit') limit = Number(takeValue(argv, ++index, '--limit'))
    else { stderr.write(`dsh-memory: неизвестный аргумент "${argument}"\n\n${USAGE}\n`); return 2 }
  }
  if (namespace === '') { stderr.write('dsh-memory: dedupe требует --namespace\n'); return 2 }
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) { stderr.write('dsh-memory: --threshold должен быть 0..1\n'); return 2 }
  if (!Number.isSafeInteger(limit) || limit < 1) { stderr.write('dsh-memory: --limit должен быть ≥ 1\n'); return 2 }
  const directory = resolve(expandCliPath(dbPath))
  const file = databaseFile(directory, namespace)
  if (!existsSync(file)) { stderr.write(`dsh-memory: БД ${file} не найдена\n`); return 1 }
  let store
  try {
    store = openStore({ dbPath: directory, namespace, readOnly: !apply })
    const before = store.countEntries()
    const report = dedupeStore(store, { dryRun: !apply, threshold, limit })
    const after = store.countEntries()
    const result = { namespace, dry_run: !apply, threshold, groups: report.groups.length, merged: report.merged, entries_before: before, entries_after: after, archived: (() => { try { return store.countArchived('near-duplicate') } catch { return 0 } })() }
    if (json) stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    else stdout.write(`dsh-memory dedupe ${namespace}: ${apply ? 'applied' : 'dry-run'}, groups=${result.groups}, merged=${result.merged}, entries ${before}->${after}, archived=${result.archived}\n`)
    return 0
  } catch (error) {
    stderr.write(`dsh-memory: dedupe не выполнен: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  } finally {
    store?.close()
  }
}

/**
 * `dsh-memory metrics`: честный срез по одной БД или по всем namespace.
 *
 * JSON стабилен для внешнего сборщика: `{ schema: 1, totals, namespaces }`.
 * Полные тексты записей/запросов не выводятся — только хэши и счётчики.
 *
 * @param {string[]} argv — аргументы после metrics.
 * @param {{ env: object, stdout: object, stderr: object }} io — потоки.
 * @returns {number} код.
 */
function runMetricsCommand(argv, { env, stdout, stderr }) {
  let dbPath = env.DSH_MEMORY_DB?.trim() || '~/.dsh/memory'
  let namespace = ''
  let out = ''
  let json = false
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--help' || argument === '-h') {
      stdout.write(`${USAGE}\n`)
      return 0
    } else if (argument === '--json') json = true
    else if (argument === '--out') out = takeValue(argv, ++index, '--out')
    else if (argument.startsWith('--out=')) out = requireValue(argument.slice('--out='.length), '--out')
    else if (argument === '--db-path') dbPath = takeValue(argv, ++index, '--db-path')
    else if (argument.startsWith('--db-path=')) dbPath = requireValue(argument.slice('--db-path='.length), '--db-path')
    else if (argument === '--namespace') namespace = takeValue(argv, ++index, '--namespace')
    else if (argument.startsWith('--namespace=')) namespace = requireValue(argument.slice('--namespace='.length), '--namespace')
    else {
      stderr.write(`dsh-memory: неизвестный аргумент "${argument}"\n\n${USAGE}\n`)
      return 2
    }
  }

  const directory = resolve(expandCliPath(dbPath))
  let names
  try {
    names = namespace !== ''
      ? [databaseFile(directory, namespace)]
      : readdirSync(directory).filter((name) => name.endsWith('.db')).sort()
  } catch (error) {
    stderr.write(`dsh-memory: каталог БД не прочитан: ${directory} (${error instanceof Error ? error.message : String(error)})\n`)
    return 1
  }

  // Явно запрошенный namespace без файла — ошибка, а не создание БД: metrics
  // работает read-only и не имеет права создавать каталог/файл.
  if (namespace !== '' && !existsSync(names[0])) {
    stderr.write(`dsh-memory: БД namespace "${namespace}" не найдена в ${directory}; read-only metrics не создаёт файл\n`)
    return 1
  }
  const databases = []
  for (const name of names) {
    const dbNamespace = namespace !== '' ? namespace : name.slice(0, -3)
    let store
    try {
      store = openStore({ dbPath: directory, namespace: dbNamespace, readOnly: true })
      databases.push(memoryStats(store))
    } catch (error) {
      databases.push({ namespace: dbNamespace, error: error instanceof Error ? error.message : String(error) })
    } finally {
      store?.close()
    }
  }

  const totals = aggregateMetrics(databases)
  const payload = {
    schema: 1,
    generated_at: new Date().toISOString(),
    db_path: directory,
    namespaces: databases,
    totals,
  }
  const text = json || out !== '' ? `${JSON.stringify(payload, null, 2)}\n` : renderMetrics(databases, totals, directory)
  if (out !== '') {
    try {
      writeFileSync(resolve(expandCliPath(out)), text, 'utf8')
    } catch (error) {
      stderr.write(`dsh-memory: не удалось записать ${out}: ${error instanceof Error ? error.message : String(error)}\n`)
      return 1
    }
    stdout.write(`dsh-memory metrics: записано в ${out}\n`)
  } else {
    stdout.write(text)
  }
  return 0
}

/**
 * Суммы по namespace. Процентили поиска не складываются: в totals только
 * средневзвешенное `avg_search_ms` и общий hit-rate. `top_misses` агрегируется
 * по `query_hash` (count суммируется, last_ts — максимум), топ-5.
 *
 * @param {Array<Record<string, any>>} databases — результаты `memoryStats` и/или ошибки.
 * @returns {Record<string, any>} агрегат.
 */
function aggregateMetrics(databases) {
  const good = databases.filter((row) => row?.error === undefined)
  const byStatus = { draft: 0, verified: 0, stale: 0 }
  const byAuthor = {}
  const sum = (key) => good.reduce((total, row) => total + (Number(row[key]) || 0), 0)
  for (const row of good) {
    for (const key of ['draft', 'verified', 'stale']) byStatus[key] += Number(row.by_status?.[key]) || 0
    for (const [author, count] of Object.entries(row.by_author ?? {})) {
      byAuthor[author] = (byAuthor[author] ?? 0) + (Number(count) || 0)
    }
  }
  const byNamespace = {}
  const bySource = {}
  for (const row of good) {
    if (typeof row.namespace === 'string') {
      // by_namespace в memoryStats — active-only (draft+verified), не entries
      // со stale.
      const active = row.by_namespace?.[row.namespace] ?? Math.max(0, (Number(row.by_status?.draft) || 0) + (Number(row.by_status?.verified) || 0))
      byNamespace[row.namespace] = (byNamespace[row.namespace] ?? 0) + active
    }
    for (const [path, count] of Object.entries(row.by_source ?? {})) bySource[path] = (bySource[path] ?? 0) + (Number(count) || 0)
  }
  const searchCount = sum('search_count')
  const searchHits = sum('search_hits')
  const latencyWeighted = good.reduce((total, row) => total + (Number(row.avg_search_ms) || 0) * (Number(row.search_count) || 0), 0)
  const bySourceTokens = {}
  for (const row of good) {
    for (const [source, tokens] of Object.entries(row.by_source_tokens ?? {})) bySourceTokens[source] = (bySourceTokens[source] ?? 0) + (Number(tokens) || 0)
  }
  const savedRoute = sum('saved_route_tokens')
  const savedRetrieval = sum('saved_retrieval_tokens')
  // Промахи агрегируются по query_hash: один и тот же запрос в разных
  // namespace — одна строка, count складывается, last_ts — максимум.
  const misses = new Map()
  for (const row of good) {
    for (const miss of row.top_misses ?? []) {
      const hash = typeof miss?.query_hash === 'string' && miss.query_hash !== '' ? miss.query_hash : 'unknown'
      const current = misses.get(hash) ?? { query_hash: hash, count: 0, last_ts: 0 }
      current.count += Number(miss.count) || 0
      current.last_ts = Math.max(current.last_ts, Number(miss.last_ts) || 0)
      misses.set(hash, current)
    }
  }
  const topMisses = [...misses.values()]
    .sort((left, right) => right.count - left.count || right.last_ts - left.last_ts)
    .slice(0, 5)
  return {
    namespaces: good.length,
    entries: sum('entries'),
    by_status: byStatus,
    by_author: byAuthor,
    by_namespace: byNamespace,
    by_source: bySource,
    db_bytes: sum('db_bytes'),
    search_count: searchCount,
    search_hits: searchHits,
    hit_rate: searchCount === 0 ? 0 : Math.round((searchHits / searchCount) * 1_000) / 1_000,
    avg_search_ms: searchCount === 0 ? null : Math.round((latencyWeighted / searchCount) * 1_000) / 1_000,
    injected_tokens: sum('injected_tokens'),
    by_source_tokens: bySourceTokens,
    saved_route_tokens: savedRoute,
    saved_retrieval_tokens: savedRetrieval,
    saved_basis: savedRetrieval > 0 ? 'ab' : savedRoute > 0 ? 'route' : 'none',
    net_tokens: sum('net_tokens'),
    tokens_saved_estimate: savedRoute,
    top_misses: topMisses,
  }
}

/**
 * Человекочитаемый вывод `metrics`.
 *
 * @param {Array<Record<string, any>>} databases — namespace-строки.
 * @param {Record<string, any>} totals — агрегат.
 * @param {string} directory — каталог БД.
 * @returns {string} текст.
 */
function renderMetrics(databases, totals, directory) {
  const lines = [`dsh-memory metrics: ${directory}`]
  for (const row of databases) {
    if (row.error !== undefined) {
      lines.push(`- ${row.namespace}: ERROR ${row.error}`)
      continue
    }
    lines.push(`- ${row.namespace}: ${row.entries} entries, injected=${row.injected_tokens}, saved=${row.saved_route_tokens}+${row.saved_retrieval_tokens} (${row.saved_basis}), net=${row.net_tokens}, hit_rate=${row.hit_rate}, avg=${row.avg_search_ms ?? 'n/a'}ms`)
  }
  lines.push(`total: ${totals.entries} entries, injected=${totals.injected_tokens}, saved=${totals.saved_route_tokens}+${totals.saved_retrieval_tokens} (${totals.saved_basis}), net=${totals.net_tokens}, hit_rate=${totals.hit_rate}`)
  return `${lines.join('\n')}\n`
}

/**
 * Разобрать аргументы команды `index`.
 *
 * @param {string[]} argv — аргументы после `index`.
 * @param {Record<string, string | undefined>} env — окружение.
 * @returns {{ workspace: string, dbPath: string, namespace?: string, maxChunkTokens: number, json: boolean, help: boolean }} разобранные опции.
 */
function parseIndexArgs(argv, env) {
  const options = {
    workspace: process.cwd(),
    dbPath: env.DSH_MEMORY_DB?.trim() || '~/.dsh/memory',
    namespace: undefined,
    maxChunkTokens: DEFAULT_MAX_CHUNK_TOKENS,
    maxFiles: DEFAULT_MAX_FILES,
    maxBytes: DEFAULT_MAX_BYTES,
    json: false,
    help: false,
    shared: false,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--shared') {
      options.shared = true
    } else if (argument === '--json') {
      options.json = true
    } else if (argument === '--help' || argument === '-h') {
      options.help = true
    } else if (argument === '--workspace') {
      options.workspace = takeValue(argv, ++index, '--workspace')
    } else if (argument.startsWith('--workspace=')) {
      options.workspace = requireValue(argument.slice('--workspace='.length), '--workspace')
    } else if (argument === '--db-path') {
      options.dbPath = takeValue(argv, ++index, '--db-path')
    } else if (argument.startsWith('--db-path=')) {
      options.dbPath = requireValue(argument.slice('--db-path='.length), '--db-path')
    } else if (argument === '--namespace') {
      options.namespace = takeValue(argv, ++index, '--namespace')
    } else if (argument.startsWith('--namespace=')) {
      options.namespace = requireValue(argument.slice('--namespace='.length), '--namespace')
    } else if (argument === '--max-chunk-tokens') {
      options.maxChunkTokens = parsePositiveInt(takeValue(argv, ++index, '--max-chunk-tokens'))
    } else if (argument.startsWith('--max-chunk-tokens=')) {
      options.maxChunkTokens = parsePositiveInt(requireValue(argument.slice('--max-chunk-tokens='.length), '--max-chunk-tokens'))
    } else if (argument === '--max-files') {
      options.maxFiles = parsePositiveInt(takeValue(argv, ++index, '--max-files'))
    } else if (argument.startsWith('--max-files=')) {
      options.maxFiles = parsePositiveInt(requireValue(argument.slice('--max-files='.length), '--max-files'))
    } else if (argument === '--max-bytes') {
      options.maxBytes = parsePositiveInt(takeValue(argv, ++index, '--max-bytes'))
    } else if (argument.startsWith('--max-bytes=')) {
      options.maxBytes = parsePositiveInt(requireValue(argument.slice('--max-bytes='.length), '--max-bytes'))
    } else {
      throw new UsageError(`неизвестный аргумент "${argument}"`)
    }
  }

  return options
}

/**
 * Взять значение следующего аргумента.
 *
 * @param {string[]} argv — аргументы.
 * @param {number} index — индекс значения.
 * @param {string} flag — имя флага для ошибки.
 * @returns {string} значение.
 */
function takeValue(argv, index, flag) {
  const value = argv[index]
  if (value === undefined || value.startsWith('--')) {
    throw new UsageError(`флаг ${flag} требует значение`)
  }
  return value
}

/**
 * Проверить, что значение непустое.
 *
 * @param {string} value — значение.
 * @param {string} flag — имя флага для ошибки.
 * @returns {string} значение.
 */
function requireValue(value, flag) {
  if (value.trim() === '') throw new UsageError(`флаг ${flag} требует значение`)
  return value
}

/**
 * Разобрать положительное целое из аргумента.
 *
 * @param {string} value — строка.
 * @returns {number} число.
 */
function parsePositiveInt(value) {
  if (!/^\d+$/.test(value.trim()) || Number(value) < 1) {
    throw new UsageError(`ожидалось целое ≥ 1, получено "${value}"`)
  }
  return Number(value)
}

/**
 * Namespace по умолчанию — имя каталога воркспейса.
 *
 * @param {string} workspace — абсолютный путь воркспейса.
 * @returns {string} namespace.
 */
function namespaceFor(workspace) {
  return basename(workspace) || 'default'
}

/**
 * Человекочитаемый отчёт об индексации.
 *
 * @param {ReturnType<typeof indexWorkspace>} summary — отчёт.
 * @returns {string} текст для stdout.
 */
function renderSummary(summary) {
  const lines = [
    `воркспейс: ${summary.workspace}`,
    `namespace: ${summary.namespace}`,
    `файлов: ${summary.files}; проиндексировано: ${summary.indexed}; без изменений: ${summary.unchanged}`,
    `чанков: ${summary.chunks}${summary.deduped > 0 ? `; дубликатов по hash: ${summary.deduped}` : ''}`,
  ]
  if (summary.skipped > 0) {
    lines.push(`секретов пропущено: ${summary.skipped}: ${summary.secrets.join(', ')}`)
  }
  if (summary.failed.length > 0) {
    lines.push(`ошибок чтения: ${summary.failed.length}: ${summary.failed.map((item) => item.path).join(', ')}`)
  }
  return lines.join('\n')
}


/**
 * Команда `bench`: прогнать бенчмарк MVP и напечатать/записать отчёт.
 *
 * @param {string[]} argv — аргументы после `bench`.
 * @param {{ env: Record<string, string | undefined>, stdout: { write(chunk: string): unknown }, stderr: { write(chunk: string): unknown } }} io — потоки и окружение.
 * @returns {number} код возврата: 0 — цели достигнуты, 1 — нет/ошибка, 2 — аргументы.
 */
function runBenchCommand(argv, { env, stdout, stderr }) {
  let options
  try {
    options = parseBenchArgs(argv, env)
  } catch (error) {
    if (error instanceof UsageError) {
      stderr.write(`dsh-memory: ${error.message}\n\n${USAGE}\n`)
      return 2
    }
    throw error
  }
  if (options.help) {
    stdout.write(`${USAGE}\n`)
    return 0
  }
  if (options.compare && options.dbPath !== undefined) {
    stderr.write('dsh-memory: --db-path несовместим с --compare: сравнение всегда идёт на временных БД\n\n')
    return 2
  }

  const workspace = options.workspace === undefined ? BENCH_WORKSPACE : resolve(options.workspace)
  const reportPath = options.report === undefined ? undefined : resolve(options.report)
  const questionsFile = options.questions === undefined ? BENCH_QUESTIONS_FILE : resolve(options.questions)
  let store
  let bench
  try {
    const questions = loadBenchQuestions(questionsFile)
    let result
    if (options.compare) {
      const comparison = compareBenchmark({ workspace, questions })
      result = comparisonResult(comparison)
      if (options.withFixture) {
        const fixtureBench = createBenchStore()
        try {
          result.fixture = runBenchmark({ store: fixtureBench.store, workspace: BENCH_WORKSPACE, questions: loadBenchQuestions() })
        } finally {
          fixtureBench.dispose()
        }
      }
    } else {
      if (options.dbPath === undefined) {
        bench = createBenchStore({ namespace: options.namespace ?? 'benchmark' })
        store = bench.store
      } else {
        store = openStore({ dbPath: options.dbPath, namespace: options.namespace ?? 'benchmark' })
      }
      result = runBenchmark({ store, workspace, questions })
    }
    if (options.json) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    } else {
      stdout.write(`${renderBenchSummary(result)}\n`)
    }
    if (reportPath !== undefined) {
      writeBenchmarkReport(reportPath, renderBenchmarkReport(result))
      stdout.write(`отчёт: ${reportPath}\n`)
    }
    return result.passed ? 0 : 1
  } catch (error) {
    stderr.write(`dsh-memory: бенчмарк не удался: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  } finally {
    if (bench !== undefined) bench.dispose()
    else store?.close()
  }
}

/**
 * Разобрать аргументы команды `bench`.
 *
 * @param {string[]} argv — аргументы после `bench`.
 * @param {Record<string, string | undefined>} env — окружение.
 * @returns {{ workspace?: string, dbPath?: string, namespace?: string, report?: string, json: boolean, help: boolean }} опции.
 */
function parseBenchArgs(argv, env) {
  const options = {
    workspace: undefined,
    dbPath: undefined,
    namespace: undefined,
    questions: undefined,
    report: undefined,
    json: false,
    compare: false,
    withFixture: false,
    help: false,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--json') {
      options.json = true
    } else if (argument === '--compare') {
      options.compare = true
    } else if (argument === '--with-fixture') {
      options.withFixture = true
    } else if (argument === '--help' || argument === '-h') {
      options.help = true
    } else if (argument === '--workspace') {
      options.workspace = takeValue(argv, ++index, '--workspace')
    } else if (argument.startsWith('--workspace=')) {
      options.workspace = requireValue(argument.slice('--workspace='.length), '--workspace')
    } else if (argument === '--questions') {
      options.questions = takeValue(argv, ++index, '--questions')
    } else if (argument.startsWith('--questions=')) {
      options.questions = requireValue(argument.slice('--questions='.length), '--questions')
    } else if (argument === '--db-path') {
      options.dbPath = takeValue(argv, ++index, '--db-path')
    } else if (argument.startsWith('--db-path=')) {
      options.dbPath = requireValue(argument.slice('--db-path='.length), '--db-path')
    } else if (argument === '--namespace') {
      options.namespace = takeValue(argv, ++index, '--namespace')
    } else if (argument.startsWith('--namespace=')) {
      options.namespace = requireValue(argument.slice('--namespace='.length), '--namespace')
    } else if (argument === '--report') {
      options.report = takeValue(argv, ++index, '--report')
    } else if (argument.startsWith('--report=')) {
      options.report = requireValue(argument.slice('--report='.length), '--report')
    } else {
      throw new UsageError(`неизвестный аргумент "${argument}"`)
    }
  }

  return options
}

/**
 * Человекочитаемый отчёт бенчмарка.
 *
 * @param {ReturnType<typeof runBenchmark>} result — результат.
 * @returns {string} текст для stdout.
 */
function renderBenchSummary(result) {
  const percent = (value) => `${(value * 100).toFixed(1)}%`
  const lines = [
    `воркспейс: ${result.workspace}`,
    `вопросов: ${result.questions}; hit-rate: ${percent(result.hitRate)} (цель ≥ 20%)`,
    `токенов до: ${result.tokensBefore}; после: ${result.tokensAfter}; экономия: ${percent(result.tokenSavings)} (цель ≥ 25%)`,
    `итог: ${result.passed ? 'цели достигнуты' : 'цели НЕ достигнуты'}`,
  ]
  if (result.comparison !== undefined) {
    const raw = result.comparison
    lines.push(
      `сравнение с unicode61: hit-rate ${percent(raw.hitRate)}; экономия ${percent(raw.tokenSavings)}; токенов после ${raw.tokensAfter}`,
    )
  }
  const misses = result.perQuestion.filter((item) => !item.relevant)
  if (misses.length > 0) {
    lines.push(`нералевантных попаданий: ${misses.length}: ${misses.map((item) => item.id).join(', ')}`)
  }
  return lines.join('\n')
}

/**
 * Свернуть результат сравнения движков в форму одного отчёта: поля
 * лексического движка плюс `comparison` (unicode61).
 *
 * @param {{ lexical: Record<string, unknown>, unicode61: Record<string, unknown> }} comparison — результаты.
 * @returns {Record<string, unknown>} отчёт с `comparison`.
 */
function comparisonResult(comparison) {
  return { ...comparison.lexical, comparison: comparison.unicode61 }
}
