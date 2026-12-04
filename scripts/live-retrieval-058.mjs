#!/usr/bin/env node
/**
 * Retrieval-замер для приёмки 058: сколько токенов экономит L1-блок на копии
 * живой БД по вопросам `bench/questions/real.json`.
 *
 * Это **не** end-to-end A/B: здесь «до» — полный текст исходного файла, «после» —
 * блок `[memory]` (top-k сниппетов, бюджет 600) и, при промахе, ещё и полный
 * текст (иначе агенту всё равно придётся читать файл). Живая БД открывается
 * только на чтение, ничего не пишется.
 *
 * Запуск:
 *   node scripts/live-retrieval-058.mjs \
 *     --db /tmp/058-snapshot --namespace dsh-memory \
 *     --workspace /Users/victor/projects/dsh-memory \
 *     --questions bench/questions/real.json --limit 10 --json --out file.json
 *
 * @module scripts/live-retrieval-058
 */

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { estimateTokens } from '../lib/indexer.js'
import { buildMemoryBlock } from '../lib/inject.js'
import { openStore } from '../lib/store.js'

/** Источники, которые попали в блок `[memory]` (формат `(path, status)`). */
const SOURCE_PROBE = /\(([^(),]+), (?:verified|draft|stale)\)/gu
const HOME = homedir()

/** Путь без домашнего каталога: артефакт в репозиторий не должен светить /Users/… */
function cleanPath(path) {
  if (path === '') return ''
  if (path === HOME) return '~'
  return path.startsWith(`${HOME}/`) ? `~/${path.slice(HOME.length + 1)}` : path
}

/** Разобрать аргументы. */
function parseArgs(argv) {
  const options = {
    db: join(homedir(), '.dsh', 'memory'),
    namespace: 'dsh-memory',
    workspace: process.cwd(),
    questions: 'bench/questions/real.json',
    limit: 10,
    snippetChars: 300,
    tokenBudget: 600,
    json: false,
    out: '',
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--db') options.db = resolve(argv[++index] ?? '')
    else if (arg === '--namespace') options.namespace = argv[++index] ?? ''
    else if (arg === '--workspace') options.workspace = resolve(argv[++index] ?? '')
    else if (arg === '--questions') options.questions = resolve(argv[++index] ?? '')
    else if (arg === '--limit') options.limit = Number(argv[++index] ?? '')
    else if (arg === '--snippet-chars') options.snippetChars = Number(argv[++index] ?? '')
    else if (arg === '--token-budget') options.tokenBudget = Number(argv[++index] ?? '')
    else if (arg === '--out') options.out = resolve(argv[++index] ?? '')
    else if (arg === '--json') options.json = true
    else throw new Error(`неизвестный аргумент "${arg}"`)
  }
  if (!Number.isInteger(options.limit) || options.limit <= 0) throw new Error('--limit должен быть положительным целым')
  return options
}

/** Каталог БД: принимаем и каталог, и путь к `<namespace>.db`. */
function dbDirOf(path) {
  if (!existsSync(path)) throw new Error(`БД не найдена: ${path}`)
  return statSync(path).isDirectory() ? path : dirname(path)
}

/** Основной прогон. */
function main(options) {
  const dbDir = dbDirOf(options.db)
  const dbFile = join(dbDir, `${options.namespace}.db`)
  if (!existsSync(dbFile)) throw new Error(`нет файла БД: ${dbFile}`)
  if (!existsSync(options.questions)) throw new Error(`нет файла вопросов: ${options.questions}`)

  const all = JSON.parse(readFileSync(options.questions, 'utf8'))
  if (!Array.isArray(all)) throw new Error('файл вопросов должен быть JSON-массивом')
  const questions = all.slice(0, options.limit)

  const store = openStore({ dbPath: dbDir, namespace: options.namespace, readOnly: true })
  const rows = []
  let before = 0
  let after = 0
  let hits = 0
  try {
    for (const question of questions) {
      const row = { id: question.id ?? '', query: question.query ?? '', source: question.source ?? '', relevant: false, baseline: 0, blockTokens: 0, cost: 0, saved: 0, latencyMs: null, sources: [] }
      const sourceFile = join(options.workspace, question.source ?? '')
      if (!existsSync(sourceFile)) {
        row.error = `нет источника: ${question.source}`
        rows.push(row)
        continue
      }
      row.baseline = estimateTokens(readFileSync(sourceFile, 'utf8'))
      const block = buildMemoryBlock(store, question.query, {
        snippetChars: options.snippetChars,
        tokenBudget: options.tokenBudget,
        env: {},
        configEnabled: true,
        engine: 'lexical',
      })
      row.blockTokens = block.tokens
      row.latencyMs = block.latencyMs
      row.sources = [...(block.block ?? '').matchAll(SOURCE_PROBE)].map((match) => match[1].trim())
      row.relevant = block.block !== null && row.sources.includes(question.source)
      if (row.relevant) hits += 1
      // Промах: блок не заменяет чтение файла — платим и за инъекцию, и за источник.
      row.cost = row.relevant ? block.tokens : row.baseline + block.tokens
      row.saved = row.baseline - row.cost
      before += row.baseline
      after += row.cost
      rows.push(row)
    }
  } finally {
    store.close()
  }

  const report = {
    generated_at: new Date().toISOString(),
    sanitized: 'home → ~',
    db: cleanPath(dbFile),
    namespace: options.namespace,
    workspace: cleanPath(options.workspace),
    questions: cleanPath(options.questions),
    limit: options.limit,
    snippet_chars: options.snippetChars,
    token_budget: options.tokenBudget,
    method: 'retrieval-only: before = full source file, after = L1 block + source on miss; not an end-to-end A/B',
    count: rows.length,
    hits,
    hit_rate: rows.length === 0 ? 0 : Number((hits / rows.length).toFixed(4)),
    tokens_before: before,
    tokens_after: after,
    saved_tokens: before - after,
    saved_pct: before === 0 ? 0 : Number((((before - after) / before) * 100).toFixed(2)),
    rows,
  }
  const text = JSON.stringify(report, null, 2)
  if (options.out !== '') writeFileSync(options.out, `${text}\n`)
  if (options.json) process.stdout.write(`${text}\n`)
  else {
    process.stdout.write(`retrieval: ${hits}/${rows.length} (${report.hit_rate}); saved ${report.saved_tokens} (${report.saved_pct}%)\n`)
    for (const row of rows) process.stdout.write(`  ${row.id}: ${row.relevant ? 'hit' : 'miss'}, block ${row.blockTokens}, saved ${row.saved}${row.error ? ` (${row.error})` : ''}\n`)
  }
  return report
}

const options = parseArgs(process.argv.slice(2))
if (options.help) {
  process.stdout.write('node scripts/live-retrieval-058.mjs [--db dir|file] [--namespace name] [--workspace dir] [--questions file] [--limit N] [--snippet-chars N] [--token-budget N] [--out file] [--json]\n')
  process.exit(0)
}
try {
  main(options)
} catch (error) {
  console.error(`live-retrieval-058: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
