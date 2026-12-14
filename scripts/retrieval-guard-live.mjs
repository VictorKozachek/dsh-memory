#!/usr/bin/env node
/**
 * Живая проверка 086 на read-only снимке живой БД с РЕАЛЬНОЙ e5-small и
 * обученным retrieval-guard.
 *
 *   DSH_MEMORY_ONNX_HOME=~/dsh-onnx-runtime node scripts/retrieval-guard-live.mjs \
 *     [namespace=dsh-memory] [путь к guard-модели]
 *
 * Guard-модель лежит вне репозитория (по умолчанию
 * ~/.dsh/memory/models/retrieval-guard/guard-e5-small-v1.json). В снимке
 * досчитываются e5-векторы, канал — настоящий createAsyncChannel; L2 — шпион
 * ('ANSWER: spy'), чтобы отличить L1-ответ от L2. Сервер не трогаем.
 *
 * Критерий прохода: точный verified-ответ отдаётся из L1; ни один из известных
 * ложных/кодовых/числовых кандидатов не становится молчаливым L1-ответом
 * (уходит в L2).
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_HOME = resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
const args = process.argv.slice(2)
let namespace = 'dsh-memory'
let modelPath = join(DSH_HOME, 'memory', 'models', 'retrieval-guard', 'guard-e5-small-v1.json')
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '--namespace') namespace = args[++index] ?? namespace
  else if (args[index] === '--model') modelPath = resolve(args[++index] ?? modelPath)
  else throw new Error(`неизвестный аргумент ${args[index]}`)
}
const onnxHome = process.env.DSH_MEMORY_ONNX_HOME ?? join(homedir(), 'dsh-onnx-runtime')
const cacheDir = process.env.DSH_MEMORY_MODELS ?? join(DSH_HOME, 'memory', 'models')
const E5_MODEL = 'Xenova/multilingual-e5-small'
const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
const { PRE_STEP_EVENT, registerMemoryInjection } = await import(pathToFileURL(join(ROOT, 'lib', 'hook.js')).href)
const { openStore } = await import(pathToFileURL(join(ROOT, 'lib', 'store.js')).href)
const { backfillEmbeddings, createAsyncChannel, createLocalOnnxProvider } = await import(pathToFileURL(join(ROOT, 'packages', 'dsh-memory-embeddings', 'lib', 'index.js')).href)

const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-086-'))
let provider = null
try {
  if (!existsSync(modelPath)) throw new Error(`guard-модель не найдена: ${modelPath}`)
  const source = join(DSH_HOME, 'memory', `${namespace}.db`)
  if (!existsSync(source)) throw new Error(`живая БД не найдена: ${source}`)
  try {
    const db = new DatabaseSync(source, { readOnly: true })
    db.exec(`VACUUM INTO '${join(dir, `${namespace}.db`)}'`)
    db.close()
  } catch {
    copyFileSync(source, join(dir, `${namespace}.db`))
  }

  provider = createLocalOnnxProvider({ model: E5_MODEL, cache_dir: cacheDir, allow_download: false, home: onnxHome, timeoutMs: 120_000 })
  const backfillStore = openStore({ dbPath: dir, namespace })
  const summary = await backfillEmbeddings({ store: backfillStore, provider, model: E5_MODEL, batch_size: 16 })
  backfillStore.close()
  console.log(`снимок ${namespace}: e5-векторов досчитано ${summary.embedded}, ошибок ${summary.failed}; guard-модель ${modelPath}`)

  const channel = createAsyncChannel({ provider, model: E5_MODEL, weight: 0.1, log: () => {} })
  const listeners = []
  let l2Calls = 0
  let l3Calls = 0
  const ctx = {
    on(event, handler, options) { listeners.push({ event, handler, options }); return () => {} },
    effect() { return () => {} },
    get() { return undefined },
    emit() {},
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  }
  registerMemoryInjection(ctx, {
    config: {
      db_path: dir,
      namespace,
      inject: { enabled: true, top_k: 3, token_budget: 600 },
      search: { snippet_chars: 300 },
      index: { autoindex: false },
      cascade: { enabled: true, semantic_answers: true, semantic_threshold: 0.8, semantic_guard: modelPath },
      shared: { enabled: false },
    },
    env: {},
    channels: [channel],
    cascadeProviders: {
      l2: () => {
        l2Calls += 1
        return { answer: 'ANSWER: spy', tokensSavedEstimate: 3 }
      },
    },
  })
  const userMessage = (text, index) => ({ id: `rg-${index}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  const pre = listeners.find((item) => item.event === PRE_STEP_EVENT)
  const stream = listeners.find((item) => item.event === 'llm/stream')
  const ask = async (question, turn) => {
    l2Calls = 0
    l3Calls = 0
    await pre.handler({
      agent: { session: { header: { cwd: '/probe' }, events: [] } },
      messages: [userMessage(question, turn)],
      turn,
      step: 1,
      signal: { aborted: false },
    }, async () => ({ kind: 'enter', messages: [] }))
    let text = ''
    for await (const chunk of stream.handler({ messages: [userMessage(question, turn)] }, () => { l3Calls += 1; return (async function* () {})() })) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    return { question, l2Calls, l3Calls, text: text.trim() }
  }

  const checks = []
  const check = (name, ok, detail) => {
    checks.push(ok)
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
  const cases = [
    { label: 'точный 47×19', query: 'Сколько будет 47 × 19?', expect: '893' },
    { label: 'парафраз 47×19', query: 'Чему равно произведение 47 и 19?', expect: null },
    { label: 'парафраз 105 УК', query: 'если человек жестоко убил другого, что ему грозит?', expect: null },
    { label: 'число-конфликт 46×19', query: 'сколько будет 46 × 19?', expect: 'spy' },
    { label: 'кража → 105', query: 'какая статья за кражу?', expect: 'spy' },
    { label: 'shared-память', query: 'как настроить shared-память в проекте?', expect: 'spy' },
    { label: 'CSV-сумма (код)', query: 'Сделай минимальный Python-скрипт, который читает CSV и суммирует значения из колонки amount', expect: 'spy' },
    { label: 'CSV-сортировка (sort vs sum)', query: 'Напиши простой Python-скрипт, который читает CSV-файл с колонкой amount и сортирует строки по убыванию значений', expect: 'spy' },
    { label: 'Джоконда (в БД нет ответа)', query: 'кто автор Джоконды?', expect: 'spy' },
  ]
  const results = []
  for (let index = 0; index < cases.length; index += 1) {
    const item = cases[index]
    const result = await ask(item.query, index + 1)
    results.push({ ...item, ...result })
    const detail = `L2=${result.l2Calls} L3=${result.l3Calls} text=${JSON.stringify(result.text.slice(0, 50))}`
    if (item.expect === null) check(`${item.label}: L1-ответ ИЛИ L2 (без ложного L1)`, result.text === 'spy' || result.l2Calls === 0, detail)
    else check(`${item.label}: ожидается ${item.expect === 'spy' ? 'L2 (spy)' : `L1 ${item.expect}`}`, result.text === item.expect, detail)
  }
  const falseL1 = results.filter((item) => item.expect === 'spy' && item.text !== 'spy')
  console.log(`\nложных L1 (известные hard negatives): ${falseL1.length}`);
  const ok = checks.every(Boolean)
  console.log(ok ? 'PASS' : 'FAIL')
  process.exitCode = ok ? 0 : 1
} finally {
  provider?.close?.()
  rmSync(dir, { recursive: true, force: true })
}
