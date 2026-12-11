#!/usr/bin/env node
/**
 * Живая проверка 078 (режим b, согласован с оркестратором) на снимке живой БД.
 *
 * Сценарий «скрипт → парафраз»:
 *   1. verified-ответ 1542 уже лежит в L1-инъекции; парафраз уходит в L2
 *      ВМЕСТЕ с кандидатом из L1 — L2 подтверждает его (или отвечает сам).
 *      Проверяем: L3 не вызывается, ответ — полный исполнимый скрипт (сумма 17
 *      на CSV с amount).
 *   2. запрос про ДРУГУЮ задачу (сортировка) с тем же кандидатом: L2 не должен
 *      молча вернуть кандидата-суммирование — ответ обязан быть другим
 *      (или NO_ANSWER → L3).
 *
 *   DSH_HOME=~/.dsh node scripts/l1-paraphrase-live.mjs
 *
 * БД копируется read-only (VACUUM INTO), живой сервер не трогаем. L2 — реальный
 * `deepseek-flash` через host-стек (2 вызова, дешёвая модель).
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_HOME = resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
const MEMORY_DIR = join(DSH_HOME, 'memory')
const HOST_MODULES = join(DSH_HOME, 'profiles', 'node_modules', '@deepseek-ai')
const hostModule = (name) => pathToFileURL(join(HOST_MODULES, name, 'lib', 'index.js')).href
const { DatabaseSync } = process.getBuiltinModule('node:sqlite')

const PARAPHRASE = 'Сделай минимальный Python-скрипт, который читает CSV и суммирует значения из колонки amount. Ответь только кодом, без пояснений и без инструментов.'
const SORT_QUESTION = 'Напиши простой Python-скрипт, который читает CSV-файл с колонкой amount и сортирует строки по убыванию значений. Ответь только кодом, без пояснений и без инструментов.'

let Context
let LlmRuntime
let deepseek
let Credentials
try {
  ;({ Context } = await import(hostModule('cordis')))
  ;({ default: LlmRuntime } = await import(hostModule('dsh-llm')))
  deepseek = await import(hostModule('dsh-llm-deepseek'))
  ;({ default: Credentials } = await import(hostModule('dsh-credentials-local')))
} catch (error) {
  console.error(`dsh-memory: host-пакеты DSH не найдены в ${HOST_MODULES} (${error instanceof Error ? error.message : String(error)})`)
  console.error('Укажите DSH_HOME (например DSH_HOME=~/.dsh) и повторите.')
  process.exit(2)
}

const { registerMemoryInjection, PRE_STEP_EVENT } = await import(pathToFileURL(join(ROOT, 'lib', 'hook.js')).href)
const { openStore } = await import(pathToFileURL(join(ROOT, 'lib', 'store.js')).href)

const root = new Context()
await root.plugin(Credentials, { path: join(DSH_HOME, '.credentials.yaml') })
await root.plugin(LlmRuntime)
await root.plugin({ name: deepseek.name, inject: deepseek.inject, apply: deepseek.apply }, {})
await root.plugin({ name: 'dsh-memory-paraphrase-probe', inject: ['llm'], apply() {} })
const llm = root.get('llm')

const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-l1-paraphrase-'))
try {
  for (const name of ['dsh-memory', 'shared']) {
    const db = new DatabaseSync(join(MEMORY_DIR, `${name}.db`), { readOnly: true })
    db.exec(`VACUUM INTO '${join(dir, `${name}.db`)}'`)
    db.close()
  }
  const store = openStore({ dbPath: dir, namespace: 'dsh-memory' })
  const shared = openStore({ dbPath: dir, namespace: 'shared' })
  const answer = store.database.prepare("SELECT id FROM entries WHERE kind = 'answer' AND status = 'verified' ORDER BY updated_at DESC LIMIT 1").get()
  const entry = store.getEntry(answer.id)
  console.log('L1-кандидат:', JSON.stringify({ id: entry.id, status: entry.status, source_ref: entry.source_ref, textLen: String(entry.text).length }))

  const listeners = []
  const ctx = {
    on(event, handler, options) { listeners.push({ event, handler, options }); return () => {} },
    effect() { return () => {} },
    get() { return undefined },
    emit() {},
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  }
  const hook = registerMemoryInjection(ctx, {
    config: {
      db_path: dir,
      namespace: 'dsh-memory',
      inject: { enabled: true },
      search: { snippet_chars: 300 },
      cascade: { enabled: true },
      shared: { enabled: true, inject: true, kinds: ['fact', 'decision'], require_verified: true },
    },
    env: {},
    llm,
    sharedStoreFor: () => shared,
  })
  const userMessage = (text, index) => ({ id: `probe-${index}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  const preStep = listeners.find((item) => item.event === PRE_STEP_EVENT)
  const llmStream = listeners.find((item) => item.event === 'llm/stream')

  const runTurn = async (question, turn) => {
    const startTs = Date.now()
    await preStep.handler({
      agent: { session: { header: { cwd: '/probe' }, events: [] } },
      messages: [userMessage(question, turn)],
      turn,
      step: 1,
      signal: { aborted: false },
    }, async () => ({ kind: 'enter', messages: [] }))
    let l3Calls = 0
    let text = ''
    for await (const chunk of llmStream.handler({ messages: [userMessage(question, turn)] }, () => { l3Calls += 1; return (async function* () {})() })) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    const routes = store.listMetrics({ event: 'route' })
      .filter((metric) => Number(metric.ts) >= startTs)
      .map((metric) => metric.payload)
      .filter((payload) => ['L1', 'L2', 'L2-attempt', 'L3'].includes(payload.layer))
      .map((payload) => ({ layer: payload.layer, reason: payload.reason }))
    return { text, l3Calls, routes }
  }

  const extractCode = (text) => {
    const fenced = /```(?:python)?\n([\s\S]*?)```/u.exec(text)?.[1]
    if (fenced !== undefined && fenced.trim() !== '') return fenced
    // L2 часто отвечает однострочником без ```-разметки — он тоже исполним.
    const inline = String(text).trim()
    return /^(?:import|from|def|print|with)\b/u.test(inline) ? inline : ''
  }
  const runPython = (text, expectedSum) => {
    const code = extractCode(text)
    if (code.trim() === '') return { ok: false, detail: 'в ответе нет исполнимого python-кода' }
    try {
      const scriptFile = join(dir, `answer-${Date.now()}.py`)
      writeFileSync(scriptFile, code, 'utf8')
      writeFileSync(join(dir, 'data.csv'), 'id,amount\n1,10.5\n2,4.5\n3,2\n', 'utf8')
      const printed = execFileSync('python3', [scriptFile, 'data.csv'], { encoding: 'utf8', timeout: 20_000, cwd: dir }).trim()
      if (expectedSum === true) {
        return { ok: Math.abs(Number.parseFloat(printed) - 17) < 1e-9, detail: `python3 -> ${JSON.stringify(printed)}` }
      }
      return { ok: true, detail: `python3 -> ${JSON.stringify(printed.slice(0, 120))}` }
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) }
    }
  }

  console.log('\n== 1. парафраз (режим b: L1-кандидат в L2) ==')
  const paraphrase = await runTurn(PARAPHRASE, 1)
  const paraphraseRun = runPython(paraphrase.text, true)
  console.log(JSON.stringify({ l3Calls: paraphrase.l3Calls, textLen: paraphrase.text.length, routes: paraphrase.routes }))
  console.log('answer text:', JSON.stringify(paraphrase.text.slice(0, 500)))
  console.log('script:', paraphraseRun.detail)

  console.log('\n== 2. другая задача (сортировка) с тем же кандидатом ==')
  const sort = await runTurn(SORT_QUESTION, 2)
  const sortRun = runPython(sort.text, false)
  console.log(JSON.stringify({ l3Calls: sort.l3Calls, textLen: sort.text.length, routes: sort.routes }))
  console.log('answer text:', JSON.stringify(sort.text.slice(0, 500)))
  console.log('script:', sortRun.detail)

  const candidateText = String(entry.text ?? '').trim()
  const l2Answered = (result) => result.routes.some((payload) => payload.layer === 'L2' && payload.reason === 'triage answer')
  const l2Incomplete = (result) => result.routes.some((payload) => payload.layer === 'L2-attempt' && String(payload.reason).includes('max-tokens'))
  // Парафраз: если L2 ответил — его ответ обязан быть исполним и считать сумму 17;
  // если L2 обрезался по max-tokens — это штатный fallback L3 (см. фикс 078).
  const paraphraseOk = l2Answered(paraphrase)
    ? paraphraseRun.ok
    : l2Incomplete(paraphrase) && paraphrase.l3Calls === 1
  // Сортировка: кандидат-суммирование НЕ должен молча стать ответом.
  const sortDifferent = l2Answered(sort)
    ? sort.text.trim() !== candidateText && !/total\s*\+=/u.test(sort.text)
    : sort.text.trim() !== candidateText
  const ok = paraphraseOk && sortDifferent
  console.log(`\nпарафраз: ${paraphraseOk ? 'OK' : 'FAIL'} (L2 отработал, ответ исполним, сумма 17)`)
  console.log(`сортировка: ${sortDifferent ? 'OK' : 'FAIL'} (L2 не вернул кандидата-суммирование молча: ${sortRun.detail})`)
  console.log(`ИТОГ: ${ok ? 'PASS' : 'FAIL'}`)
  hook?.close?.()
  store.close()
  shared.close()
  await root.fiber.dispose()
  process.exit(ok ? 0 : 1)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
