#!/usr/bin/env node
/**
 * P0 092: headless-проверка стабильности embeddings (БЕЗ Electron/GUI!).
 *
 * Запускать только системным node (не бинарником DeepSeek Harness): скрипт
 * поднимает isolated ONNX worker через child_process.fork и гоняет серию
 * поисков/бэкфилла на временной копии БД (или синтетике). Сервер/профиль не
 * трогает, в ~/.dsh ничего не пишет.
 *
 *   node scripts/onnx-stability-check.mjs --source-db ~/.dsh/memory/dsh-memory.db \
 *     --runtime-home ~/dsh-onnx-runtime --cache ~/.dsh/memory/models --queries 40
 *
 * Что проверяется: worker получает ELECTRON_RUN_AS_NODE=1 (см. local-onnx),
 * бэкфилл батчами 8 не падает, серия semantic-запросов отвечает, хост жив,
 * при ошибке канала `searchMemoryAsync` откатывается на FTS5.
 */
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const { openStore } = await import(pathToFileURL(join(ROOT, 'lib', 'store.js')).href)
const { searchMemoryAsync } = await import(pathToFileURL(join(ROOT, 'lib', 'search.js')).href)
const { backfillEmbeddings, createAsyncChannel } = await import(pathToFileURL(join(ROOT, 'packages', 'dsh-memory-embeddings', 'lib', 'index.js')).href)
const { createLocalOnnxProvider } = await import(pathToFileURL(join(ROOT, 'packages', 'dsh-memory-embeddings', 'lib', 'providers', 'local-onnx.js')).href)

const args = {}
for (let index = 2; index < process.argv.length; index += 1) {
  if (process.argv[index].startsWith('--')) args[process.argv[index].slice(2)] = process.argv[index + 1]
}
const model = args.model ?? 'Xenova/multilingual-e5-small'
const runtimeHome = resolve(args['runtime-home'] ?? process.env.DSH_MEMORY_ONNX_HOME ?? join(homedir(), 'dsh-onnx-runtime'))
const cacheDir = resolve(args.cache ?? join(homedir(), '.dsh', 'memory', 'models'))
const namespace = args.namespace ?? 'dsh-memory'
const batchSize = Number(args['batch-size'] ?? 8)
const queryCount = Number(args.queries ?? 40)
const entries = Number(args.entries ?? 80)
const sourceDb = args['source-db'] === undefined ? '' : resolve(args['source-db'])
const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-092-'))
const checks = []
const check = (name, ok, detail) => { checks.push(ok); console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail === undefined ? '' : ` — ${detail}`}`) }

let store = null
let provider = null
let peakHostRss = 0
const sampler = setInterval(() => { peakHostRss = Math.max(peakHostRss, process.memoryUsage().rss) }, 100)

try {
  const dbPath = join(dir, `${namespace}.db`)
  if (sourceDb !== '') {
    if (!existsSync(sourceDb)) throw new Error(`source DB не найдена: ${sourceDb}`)
    copyFileSync(sourceDb, dbPath)
  }
  store = openStore({ dbPath: dir, namespace })
  if (sourceDb === '') {
    const now = Date.now()
    for (let index = 0; index < entries; index += 1) {
      const long = index % 5 === 0
      store.insertEntry({
        kind: index % 3 === 0 ? 'fact' : 'answer',
        title: `Синтетическая запись ${index}: вопрос про гастрит, память и проект ${'x'.repeat(index % 7)}`,
        text: long
          ? `Подробный ответ ${index}. `.repeat(80)
          : `Короткий ответ ${index}: тошнота, диарея, память, embeddings, onnx.`,
        status: index % 4 === 0 ? 'verified' : 'draft',
        confidence: 0.5,
        createdAt: now - index * 1000,
        updatedAt: now - index * 1000,
      })
    }
  }
  const total = store.countEntries?.() ?? null
  const missingBefore = store.listEntriesWithoutEmbedding(model).length
  console.log(`092: БД ${sourceDb === '' ? 'синтетика' : sourceDb}, namespace=${namespace}, entries=${total}, без embeddings=${missingBefore}, batch=${batchSize}`)

  provider = createLocalOnnxProvider({ model, home: runtimeHome, cache_dir: cacheDir, allow_download: false })
  const channel = createAsyncChannel({
    provider,
    model,
    batch_size: batchSize,
    log: (level, message) => { if (level === 'warn') console.log('warn:', message) },
  })
  // 1) Первый поиск: досчёт всех недостающих векторов батчами + embedding запроса.
  const started = Date.now()
  const first = await searchMemoryAsync(store, { query: 'какие симптомы гастрита?' }, { channels: [channel] })
  const firstMs = Date.now() - started
  const missingAfter = store.listEntriesWithoutEmbedding(model).length
  check('бэкфилл embeddings завершён без потерь', missingAfter === 0, `было ${missingBefore}, осталось ${missingAfter}, ${firstMs} мс`)
  check('первый semantic-поиск вернул результаты', first.length > 0, `rows=${first.length}`)

  // 2) Серия запросов: semantic-L1-канал + FTS, хост не падает.
  const queries = [
    'какие симптомы гастрита?',
    'а не гастрит ли если есть тошнота и понос?',
    'Кто написал Звёздную ночь?',
    'Сколько будет 47 × 19?',
    'Чему равна сумма 47 и 19?',
    'что такое фотосинтез?',
    'как настроить shared-память в проекте?',
    'правила trust-режима L3 и консолидации памяти',
  ]
  let failures = 0
  let empty = 0
  let totalLatency = 0
  const latencies = []
  for (let index = 0; index < queryCount; index += 1) {
    const query = queries[index % queries.length]
    const tick = Date.now()
    try {
      const rows = await searchMemoryAsync(store, { query }, { channels: [channel] })
      if (rows.length === 0) empty += 1
    } catch (error) {
      failures += 1
      console.log('fail:', error instanceof Error ? error.message : String(error))
    }
    const ms = Date.now() - tick
    totalLatency += ms
    latencies.push(ms)
  }
  latencies.sort((left, right) => left - right)
  const p50 = latencies[Math.floor(latencies.length * 0.5)] ?? 0
  const p95 = latencies[Math.floor(latencies.length * 0.95)] ?? 0
  check('серия запросов без ошибок/крешей', failures === 0, `queries=${queryCount}, failures=${failures}, empty=${empty}`)
  check('host жив после серии и RSS ограничен', peakHostRss < 1024 * 1024 * 1024, `host peak RSS=${Math.round(peakHostRss / 1048576)} МБ, p50=${p50} мс, p95=${p95} мс, avg=${Math.round(totalLatency / queryCount)} мс`)

  // 3) Fallback: канал с падающим провайдером не роняет поиск — FTS5 отвечает.
  const brokenProvider = { model, embed: async () => { throw new Error('смоделированный отказ embeddings') }, close() {} }
  const brokenChannel = createAsyncChannel({ provider: brokenProvider, model, batch_size: batchSize })
  let fallbackRows = 0
  let fallbackError = null
  try {
    fallbackRows = (await searchMemoryAsync(store, { query: 'память проекта' }, { channels: [brokenChannel] })).length
  } catch (error) {
    fallbackError = error
  }
  check('отказ embeddings-канала → FTS5 fallback без исключения', fallbackError === null, `rows=${fallbackRows}${fallbackError === null ? '' : ` err=${fallbackError.message}`}`)

  const ok = checks.every(Boolean)
  console.log(`host peak RSS=${Math.round(peakHostRss / 1048576)} МБ, worker model=${model}`)
  console.log(ok ? '\nPASS' : '\nFAIL')
  process.exitCode = ok ? 0 : 1
} finally {
  clearInterval(sampler)
  try { provider?.close?.() } catch {}
  try { store?.close?.() } catch {}
  rmSync(dir, { recursive: true, force: true })
}
