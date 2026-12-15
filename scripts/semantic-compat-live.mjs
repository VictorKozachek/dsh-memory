#!/usr/bin/env node
/**
 * Живая проверка 090: answer-compat для semantic-L1 на read-only снимке живой БД
 * с реальной e5-small (и реальным embeddings-каналом).
 *
 *   DSH_MEMORY_ONNX_HOME=~/dsh-onnx-runtime node scripts/semantic-compat-live.mjs
 *
 * A (живой снимок, 2114 — verified «назови симптомы гастрита»):
 *   - «какие симптомы гастрита?» → L1 (список симптомов — уместный ответ);
 *   - «а не гастрит ли если есть тошнота и понос?» → не L1 2114, ход в L2
 *     (косинус выше порога 0.8, но нет сущности «диарея»);
 *   - «может ли это быть гастрит?» → не L1 2114 (список без вердикта), L2;
 *   - запись 2114 остаётся verified (trust-хранение 089 не отключается).
 * B (в temporary-копию добавлен verified-ответ с диареей и вердиктом):
 *   - тот же диагностический вопрос → L1 уже этот ответ (вердикт), не список.
 *
 * Сервер не трогаем; L2 — шпион ('ANSWER: spy').
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_HOME = resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
const namespace = 'dsh-memory'
const E5_MODEL = 'Xenova/multilingual-e5-small'
const onnxHome = process.env.DSH_MEMORY_ONNX_HOME ?? join(homedir(), 'dsh-onnx-runtime')
const cacheDir = process.env.DSH_MEMORY_MODELS ?? join(DSH_HOME, 'memory', 'models')
const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
const { PRE_STEP_EVENT, registerMemoryInjection } = await import(pathToFileURL(join(ROOT, 'lib', 'hook.js')).href)
const { openStore } = await import(pathToFileURL(join(ROOT, 'lib', 'store.js')).href)
const { backfillEmbeddings, createAsyncChannel, createLocalOnnxProvider } = await import(pathToFileURL(join(ROOT, 'packages', 'dsh-memory-embeddings', 'lib', 'index.js')).href)

const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-090-'))
const checks = []
const check = (name, ok, detail) => {
  checks.push(ok)
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}
let provider = null

/** Зарегистрировать хук на store-каталог и вернуть ask(). */
function makeAsk(channel, storeDir) {
  const listeners = []
  let l2Calls = 0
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
      namespace,
      inject: { enabled: true, top_k: 3, token_budget: 600 },
      search: { snippet_chars: 300 },
      index: { autoindex: false },
      cascade: { enabled: true, semantic_answers: true, semantic_threshold: 0.8 },
      shared: { enabled: false },
    },
    env: {},
    channels: [channel],
    cascadeProviders: { l2: () => { l2Calls += 1; return { answer: 'ANSWER: spy', tokensSavedEstimate: 1 } } },
  })
  const pre = listeners.find((item) => item.event === PRE_STEP_EVENT)
  const stream = listeners.find((item) => item.event === 'llm/stream')
  const userMessage = (text, index) => ({ id: `cx-${index}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  return async (question, turn) => {
    l2Calls = 0
    await pre.handler({
      agent: { session: { header: { cwd: '/probe' }, events: [] } },
      messages: [userMessage(question, turn)],
      turn,
      step: 1,
      signal: { aborted: false },
    }, async () => ({ kind: 'enter', messages: [] }))
    let text = ''
    for await (const chunk of stream.handler({ messages: [userMessage(question, turn)] }, () => { throw new Error('L3 host не должен вызываться в пробе') })) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    return { l2Calls, text: text.trim() }
  }
}

try {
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

  // ---- A. Живой снимок ----
  const storeA = openStore({ dbPath: dir, namespace })
  const entry2114 = storeA.getEntry(2114)
  if (entry2114 === null) throw new Error('entry 2114 не найдена в снимке живой БД')
  const backfillA = await backfillEmbeddings({ store: storeA, provider, model: E5_MODEL, batch_size: 16 })
  storeA.close()
  console.log(`A: снимок ${namespace}, e5-векторов ${backfillA.embedded}; 2114: ${JSON.stringify(entry2114.title)} (${entry2114.status})`)
  const askA = makeAsk(createAsyncChannel({ provider, model: E5_MODEL, weight: 0.1, log: () => {} }), dir)
  const list = await askA('какие симптомы гастрита?', 1)
  check('A: «какие симптомы гастрита?» → L1 2114 (уместный список)', list.l2Calls === 0 && list.text === String(entry2114.text).trim(), `l2=${list.l2Calls} text=${JSON.stringify(list.text.slice(0, 40))}`)
  const diagnostic = await askA('а не гастрит ли если есть тошнота и понос?', 2)
  check('A: диагностический вопрос (тошнота+понос) → не L1 2114, ход в L2', diagnostic.l2Calls === 1 && diagnostic.text === 'spy', `l2=${diagnostic.l2Calls} text=${JSON.stringify(diagnostic.text)}`)
  const maybe = await askA('может ли это быть гастрит?', 3)
  check('A: «может ли это быть гастрит?» → не L1 2114, ход в L2', maybe.l2Calls === 1 && maybe.text === 'spy', `l2=${maybe.l2Calls} text=${JSON.stringify(maybe.text)}`)
  // ДОП. P0: «Звёздная ночь» — тот же вопрос-шаблон, другой объект; не L1 Mona Lisa.
  const starry = await askA('Кто написал «Звёздную ночь»?', 4)
  check('A: «Кто написал Звёздную ночь?» → не L1 2122 (Мона Лиза), ход в L2', starry.l2Calls === 1 && starry.text === 'spy', `l2=${starry.l2Calls} text=${JSON.stringify(starry.text)}`)
  const mona = await askA('Кто написал Мону Лизу?', 5)
  check('A: «Кто написал Мону Лизу?» → L1 2122 (exact-title)', mona.l2Calls === 0 && mona.text === 'Леонардо да Винчи', `l2=${mona.l2Calls} text=${JSON.stringify(mona.text)}`)
  const monaParaphrase = await askA('Кто автор «Моны Лизы»?', 6)
  check('A: парафраз «Кто автор «Моны Лизы»?» → L1 2122 (key-entity мон/лиз)', monaParaphrase.l2Calls === 0 && monaParaphrase.text === 'Леонардо да Винчи', `l2=${monaParaphrase.l2Calls} text=${JSON.stringify(monaParaphrase.text)}`)
  const storeA2 = openStore({ dbPath: dir, namespace })
  const compatA = storeA2.listMetrics({ event: 'answer-compat' })
  const rejected = compatA.filter((row) => row.payload.decision === 'rejected')
  const diagReject = rejected.find((row) => row.payload.entry_id === 2114 && row.payload.reason === 'missing-entity')
  check('A: compat-отказ зафиксирован (missing-entity: diarrhea), косинус ≥ 0.8', diagReject !== undefined && diagReject.payload.missing.includes('diarrhea') && Number(diagReject.payload.score) >= 0.8, diagReject === undefined ? 'нет метрики' : `score=${diagReject.payload.score} kind=${diagReject.payload.kind} risk=${diagReject.payload.risk} missing=${JSON.stringify(diagReject.payload.missing)}`)
  const starryReject = rejected.find((row) => row.payload.entry_id === 2122 && row.payload.kind === 'factual' && row.payload.reason === 'key-entity-missing')
  check('A: factual key-entity-отказ для «Звёздной ночи» (score ≥ 0.8)', starryReject !== undefined && starryReject.payload.missing.includes('звёздну') && starryReject.payload.missing.includes('ноч') && Number(starryReject.payload.score) >= 0.8, starryReject === undefined ? 'нет метрики' : `score=${starryReject.payload.score} kind=${starryReject.payload.kind} reason=${starryReject.payload.reason} missing=${JSON.stringify(starryReject.payload.missing)}`)
  check('A: 2114 осталась verified (trust-хранение не отключается)', storeA2.getEntry(2114)?.status === 'verified', `status=${storeA2.getEntry(2114)?.status}`)
  storeA2.close()

  // ---- B. Снимок + verified-ответ с диареей и вердиктом ----
  const bDir = join(dir, 'with-verdict')
  mkdirSync(bDir, { recursive: true })
  copyFileSync(join(dir, `${namespace}.db`), join(bDir, `${namespace}.db`))
  const seed = openStore({ dbPath: bDir, namespace })
  const verdictText = 'Возможно, это гастрит, но тошнота и понос бывают и при других заболеваниях; нужен врач.'
  seed.insertEntry({
    kind: 'answer',
    class: 'cards',
    title: 'Может ли быть гастрит при тошноте и поносе?',
    text: verdictText,
    status: 'verified',
    confidence: 1,
    sourcePath: 'docs/medical.md',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  const photoAnswer = 'Процесс преобразования света в химическую энергию.'
  seed.insertEntry({
    kind: 'answer',
    class: 'cards',
    title: 'Что такое фотосинтез?',
    text: photoAnswer,
    status: 'verified',
    confidence: 1,
    sourcePath: 'docs/bio.md',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  const backfillB = await backfillEmbeddings({ store: seed, provider, model: E5_MODEL, batch_size: 16 })
  seed.close()
  console.log(`B: добавлен verified-ответ с вердиктом; e5-векторов досчитано ${backfillB.embedded}`)
  const askB = makeAsk(createAsyncChannel({ provider, model: E5_MODEL, weight: 0.1, log: () => {} }), bDir)
  const verdict = await askB('а не гастрит ли если есть тошнота и понос?', 1)
  check('B: диагностический вопрос получает L1-ответ с вердиктом (не список 2114)', verdict.l2Calls === 0 && verdict.text === verdictText, `l2=${verdict.l2Calls} text=${JSON.stringify(verdict.text.slice(0, 60))}`)
  // ДОП. P0: definition-контроль — фотосинтез отвечается, гравитация не получает чужой L1.
  const photo = await askB('Объясни, что такое фотосинтез?', 2)
  check('B: definition «Объясни, что такое фотосинтез?» → L1 (semantic)', photo.l2Calls === 0 && photo.text === photoAnswer, `l2=${photo.l2Calls} text=${JSON.stringify(photo.text.slice(0, 60))}`)
  const gravity = await askB('Что такое гравитация?', 3)
  check('B: definition «Что такое гравитация?» → не L1 фотосинтез, ход в L2', gravity.l2Calls === 1 && gravity.text === 'spy', `l2=${gravity.l2Calls} text=${JSON.stringify(gravity.text)}`)
  const storeB = openStore({ dbPath: bDir, namespace })
  const gravityReject = storeB.listMetrics({ event: 'answer-compat' }).filter((row) => row.payload.decision === 'rejected').find((row) => row.payload.kind === 'definition' && row.payload.reason === 'key-entity-missing')
  check('B: definition key-entity-отказ для «гравитации» (score ≥ 0.8)', gravityReject !== undefined && gravityReject.payload.missing.some((entity) => entity.startsWith('гравит')) && Number(gravityReject.payload.score) >= 0.8, gravityReject === undefined ? 'нет метрики' : `score=${gravityReject.payload.score} reason=${gravityReject.payload.reason} missing=${JSON.stringify(gravityReject.payload.missing)}`)
  storeB.close()

  const ok = checks.every(Boolean)
  console.log(ok ? '\nPASS' : '\nFAIL')
  process.exitCode = ok ? 0 : 1
} finally {
  provider?.close?.()
  rmSync(dir, { recursive: true, force: true })
}
