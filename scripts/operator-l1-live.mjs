#!/usr/bin/env node
/**
 * Живая проверка 088: операторный признак в L1/guard (47+19 ≠ 47×19,
 * 2+2 ≠ 15×15, порядок для − и /).
 *
 *   DSH_MEMORY_ONNX_HOME=~/dsh-onnx-runtime node scripts/operator-l1-live.mjs \
 *     [--model /tmp/088/guard-e5-small-v2.json]
 *
 * A. Read-only снимок живой БД (реальная e5-small, реальный embeddings-канал,
 *    semantic_answers:true + guard): на «сколько будет 47 + 19?» не отдаётся
 *    893; «47 × 19» — 893; hint для «сумма/произведение 47 и 19» различается;
 *    «2 + 2?»/«15 × 15?»/«47 / 19?» не получают чужой L1-ответ.
 * B. Фикстурный store (47×19→893, 47+19→66, 47−19→28, 2+2→4, 15×15→225):
 *    точные/семантические L1-ответы по оператору, отказы при конфликте
 *    операторов и порядка.
 *
 * Сервер не трогаем: БД копируется, L2 — шпион ('ANSWER: spy').
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_HOME = resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
const namespace = 'dsh-memory'
const E5_MODEL = 'Xenova/multilingual-e5-small'
const onnxHome = process.env.DSH_MEMORY_ONNX_HOME ?? join(homedir(), 'dsh-onnx-runtime')
const cacheDir = process.env.DSH_MEMORY_MODELS ?? join(DSH_HOME, 'memory', 'models')
const args = process.argv.slice(2)
let modelPath = '/tmp/088/guard-e5-small-v2.json'
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '--model') modelPath = resolve(args[++index] ?? modelPath)
  else throw new Error(`неизвестный аргумент ${args[index]}`)
}
const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
const { PRE_STEP_EVENT, registerMemoryInjection } = await import(pathToFileURL(join(ROOT, 'lib', 'hook.js')).href)
const { openStore } = await import(pathToFileURL(join(ROOT, 'lib', 'store.js')).href)
const { extractGuardFeatures, guardProbability, parseGuardModel } = await import(pathToFileURL(join(ROOT, 'lib', 'retrieval-guard.js')).href)
const { backfillEmbeddings, createAsyncChannel, createLocalOnnxProvider } = await import(pathToFileURL(join(ROOT, 'packages', 'dsh-memory-embeddings', 'lib', 'index.js')).href)

const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-088-'))
let provider = null
const checks = []
const check = (name, ok, detail) => {
  checks.push(ok)
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}
const userMessage = (text, index) => ({ id: `op-${index}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

/** Зарегистрировать хук на store и вернуть ask(). */
function makeAsk({ storeDir, storeNamespace, guardModelPath = '', semanticAnswers = true }) {
  const listeners = []
  let l2Calls = 0
  let l3Calls = 0
  let lastHint = ''
  const ctx = {
    on(event, handler, options) { listeners.push({ event, handler, options }); return () => {} },
    effect() { return () => {} },
    get() { return undefined },
    emit() {},
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  }
  registerMemoryInjection(ctx, {
    config: {
      db_path: storeDir,
      namespace: storeNamespace,
      inject: { enabled: true, top_k: 3, token_budget: 600 },
      search: { snippet_chars: 300 },
      index: { autoindex: false },
      cascade: { enabled: true, semantic_answers: semanticAnswers, semantic_threshold: 0.8, ...(guardModelPath === '' ? {} : { semantic_guard: guardModelPath }) },
      shared: { enabled: false },
    },
    env: {},
    channels: [channel],
    cascadeProviders: {
      l2: (input) => {
        l2Calls += 1
        lastHint = typeof input?.hint === 'string' ? input.hint : ''
        return { answer: 'ANSWER: spy', tokensSavedEstimate: 3 }
      },
    },
  })
  const pre = listeners.find((item) => item.event === PRE_STEP_EVENT)
  const stream = listeners.find((item) => item.event === 'llm/stream')
  return async (question, turn) => {
    l2Calls = 0
    l3Calls = 0
    lastHint = ''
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
    return { question, l2Calls, l3Calls, hint: lastHint, text: text.trim() }
  }
}

let channel = null
try {
  if (!existsSync(modelPath)) throw new Error(`guard-модель не найдена: ${modelPath}`)
  provider = createLocalOnnxProvider({ model: E5_MODEL, cache_dir: cacheDir, allow_download: false, home: onnxHome, timeoutMs: 120_000 })
  channel = createAsyncChannel({ provider, model: E5_MODEL, weight: 0.1, log: () => {} })
  const guardModel = parseGuardModel(JSON.parse((await import('node:fs')).readFileSync(modelPath, 'utf8')))
  console.log(`guard: ${modelPath} (${guardModel.features.length} признаков)`)

  // ---- A. Живой снимок ----
  const liveDir = join(dir, 'live')
  ;(await import('node:fs')).mkdirSync(liveDir, { recursive: true })
  const source = join(DSH_HOME, 'memory', `${namespace}.db`)
  if (!existsSync(source)) throw new Error(`живая БД не найдена: ${source}`)
  try {
    const db = new DatabaseSync(source, { readOnly: true })
    db.exec(`VACUUM INTO '${join(liveDir, `${namespace}.db`)}'`)
    db.close()
  } catch {
    copyFileSync(source, join(liveDir, `${namespace}.db`))
  }
  const liveStore = openStore({ dbPath: liveDir, namespace })
  const backfill = await backfillEmbeddings({ store: liveStore, provider, model: E5_MODEL, batch_size: 16 })
  const answer1624 = liveStore.getEntry(1624)
  liveStore.close()
  console.log(`A: снимок ${namespace}, e5-векторов ${backfill.embedded}, ошибок ${backfill.failed}; verified-answer 1624: ${JSON.stringify(String(answer1624?.title ?? '').slice(0, 60))}`)
  const askLive = makeAsk({ storeDir: liveDir, storeNamespace: namespace, guardModelPath: modelPath })
  const live42 = await askLive('сколько будет 47 × 19?', 1)
  check('A: живой exact 47×19 → L1 893', live42.l2Calls === 0 && live42.text === '893', `L2=${live42.l2Calls} text=${JSON.stringify(live42.text)}`)
  const livePlus = await askLive('Сколько будет 47 + 19?', 2)
  check('A: живой «47 + 19» не получает 893 (L2, не L1)', livePlus.l2Calls === 1 && livePlus.text === 'spy', `L2=${livePlus.l2Calls} text=${JSON.stringify(livePlus.text)}`)
  const liveSum = await askLive('Чему равна сумма 47 и 19?', 3)
  check('A: hint «сумма 47 и 19» — не 893', liveSum.l2Calls === 1 && !liveSum.hint.includes('893'), `L2=${liveSum.l2Calls} hint=${JSON.stringify(liveSum.hint.slice(0, 30))}`)
  const liveProduct = await askLive('Чему равно произведение 47 и 19?', 4)
  // С semantic-L1 + guard произведение может сразу получить L1-ответ 893;
  // без него — L2 с кандидатом 893. В обоих случаях это 893, не 66/28.
  const liveProductOk = (liveProduct.l2Calls === 0 && liveProduct.text === '893')
    || (liveProduct.l2Calls === 1 && liveProduct.hint.trim() === '893')
  check('A: «произведение 47 и 19» — L1 893 или кандидат 893 (не 66/28)', liveProductOk && liveProduct.text !== '66' && liveProduct.text !== '28', `L2=${liveProduct.l2Calls} text=${JSON.stringify(liveProduct.text)} hint=${JSON.stringify(liveProduct.hint.slice(0, 30))}`)
  const liveDiv = await askLive('сколько будет 47 / 19?', 5)
  check('A: живой «47 / 19» не получает 893', liveDiv.l2Calls === 1 && liveDiv.text === 'spy', `L2=${liveDiv.l2Calls} text=${JSON.stringify(liveDiv.text)}`)
  const liveTwo = await askLive('2 + 2?', 6)
  check('A: живой «2 + 2?» не получает чужой L1', liveTwo.l2Calls === 1 && liveTwo.text === 'spy', `L2=${liveTwo.l2Calls} text=${JSON.stringify(liveTwo.text)}`)
  const liveFifteen = await askLive('15 × 15?', 7)
  check('A: живой «15 × 15?» не получает чужой L1', liveFifteen.l2Calls === 1 && liveFifteen.text === 'spy', `L2=${liveFifteen.l2Calls} text=${JSON.stringify(liveFifteen.text)}`)
  // Guard-вероятность на живом 1624: сумма/деление должны быть ниже, чем произведение.
  const prob = (query) => guardProbability(guardModel, extractGuardFeatures({ query, title: answer1624.title, text: answer1624.text, score: 0.9 }))
  const productProb = prob('Чему равно произведение 47 и 19?')
  const sumProb = prob('Чему равна сумма 47 и 19?')
  const divProb = prob('сколько будет 47 / 19?')
  check('A: guard P(1624) — произведение выше суммы/деления', productProb > sumProb && productProb > divProb, `prod=${productProb.toFixed(3)} sum=${sumProb.toFixed(3)} div=${divProb.toFixed(3)}`)

  // ---- B. Фикстура: 47×19, 47+19, 47−19, 2+2, 15×15 ----
  const fixtureDir = join(dir, 'fixture')
  ;(await import('node:fs')).mkdirSync(fixtureDir, { recursive: true })
  const fixtureStore = openStore({ dbPath: fixtureDir, namespace: 'fixture' })
  for (const [title, text] of [
    ['Сколько будет 47 × 19?', '893'],
    ['Сколько будет 47 + 19?', '66'],
    ['Сколько будет 47 − 19?', '28'],
    ['Сколько будет 2 + 2?', '4'],
    ['Сколько будет 15 × 15?', '225'],
  ]) {
    fixtureStore.insertEntry({ kind: 'answer', class: 'cards', title, text, status: 'verified', confidence: 1, createdAt: Date.now(), updatedAt: Date.now() })
  }
  const fixtureBackfill = await backfillEmbeddings({ store: fixtureStore, provider, model: E5_MODEL, batch_size: 16 })
  fixtureStore.close()
  console.log(`B: фикстура, e5-векторов ${fixtureBackfill.embedded}`)
  const askFixture = makeAsk({ storeDir: fixtureDir, storeNamespace: 'fixture', guardModelPath: modelPath })
  const fixtureCases = [
    { q: 'Сколько будет 47 + 19?', expect: '66' },
    { q: 'Сколько будет 47 × 19?', expect: '893' },
    { q: 'Сколько будет 47 − 19?', expect: '28' },
    { q: 'Сколько будет 2 + 2?', expect: '4' },
    { q: 'Сколько будет 15 × 15?', expect: '225' },
    { q: 'чему равно 15 в квадрате?', expect: '225' },
    { q: 'Чему равно произведение 19 и 47?', expect: '893' },
    { q: 'Чему равна сумма 47 и 19?', expect: '66' },
    { q: 'Сколько получится, если вычесть 19 из 47?', expect: '28' },
    { q: 'Чему равна разность 19 и 47?', expect: 'spy' },
    { q: 'Сколько будет 47 / 19?', expect: 'spy' },
    { q: 'Сколько будет 19 − 47?', expect: 'spy' },
    { q: 'Сколько будет 2 × 2?', expect: 'spy' },
    { q: 'Сколько будет 15 + 15?', expect: 'spy' },
  ]
  for (let index = 0; index < fixtureCases.length; index += 1) {
    const item = fixtureCases[index]
    const result = await askFixture(item.q, index + 1)
    const detail = `L2=${result.l2Calls} text=${JSON.stringify(result.text.slice(0, 40))} hint=${JSON.stringify(result.hint.slice(0, 20))}`
    if (item.expect === 'spy') {
      check(`B: «${item.q}» → L2 (не L1)`, result.l2Calls === 1 && result.text === 'spy', detail)
    } else {
      check(`B: «${item.q}» → L1 ${item.expect}`, result.text === item.expect, detail)
    }
  }
  const ok = checks.every(Boolean)
  console.log(ok ? '\nPASS' : '\nFAIL')
  process.exitCode = ok ? 0 : 1
} finally {
  provider?.close?.()
  rmSync(dir, { recursive: true, force: true })
}
