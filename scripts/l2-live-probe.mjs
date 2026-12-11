#!/usr/bin/env node
/**
 * Live-probe L2 (задача 074): проверка реального host-стека LLM и пути каскада
 * dsh-memory → L2 (`deepseek-official`/`deepseek-flash`).
 *
 * Что делает (сеть нужна только для шагов 2–3; ключ берётся из
 * `$DSH_HOME/.credentials.yaml` через credentials seam и не печатается):
 *   1. поднимает cordis-композицию `dsh-llm` + `dsh-llm-deepseek` +
 *      `dsh-credentials-local` (как base-бандл), печатает провайдеров и модели;
 *   2. гоняет `lib/llm-cascade.js` (`createLlmL2Provider`) на реальном сервисе;
 *   3. гоняет настоящий хук `agent/pre-step`: L1 мимо (пустая память) → L2 →
 *      ANSWER уходит в ход как assistant-поток, L3 не вызывается;
 *   4. воспроизводит живой случай 051: собственный L1-поиск каскада находит
 *      запись при пустом блоке инъекции — L2 не вызывается, а диагностика
 *      показывает `not-attempted`/`attempted:false` (а не «пустой поток»).
 *
 * Запуск из корня репозитория (DSH запускать/перезапускать не нужно — композиция
 * живёт в этом процессе):
 *
 *   DSH_HOME=~/.dsh node scripts/l2-live-probe.mjs
 *
 * `DSH_MEMORY_NO_NETWORK=1` — только шаг 1 (провайдеры/модели без запросов к API);
 * шаги 3–4 используют сеть/локальный поиск соответственно.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_HOME = resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
const MODULES = join(DSH_HOME, 'profiles', 'node_modules', '@deepseek-ai')
const CREDENTIALS = join(DSH_HOME, '.credentials.yaml')
const offline = process.env.DSH_MEMORY_NO_NETWORK === '1'

const hostModule = (name) => pathToFileURL(join(MODULES, name, 'lib', 'index.js')).href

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
  console.error(`dsh-memory: host-пакеты DSH не найдены в ${MODULES} (${error instanceof Error ? error.message : String(error)})`)
  console.error('Укажите DSH_HOME (например DSH_HOME=~/.dsh) и повторите.')
  process.exit(2)
}

const { estimateTokens } = await import(pathToFileURL(join(ROOT, 'lib', 'indexer.js')).href)
const { createLlmL2Provider } = await import(pathToFileURL(join(ROOT, 'lib', 'llm-cascade.js')).href)
const { PRE_STEP_EVENT, registerMemoryInjection } = await import(pathToFileURL(join(ROOT, 'lib', 'hook.js')).href)
const { openStore } = await import(pathToFileURL(join(ROOT, 'lib', 'store.js')).href)

const root = new Context()
await root.plugin(Credentials, { path: CREDENTIALS })
await root.plugin(LlmRuntime)
await root.plugin({ name: deepseek.name, inject: deepseek.inject, apply: deepseek.apply }, {})
await root.plugin({ name: 'dsh-memory-l2-probe', inject: ['llm'], apply() {} })
const llm = root.get('llm')

// 1. Провайдеры и модели профиля (без сети).
console.log('== 1. llm service ==')
console.log('stream:', typeof llm?.stream, '| providers:', JSON.stringify(llm.listProviders?.() ?? []))
const models = await llm.listModels?.('deepseek-official').catch((error) => ({ error: String(error?.message) }))
console.log('models(deepseek-official):', JSON.stringify(models))

if (offline) {
  console.log('\nDSH_MEMORY_NO_NETWORK=1 — шаги 2–3 (реальные вызовы) пропущены.')
  await root.fiber.dispose()
  process.exit(0)
}

// 2. Настоящий L2-провайдер плагина на реальном сервисе.
console.log('\n== 2. lib/llm-cascade.js на реальном llm ==')
const debug = {}
const l2 = createLlmL2Provider({ llm, onDebug: (info) => Object.assign(debug, info), log: (level, text) => console.log(`  log ${level}:`, text) })
const preset = { provider: 'deepseek-official', model: 'deepseek-flash', maxTokens: 300, contract: { answer: 'ANSWER', noAnswer: 'NO_ANSWER' } }
const started = Date.now()
try {
  const reply = await l2({ query: 'сколько будет 17 × 23?', preset, contract: preset.contract })
  console.log(`  reply: ${JSON.stringify(reply)} (${Date.now() - started} мс)`)
} catch (error) {
  console.log('  THREW:', error?.name, error?.message)
}
console.log('  debug:', JSON.stringify(debug))

// 3. Полный путь хука: L1 мимо → L2 → ANSWER как assistant-поток, L3 не вызывается.
console.log('\n== 3. hook agent/pre-step: 17 × 23 через L2 ==')
const listeners = []
const ctx = {
  on(event, handler, options) { listeners.push({ event, handler, options }); return () => {} },
  effect() { return () => {} },
  get(name) { return name === 'llm' ? llm : undefined },
  emit() {},
  logger: { debug() {}, info() {}, warn() {}, error() {} },
}
const dbDir = mkdtempSync(join(tmpdir(), 'dsh-memory-l2-probe-'))
const namespace = 'probe-l2'
const hook = registerMemoryInjection(ctx, {
  config: { db_path: dbDir, namespace, inject: { enabled: false }, search: { snippet_chars: 300 }, cascade: { enabled: true } },
  env: {},
  log: (level, text) => console.log(`  hook ${level}:`, text),
})
const question = 'сколько будет 17 × 23?'
const userMessage = (text) => ({ id: `probe-${estimateTokens(text)}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const preStep = listeners.find((item) => item.event === PRE_STEP_EVENT)
const llmStream = listeners.find((item) => item.event === 'llm/stream')
const turnStarted = Date.now()
const decision = await preStep.handler({
  agent: { session: { header: { cwd: dbDir }, events: [] } },
  messages: [userMessage(question)],
  turn: 1,
  step: 1,
  signal: { aborted: false },
}, async () => ({ kind: 'enter', messages: [] }))
console.log(`  pre-step: ${Date.now() - turnStarted} мс, decisionMessages=${decision.messages.length}`)

let l3Calls = 0
const next = () => { l3Calls += 1; return (async function* () {})() }
let text = ''
let chunks = 0
try {
  for await (const chunk of llmStream.handler({ messages: [userMessage(question)] }, next)) {
    chunks += 1
    if (chunk.type === 'text-delta') text += chunk.text
  }
} catch (error) {
  console.log('  llm/stream THREW:', error?.name, error?.message)
}
console.log(`  llm/stream: chunks=${chunks} text=${JSON.stringify(text)} l3Calls=${l3Calls}`)

const store = openStore({ dbPath: dbDir, namespace })
const routes = store.listMetrics({ event: 'route' }).map((row) => row.payload)
const debugRow = store.listMetrics({ event: 'L2-debug' }).at(-1)
store.close()
console.log('  routes:', JSON.stringify(routes).slice(0, 900))
console.log('  L2-debug:', JSON.stringify(debugRow?.payload))
hook?.close?.()
await root.fiber.dispose()
rmSync(dbDir, { recursive: true, force: true })

// 4. Живой случай 051/074: собственный L1 каскада находит запись → L2 не вызван.
console.log('\n== 4. hook: L1-хит каскада → not-attempted (без вызова L2) ==')
const l1Dir = mkdtempSync(join(tmpdir(), 'dsh-memory-l1-probe-'))
const l1Store = openStore({ dbPath: l1Dir, namespace: 'probe-l1' })
l1Store.insertEntry({ kind: 'fact', title: 'Память проекта', text: 'память проекта — долговременное хранилище знаний', status: 'verified', confidence: 1, sourcePath: 'docs/memory.md' })
l1Store.close()
const l1Listeners = []
let l1Calls = 0
const l1Ctx = {
  on(event, handler, options) { l1Listeners.push({ event, handler, options }); return () => {} },
  effect() { return () => {} },
  get(name) { return name === 'llm' ? llm : undefined },
  emit() {},
  logger: { debug() {}, info() {}, warn() {}, error() {} },
}
const l1Hook = registerMemoryInjection(l1Ctx, {
  config: { db_path: l1Dir, namespace: 'probe-l1', inject: { enabled: false }, search: { snippet_chars: 300 }, cascade: { enabled: true } },
  // Шпион: если L1 каскада сработал, провайдер L2 не должен вызываться вовсе.
  cascadeProviders: { l2: () => { l1Calls += 1; return { answer: 'ANSWER: nope', tokensSavedEstimate: 1 } } },
  env: {},
})
const l1PreStep = l1Listeners.find((item) => item.event === PRE_STEP_EVENT)
await l1PreStep.handler({
  agent: { session: { header: { cwd: l1Dir }, events: [] } },
  messages: [userMessage('память проекта')],
  turn: 1,
  step: 1,
  signal: { aborted: false },
}, async () => ({ kind: 'enter', messages: [] }))
const l1Store2 = openStore({ dbPath: l1Dir, namespace: 'probe-l1' })
const l1Attempt = l1Store2.listMetrics({ event: 'route' }).find((row) => row.payload.layer === 'L2-attempt')?.payload
const l1Debug = l1Store2.listMetrics({ event: 'L2-debug' }).at(-1)?.payload
l1Store2.close()
l1Hook?.close?.()
rmSync(l1Dir, { recursive: true, force: true })
console.log(`  L2-провайдер вызван: ${l1Calls} (ожидается 0)`)
console.log('  L2-attempt:', JSON.stringify(l1Attempt))
console.log('  L2-debug:', JSON.stringify(l1Debug))

const ok = text.trim() === '391'
  && l3Calls === 0
  && routes.some((payload) => payload.layer === 'L2' && payload.reason === 'triage answer')
  && l1Calls === 0
  && l1Attempt?.reason === 'not-attempted'
  && l1Attempt?.parsed_status === 'NOT_ATTEMPTED'
  && l1Debug?.attempted === false
  && l1Debug?.layer === 'L1'
console.log(`\nИТОГ: ${ok ? 'PASS — L2 ответил 391, L3 не вызывался' : 'FAIL — см. вывод выше'}`)
process.exit(ok ? 0 : 1)
