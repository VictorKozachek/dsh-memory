/**
 * Тесты per-turn хука инъекции (задача 010): регистрация `agent/pre-step`,
 * добавление блока в сообщения шага, отключение, ошибки и очистка.
 *
 * Запуск: `npm test` (это `node --test`).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { demoteMemory } from '../lib/consolidation.js'
import { PRE_STEP_EVENT, createPluginMessage, lastUserMessageFromSession, registerMemoryInjection } from '../lib/hook.js'
import * as plugin from '../lib/index.js'
import { memoryStats } from '../lib/metrics.js'
import { GUARD_FEATURE_NAMES } from '../lib/retrieval-guard.js'
import { openStore } from '../lib/store.js'

const NOW = Date.UTC(2026, 10, 9, 12, 0, 0)

/** Мок cordis-контекста: запоминает слушателей и эффекты. */
function mockContext() {
  const listeners = []
  const effects = []
  return {
    listeners,
    effects,
    on(event, handler, options) {
      listeners.push({ event, handler, options })
      return () => {}
    },
    effect(callback) {
      effects.push(callback)
      return () => {}
    },
  }
}

/** Мок агента с cwd сессии и логом событий. */
function mockAgent({ cwd = tmpdir(), events = [] } = {}) {
  return { session: { header: { cwd }, events } }
}

/** Human user-message. */
function userMessage(text, source = { kind: 'user' }) {
  return { id: `m-${Math.random()}`, role: 'user', content: [{ type: 'text', text }], source }
}

/** Заполнить хранилище в каталоге и закрыть его (хук откроет своё). */
function seedStore(dbDir, namespace, entries) {
  const store = openStore({ dbPath: dbDir, namespace, now: () => NOW })
  for (const entry of entries) {
    store.insertEntry({
      kind: 'fact',
      title: 'Память проекта',
      text: 'память проекта — долговременное хранилище знаний',
      status: 'verified',
      confidence: 1,
      sourcePath: 'docs/memory.md',
      createdAt: NOW,
      updatedAt: NOW,
      ...entry,
    })
  }
  store.close()
}

/** Каталог на тест. */
function tempDir(t, prefix = 'dsh-memory-hook-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Зарегистрировать хук на мок-контексте. */
function setupHook(t, { entries = [{}], config = {}, env = {}, tokenMeter, cascadeProviders = null, llm = null, channels = [] } = {}) {
  const dbDir = tempDir(t)
  const namespace = 'demo'
  seedStore(dbDir, namespace, entries)
  const ctx = mockContext()
  if (tokenMeter !== undefined) ctx.tokenMeter = tokenMeter
  const hook = registerMemoryInjection(ctx, {
    config: {
      db_path: dbDir,
      namespace,
      inject: { enabled: true, top_k: 3, token_budget: 600 },
      search: { snippet_chars: 300 },
      ...config,
    },
    env,
    channels,
    ...(cascadeProviders === null ? {} : { cascadeProviders }),
    ...(llm === null ? {} : { llm }),
  })
  t.after(() => hook?.close())
  const listener = ctx.listeners.find((item) => item.event === PRE_STEP_EVENT)
  return { ctx, hook, listener, dbDir, namespace }
}

/** Вызвать слушатель хука. */
async function runHook(listener, payload, decision = { kind: 'enter', messages: [] }) {
  return listener.handler(payload, async () => decision)
}

test('apply регистрирует agent/pre-step с prepend и объявляет inject agents', () => {
  const ctx = mockContext()
  plugin.apply(ctx, { db_path: tmpdir(), namespace: 'demo' })

  assert.ok(plugin.inject.includes('agents'))
  const listener = ctx.listeners.find((item) => item.event === PRE_STEP_EVENT)
  assert.ok(listener, 'слушатель agent/pre-step не зарегистрирован')
  assert.deepEqual(listener.options, { prepend: true })
  assert.equal(typeof listener.handler, 'function')
})

test('хук добавляет блок памяти в сообщения шага на первом ходе', async (t) => {
  const { listener, dbDir } = setupHook(t)

  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('Как устроена память проекта и зачем она нужна?')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })

  assert.equal(decision.messages.length, 1)
  const injected = decision.messages[0]
  assert.equal(injected.role, 'user')
  assert.equal(injected.source.kind, 'plugin:dsh-memory')
  assert.equal(injected.source.plugin, undefined)
  assert.equal(injected.source.form, 'snapshot')
  assert.match(injected.content[0].text, /^\[memory\] .+ — .+ \(docs\/memory\.md, verified\)/m)
})

test('нет попаданий — сообщения не меняются', async (t) => {
  const { listener, dbDir } = setupHook(t)

  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('совершенно посторонний запрос про пингвинов')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })

  assert.deepEqual(decision.messages, [])
})

test('DSH_MEMORY_INJECT=off и inject.enabled=false отключают хук', async (t) => {
  const off = setupHook(t, { env: { DSH_MEMORY_INJECT: 'off' } })
  const first = await runHook(off.listener, {
    agent: mockAgent({ cwd: off.dbDir }),
    messages: [userMessage('память проекта')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.deepEqual(first.messages, [])

  const disabled = setupHook(t, { config: { inject: { enabled: false, top_k: 3, token_budget: 600 } } })
  const second = await runHook(disabled.listener, {
    agent: mockAgent({ cwd: disabled.dbDir }),
    messages: [userMessage('память проекта')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.deepEqual(second.messages, [])
})

test('reject от next() не трогается', async (t) => {
  const { listener, dbDir } = setupHook(t)

  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('память проекта')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  }, { kind: 'reject' })

  assert.deepEqual(decision, { kind: 'reject' })
})

test('на следующих шагах без нового сообщения инъекции нет; fallback — лог сессии', async (t) => {
  const { listener, dbDir } = setupHook(t)
  const agent = mockAgent({
    cwd: dbDir,
    events: [{ type: 'user/message', data: userMessage('память проекта') }],
  })

  // step 2, сообщений шага нет — память уже вставлялась на первом шаге.
  const later = await runHook(listener, { agent, messages: [], turn: 1, step: 2, signal: { aborted: false } })
  assert.deepEqual(later.messages, [])

  // step 1 без claimed-сообщений — берём последнее user/message из лога сессии.
  const first = await runHook(listener, { agent, messages: [], turn: 2, step: 1, signal: { aborted: false } })
  assert.equal(first.messages.length, 1)
  assert.match(first.messages[0].content[0].text, /^\[memory\] /)
})

test('ошибка открытия хранилища не ломает ход', async (t) => {
  const dir = tempDir(t)
  const notADir = join(dir, 'file')
  writeFileSync(notADir, 'x')
  const ctx = mockContext()
  const warnings = []
  const hook = registerMemoryInjection(ctx, {
    config: { db_path: notADir, namespace: 'demo' },
    env: {},
    log: (level, message) => warnings.push({ level, message }),
  })
  t.after(() => hook?.close())
  const listener = ctx.listeners.find((item) => item.event === PRE_STEP_EVENT)

  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dir }),
    messages: [userMessage('память проекта')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.deepEqual(decision.messages, [])
  assert.ok(warnings.some((item) => item.level === 'warn' && /инъекция памяти пропущена/.test(item.message)))
})

test('добавка хука к ходу ≤ 50 мс после разогрева', async (t) => {
  const { listener, dbDir } = setupHook(t, { entries: Array.from({ length: 20 }, (_, index) => ({ title: `Память ${index}` })) })
  const payload = {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('память проекта')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  }
  // Разогрев. Полный прогон node --test идёт параллельно другими файлами,
  // поэтому wall-clock берём лучшим из трёх, а CPU-время процесса — как
  // изолированную оценку реальной добавки (чужая нагрузка его не раздувает).
  await runHook(listener, payload)
  let best = Number.POSITIVE_INFINITY
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const startedAt = performance.now()
    await runHook(listener, payload)
    best = Math.min(best, performance.now() - startedAt)
  }

  const cpuBefore = process.cpuUsage()
  await runHook(listener, payload)
  const cpu = process.cpuUsage(cpuBefore)
  const cpuMs = (cpu.user + cpu.system) / 1_000

  assert.ok(best <= 50, `хук добавил ${best} мс wall-clock`)
  assert.ok(cpuMs <= 50, `хук потребил ${cpuMs} мс CPU`)
})

test('createPluginMessage: форма сообщения, заморозка и уникальный id', () => {
  const first = createPluginMessage('[memory] x')
  const second = createPluginMessage('[memory] y')

  assert.equal(first.role, 'user')
  assert.equal(first.source.kind, 'plugin:dsh-memory')
  assert.equal(first.source.plugin, undefined)
  assert.ok(!first.source.kind.startsWith('plugin:plugin:'), 'kind не должен быть вложенным')
  assert.deepEqual(first.source.sections, [{ name: 'dsh-memory', text: '[memory] x' }])
  assert.deepEqual(first.content, [{ type: 'text', text: '[memory] x' }])
  assert.ok(Object.isFrozen(first))
  assert.ok(Object.isFrozen(first.content))
  assert.ok(Object.isFrozen(first.content[0]))
  assert.ok(Object.isFrozen(first.source))
  assert.notEqual(first.id, second.id)
})

test('lastUserMessageFromSession берёт последнее human-сообщение', () => {
  const agent = mockAgent({
    events: [
      { type: 'user/message', data: userMessage('первое') },
      { type: 'user/message', data: userMessage('второе') },
      { type: 'user/message', data: userMessage('[memory] вставка', { kind: 'plugin:dsh-memory' }) },
    ],
  })
  assert.equal(lastUserMessageFromSession(agent), 'второе')
  assert.equal(lastUserMessageFromSession({}), '')
})

test('успешная инъекция пишет route L1 как расход (injected_tokens), не экономию', async (t) => {
  // Без token-meter: route L1 с локальной оценкой расхода.
  const plain = setupHook(t)
  await runHook(plain.listener, {
    agent: mockAgent({ cwd: plain.dbDir }),
    messages: [userMessage('память проекта')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  const plainStore = openStore({ dbPath: plain.dbDir, namespace: plain.namespace })
  const plainRoutes = plainStore.listMetrics({ event: 'route' })
  plainStore.close()
  assert.equal(plainRoutes.length, 1)
  assert.equal(plainRoutes[0].payload.layer, 'L1')
  assert.equal(plainRoutes[0].payload.tokens_saved_estimate, 0, 'L1-инъекция — расход, а не экономия')
  assert.ok(plainRoutes[0].payload.injected_tokens > 0)

  // С реальной формой token-meter (только estimateMessage): его оценка
  // попадает в injected_tokens; канала публикации у сервиса нет.
  const withMeter = setupHook(t, { tokenMeter: { estimateMessage: () => 123 } })
  await runHook(withMeter.listener, {
    agent: mockAgent({ cwd: withMeter.dbDir }),
    messages: [userMessage('память проекта')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  const meterStore = openStore({ dbPath: withMeter.dbDir, namespace: withMeter.namespace })
  const [meterRoute] = meterStore.listMetrics({ event: 'route' })
  meterStore.close()
  assert.equal(meterRoute.payload.tokens_saved_estimate, 0)
  assert.equal(meterRoute.payload.injected_tokens, 123)
})

test('storeFor из apply: хук использует общий store и не закрывает его', async (t) => {
  const dbDir = tempDir(t)
  seedStore(dbDir, 'demo', [{}])
  const shared = openStore({ dbPath: dbDir, namespace: 'demo' })
  t.after(() => shared.close())
  let calls = 0
  const ctx = mockContext()
  const hook = registerMemoryInjection(ctx, {
    config: {
      db_path: dbDir,
      namespace: 'demo',
      inject: { enabled: true, top_k: 3, token_budget: 600 },
      search: { snippet_chars: 300 },
    },
    env: {},
    storeFor: () => { calls += 1; return shared },
  })
  t.after(() => hook?.close())
  const listener = ctx.listeners.find((item) => item.event === PRE_STEP_EVENT)
  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('память проекта')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.ok(calls > 0)
  assert.ok(decision.messages.some((message) => message.source?.kind === `plugin:${plugin.name}`))
  hook.close()
  assert.ok(shared.countEntries() > 0, 'внешний store не должен закрываться хуком')
})

test('ход с висящим каналом: бюджет inject.budget_ms, ход не ждёт провайдера', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const dbDir = tempDir(t)
  seedStore(dbDir, 'demo', [{}])
  const ctx = mockContext()
  const hook = registerMemoryInjection(ctx, {
    config: {
      db_path: dbDir,
      namespace: 'demo',
      inject: { enabled: true, top_k: 3, token_budget: 600, budget_ms: 50 },
      search: { snippet_chars: 300 },
    },
    env: {},
    channels: [{ name: 'hang', search: () => new Promise(() => {}) }],
  })
  t.after(() => hook?.close())
  const listener = ctx.listeners.find((item) => item.event === PRE_STEP_EVENT)
  const pending = runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('память проекта')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  await new Promise((resolve) => setImmediate(resolve))
  t.mock.timers.tick(51)
  const decision = await pending
  assert.equal(decision.messages.length, 0)
})

test('cascade.enabled: ANSWER L2 уходит в ход, L3 host не вызывается, draft/route >0', async (t) => {
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: () => ({ answer: 'ANSWER: 42', tokensSavedEstimate: 7 }) },
  })
  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('сколько будет шесть умножить на семь?')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(decision.messages.length, 0)
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  assert.ok(stream, 'llm/stream перехватчик должен быть зарегистрирован')
  let l3Streams = 0
  const original = { id: 'user-1', role: 'user', content: [{ type: 'text', text: 'сколько будет шесть умножить на семь?' }], source: { kind: 'user' } }
  const runtimeContext = { id: 'runtime-context', role: 'user', content: [{ type: 'text', text: 'runtime context: cwd=...' }], source: { kind: 'plugin:@deepseek-ai/dsh-system-prompt' } }
  const options = { messages: [original, runtimeContext] }
  // AgentLoop вызывает waterfall синхронно и сразу делает for await; проверяем тот же протокол.
  const iterable = stream.handler(options, () => { l3Streams += 1; return (async function* () {})() })
  let text = ''
  for await (const chunk of iterable) if (chunk.type === 'text-delta') text += chunk.text
  assert.equal(text, '42')
  assert.equal(l3Streams, 0, 'L3-адаптер не должен вызываться при ANSWER L2')
  const store = openStore({ dbPath: dbDir, namespace })
  t.after(() => store.close())
  const draft = store.database.prepare("SELECT * FROM entries WHERE kind = 'answer' AND status = 'draft'").get()
  assert.ok(draft, 'L2 write-back должен создать draft')
  assert.equal(draft.confidence, 0.5)
  assert.equal(draft.author, 'cascade:L2')
  const route = store.listMetrics({ event: 'route' }).find((row) => row.payload.layer === 'L2')
  assert.ok(route)
  assert.ok(route.payload.tokens_saved_estimate > 0)
})

test('cascade.enabled: NO_ANSWER/ошибка L2 → ход без плагина, host L3 получает управление', async (t) => {
  for (const l2 of [
    () => 'NO_ANSWER',
    () => { throw new Error('provider down') },
    () => ({ answer: 'NO_ANSWER' }),
  ]) {
    const { listener, dbDir } = setupHook(t, {
      config: { cascade: { enabled: true } },
      cascadeProviders: { l2 },
    })
    const decision = await runHook(listener, {
      agent: mockAgent({ cwd: dbDir }),
      messages: [userMessage('сложный вопрос')],
      turn: 1,
      step: 1,
      signal: { aborted: false },
    })
    assert.equal(decision.messages.length, 0)
  }
})

test('NO_ANSWER: host L3 вызывает adapter (next=1), pending L2 отсутствует', async (t) => {
  const { ctx, listener, dbDir } = setupHook(t, {
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: () => 'NO_ANSWER' },
  })
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('сложный вопрос')],
    turn: 3,
    step: 1,
    signal: { aborted: false },
  })
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let nextCalls = 0
  const iterable = stream.handler(
    { messages: [{ role: 'user', content: [{ type: 'text', text: 'сложный вопрос' }] }] },
    () => { nextCalls += 1; return (async function* () { yield { type: 'text-delta', index: 0, text: 'L3' } })() },
  )
  let text = ''
  for await (const chunk of iterable) if (chunk.type === 'text-delta') text += chunk.text
  assert.equal(nextCalls, 1)
  assert.equal(text, 'L3')
})

test('cascade.enabled=false: L2-провайдер не вызывается (регресс)', async (t) => {
  let called = 0
  const { listener, dbDir } = setupHook(t, {
    config: { cascade: { enabled: false } },
    cascadeProviders: { l2: () => { called += 1; return 'ANSWER: nope' } },
  })
  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('вопрос')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(called, 0)
  assert.equal(decision.messages.length, 0)
})

test('cascade live: host llm.stream ANSWER уходит в ход', async (t) => {
  const llm = {
    stream() {
      return (async function* stream() {
        yield { type: 'text-delta', index: 0, text: 'ANSWER: живой L2' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const { ctx, listener, dbDir } = setupHook(t, { config: { cascade: { enabled: true } }, llm })
  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('простой вопрос')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(decision.messages.length, 0)
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  const iterable = stream.handler(
    { messages: [{ role: 'user', content: [{ type: 'text', text: 'простой вопрос' }] }] },
    () => { throw new Error('L3 не должен вызываться') },
  )
  let text = ''
  for await (const chunk of iterable) if (chunk.type === 'text-delta') text += chunk.text
  assert.match(text, /живой L2/u)
})

test('L3 host: ответ из agent/assistant-stream сохраняется как draft cascade:L3', async (t) => {
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: () => 'NO_ANSWER' },
  })
  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('сложный вопрос')],
    turn: 7,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(decision.messages.length, 0)
  const stream = ctx.listeners.find((item) => item.event === 'agent/assistant-stream')
  assert.ok(stream, 'listener assistant-stream должен быть зарегистрирован')
  stream.handler({ frame: { type: 'start', attemptId: 'a-7', turn: 7, step: 1 } })
  stream.handler({ frame: { type: 'chunk', attemptId: 'a-7', chunk: { type: 'text-delta', text: 'ответ основной модели' } } })
  stream.handler({ frame: { type: 'end', attemptId: 'a-7' } })
  const store = openStore({ dbPath: dbDir, namespace })
  t.after(() => store.close())
  const draft = store.database.prepare("SELECT * FROM entries WHERE author = 'cascade:L3'").get()
  assert.ok(draft, 'L3 draft не записан')
  assert.equal(draft.status, 'draft')
  assert.equal(draft.confidence, 0.6)
  assert.equal(draft.text, 'ответ основной модели')
})

/** Сымитировать assistant-stream L3-ответа (089: write-back + консолидация). */
function sendAssistantAnswer(ctx, { turn, answer, attemptId = `a-${turn}` }) {
  const stream = ctx.listeners.find((item) => item.event === 'agent/assistant-stream')
  stream.handler({ frame: { type: 'start', attemptId, turn, step: 1 } })
  stream.handler({ frame: { type: 'chunk', attemptId, chunk: { type: 'text-delta', text: answer } } })
  stream.handler({ frame: { type: 'end', attemptId } })
}

test('089: source-backed L3-ответ (verified-знание в инъекции) → auto-verified → L1', async (t) => {
  let l2Calls = 0
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    entries: [{ kind: 'fact', title: 'Правила памяти', text: 'память проекта хранит только проверенные знания', status: 'verified', sourcePath: 'docs/memory.md' }],
    config: { cascade: { enabled: true }, retention: { autowrite_per_turn: 5 } },
    cascadeProviders: { l2: () => { l2Calls += 1; return 'NO_ANSWER' } },
  })
  const question = 'Как устроена память проекта?'
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(l2Calls, 1, 'L2 вызван (verified-факт — контекст, не L1-ответ)')
  sendAssistantAnswer(ctx, { turn: 1, answer: 'Память проекта хранит только проверенные знания.' })
  let store = openStore({ dbPath: dbDir, namespace })
  const l3 = store.database.prepare("SELECT * FROM entries WHERE author = 'cascade:L3' ORDER BY id DESC LIMIT 1").get()
  assert.ok(l3, 'L3 write-back')
  assert.equal(l3.status, 'verified', 'source-backed → auto-verified')
  const refs = store.listEntrySources(l3.id).map((source) => source.ref).filter(Boolean)
  assert.ok(refs.some((ref) => /^entry:\d+$/u.test(ref)), `провенанс из инъекции: ${JSON.stringify(refs)}`)
  const audit = store.listMetrics({ event: 'consolidation' }).at(-1).payload
  assert.equal(audit.decision, 'verified')
  assert.equal(audit.rule, 'source-backed')
  assert.equal(audit.risk, 'low')
  assert.equal(audit.verified_by, 'verifier:consolidation:source-backed')
  assert.ok(audit.ttl_days === 21 || audit.ttl_days === 60, `ttl_days=${audit.ttl_days}`)
  store.close()

  // Следующий такой же вопрос — уже L1 (draft бы не увидел).
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 2,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(l2Calls, 1, 'L1-ответ: L2 не вызывается')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text.trim(), 'Память проекта хранит только проверенные знания.')
})

test('089: unsourced L2-ответ остаётся draft, не L1; повторный вопрос снова в L2', async (t) => {
  let l2Calls = 0
  const { listener, dbDir, namespace } = setupHook(t, {
    entries: [],
    config: { cascade: { enabled: true }, retention: { autowrite_per_turn: 5 } },
    cascadeProviders: { l2: () => { l2Calls += 1; return { answer: 'столица Австралии — Канберра', tokensSavedEstimate: 2 } } },
  })
  const question = 'Какая столица Австралии?'
  for (const turn of [1, 2]) {
    await runHook(listener, {
      agent: mockAgent({ cwd: dbDir }),
      messages: [userMessage(question)],
      turn,
      step: 1,
      signal: { aborted: false },
    })
  }
  assert.equal(l2Calls, 2, 'draft не отдаётся из L1 — L2 вызывается снова')
  const store = openStore({ dbPath: dbDir, namespace })
  t.after(() => store.close())
  const draft = store.database.prepare("SELECT * FROM entries WHERE author = 'cascade:L2' ORDER BY id DESC LIMIT 1").get()
  assert.ok(draft)
  assert.equal(draft.status, 'draft', 'unsourced L2/L3 не промоутится')
  const audit = store.listMetrics({ event: 'consolidation' }).at(-1).payload
  assert.equal(audit.decision, 'draft')
  assert.equal(audit.reason, 'no-trusted-source')
  assert.equal(audit.rule, 'none')
})

test('089: high-risk без источника → draft; явное «запомни» → human-verified → L1', async (t) => {
  let l2Calls = 0
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    entries: [],
    config: { cascade: { enabled: true }, retention: { autowrite_per_turn: 5 } },
    cascadeProviders: { l2: () => { l2Calls += 1; return 'NO_ANSWER' } },
  })
  const ask = async (question, turn, answer) => {
    await runHook(listener, {
      agent: mockAgent({ cwd: dbDir }),
      messages: [userMessage(question)],
      turn,
      step: 1,
      signal: { aborted: false },
    })
    sendAssistantAnswer(ctx, { turn, answer })
  }
  const medical = 'Чем лечить гастрит у кошки?'
  await ask(medical, 1, 'Диета и наблюдение у ветеринара.')
  let store = openStore({ dbPath: dbDir, namespace })
  let draft = store.database.prepare("SELECT * FROM entries WHERE author = 'cascade:L3' ORDER BY id DESC LIMIT 1").get()
  assert.equal(draft.status, 'draft', 'медицина без источника — draft')
  const audit = store.listMetrics({ event: 'consolidation' }).at(-1).payload
  assert.equal(audit.decision, 'draft')
  assert.equal(audit.reason, 'high-risk-unsourced')
  assert.deepEqual(audit.risk_domains, ['medicine'])
  store.close()

  // Повторный вопрос → L2 снова (draft не L1).
  await ask(medical, 2, 'Диета и наблюдение у ветеринара.')
  assert.equal(l2Calls, 2)

  // Явное «запомни» в high-risk → human-verify (можно без источника).
  // Тот же текст ответа, что в draft: write-back дедуплицируется по identity и
  // подтверждает существующий draft (title остаётся у исходного вопроса).
  await ask('Запомни: при гастрите у кошки помогает диета', 3, 'Диета и наблюдение у ветеринара.')
  store = openStore({ dbPath: dbDir, namespace })
  const verifiedEntry = store.database.prepare("SELECT * FROM entries WHERE author = 'cascade:L3' ORDER BY id LIMIT 1").get()
  assert.ok(verifiedEntry)
  assert.equal(verifiedEntry.status, 'verified', 'явное «запомни» → verified')
  const humanAudit = store.listMetrics({ event: 'consolidation' }).at(-1).payload
  assert.equal(humanAudit.rule, 'explicit-remember')
  assert.equal(humanAudit.verified_by, 'human')
  assert.equal(humanAudit.risk, 'high')
  store.close()

  // После human-verify тот же вопрос входа L1, L2 больше не нужен.
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(medical)],
    turn: 4,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(l2Calls, 3, 'L1-ответ: новых L2-вызовов нет')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(medical)] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text.trim(), 'Диета и наблюдение у ветеринара.')
})

test('089: консенсус L2↔L3 (low-risk) → auto-verified; тот же L2 — нет', async (t) => {
  let l2Calls = 0
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    entries: [],
    config: { cascade: { enabled: true }, retention: { autowrite_per_turn: 5 } },
    cascadeProviders: {
      l2: () => {
        l2Calls += 1
        return l2Calls === 1 ? { answer: 'столица Австралии — Канберра', tokensSavedEstimate: 2 } : 'NO_ANSWER'
      },
    },
  })
  const question = 'Какая столица Австралии?'
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  let store = openStore({ dbPath: dbDir, namespace })
  const draft = store.database.prepare("SELECT * FROM entries WHERE author = 'cascade:L2' ORDER BY id DESC LIMIT 1").get()
  assert.equal(draft.status, 'draft')
  store.close()

  // Второй проход: L2 отказывается, L3 host отвечает тем же текстом → консенсус.
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 2,
    step: 1,
    signal: { aborted: false },
  })
  sendAssistantAnswer(ctx, { turn: 2, answer: 'столица Австралии — Канберра' })
  store = openStore({ dbPath: dbDir, namespace })
  const entry = store.database.prepare("SELECT * FROM entries WHERE author = 'cascade:L2'").get()
  assert.equal(entry.status, 'verified', 'консенсус L2↔L3 в low-risk → verified')
  const audit = store.listMetrics({ event: 'consolidation' }).at(-1).payload
  assert.equal(audit.rule, 'consensus')
  assert.equal(audit.verified_by, 'verifier:consolidation:consensus')
  store.close()

  // Третий раз тот же вопрос → L1.
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 3,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(l2Calls, 2, 'L1-ответ из verified-консенсуса')
})

test('089: ложный ответ на тот же вопрос (конфликт с verified) не промоутится', async (t) => {
  let l2Calls = 0
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    entries: [{ kind: 'answer', title: 'Сколько будет 47 × 19?', text: '893', status: 'verified', sourcePath: 'docs/math.md' }],
    config: { cascade: { enabled: true }, retention: { autowrite_per_turn: 5 } },
    cascadeProviders: { l2: () => { l2Calls += 1; return 'NO_ANSWER' } },
  })
  const question = 'Чему равно произведение 47 и 19?'
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  sendAssistantAnswer(ctx, { turn: 1, answer: '7006652' })
  let store = openStore({ dbPath: dbDir, namespace })
  const wrong = store.database.prepare("SELECT * FROM entries WHERE author = 'cascade:L3' ORDER BY id DESC LIMIT 1").get()
  assert.ok(wrong, 'L3 write-back')
  assert.equal(wrong.status, 'draft', 'конфликтующий/ложный ответ не промоутится даже с источником')
  const audit = store.listMetrics({ event: 'consolidation' }).at(-1).payload
  assert.equal(audit.decision, 'rejected')
  assert.equal(audit.rule, 'conflict')
  const verifiedAnswer = store.database.prepare("SELECT * FROM entries WHERE title = 'Сколько будет 47 × 19?' AND status = 'verified'").get()
  assert.equal(audit.conflict_id, verifiedAnswer.id)
  store.close()

  // Повторный вопрос → снова L2 (ложный draft не L1).
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 2,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(l2Calls, 2)
})

test('089: trust_l3:true — L3-ответ auto-verified (model:l3) даже high-risk → L1 без кнопок; demote возвращает draft', async (t) => {
  let l2Calls = 0
  let l2Mode = 'NO_ANSWER'
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    entries: [],
    config: { cascade: { enabled: true }, consolidation: { trust_l3: true }, retention: { autowrite_per_turn: 5 } },
    cascadeProviders: { l2: () => { l2Calls += 1; return l2Mode === 'ANSWER' ? { answer: 'L2-ответ', tokensSavedEstimate: 1 } : 'NO_ANSWER' } },
  })
  const question = 'Чем лечить гастрит у кошки?'
  await runHook(listener, { agent: mockAgent({ cwd: dbDir }), messages: [userMessage(question)], turn: 1, step: 1, signal: { aborted: false } })
  sendAssistantAnswer(ctx, { turn: 1, answer: 'Диета и наблюдение у ветеринара.' })
  let store = openStore({ dbPath: dbDir, namespace })
  const entry = store.database.prepare("SELECT * FROM entries WHERE author = 'cascade:L3' ORDER BY id DESC LIMIT 1").get()
  assert.ok(entry)
  assert.equal(entry.status, 'verified', 'trust_l3 → auto-verified без кнопок')
  const audit = store.listMetrics({ event: 'consolidation' }).at(-1).payload
  assert.equal(audit.rule, 'trust-l3')
  assert.equal(audit.verified_by, 'model:l3')
  assert.equal(audit.risk, 'high', 'trust_l3 покрывает и медицину')
  assert.equal(audit.layer, 'L3')
  store.close()

  // Следующий тот же вопрос → L1 (без verify/кнопок).
  await runHook(listener, { agent: mockAgent({ cwd: dbDir }), messages: [userMessage(question)], turn: 2, step: 1, signal: { aborted: false } })
  assert.equal(l2Calls, 1, 'L1-ответ: L2 не вызывался')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text.trim(), 'Диета и наблюдение у ветеринара.')

  // Откат trust-verified → draft; ход снова идёт в L2 (L1 не отдаёт draft).
  store = openStore({ dbPath: dbDir, namespace })
  const demoted = demoteMemory(store, { id: entry.id, reason: 'откат trust-ответа' })
  assert.deepEqual(demoted, { id: entry.id, status: 'draft' })
  const demotedAudit = store.listMetrics({ event: 'consolidation' }).at(-1).payload
  assert.equal(demotedAudit.decision, 'demoted')
  store.close()
  l2Mode = 'ANSWER'
  await runHook(listener, { agent: mockAgent({ cwd: dbDir }), messages: [userMessage(question)], turn: 3, step: 1, signal: { aborted: false } })
  assert.equal(l2Calls, 2, 'после demote draft не L1 — L2 вызывается')
  let text2 = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text2 += chunk.text
  }
  assert.equal(text2.trim(), 'L2-ответ')
})

test('089: trust_l2 — отдельный флаг: по умолчанию L2 draft; при trust_l2:true → auto-verified model:l2 → L1', async (t) => {
  const question = 'Какая столица Австралии?'
  // 1) safe default: trust_l2 нет → L2-draft
  {
    let l2Calls = 0
    const { listener, dbDir, namespace } = setupHook(t, {
      entries: [],
      config: { cascade: { enabled: true } },
      cascadeProviders: { l2: () => { l2Calls += 1; return { answer: 'столица Австралии — Канберра', tokensSavedEstimate: 1 } } },
    })
    await runHook(listener, { agent: mockAgent({ cwd: dbDir }), messages: [userMessage(question)], turn: 1, step: 1, signal: { aborted: false } })
    const store = openStore({ dbPath: dbDir, namespace })
    const entry = store.database.prepare("SELECT * FROM entries WHERE author = 'cascade:L2' ORDER BY id DESC LIMIT 1").get()
    assert.equal(entry.status, 'draft', 'L2 по умолчанию не verified')
    assert.equal(store.listMetrics({ event: 'consolidation' }).at(-1).payload.decision, 'draft')
    store.close()
    await runHook(listener, { agent: mockAgent({ cwd: dbDir }), messages: [userMessage(question)], turn: 2, step: 1, signal: { aborted: false } })
    assert.equal(l2Calls, 2, 'draft не отдаётся из L1')
  }
  // 2) trust_l2: true → L2 auto-verified model:l2 → L1
  {
    let l2Calls = 0
    const { ctx, listener, dbDir, namespace } = setupHook(t, {
      entries: [],
      config: { cascade: { enabled: true }, consolidation: { trust_l2: true } },
      cascadeProviders: { l2: () => { l2Calls += 1; return { answer: 'столица Австралии — Канберра', tokensSavedEstimate: 1 } } },
    })
    await runHook(listener, { agent: mockAgent({ cwd: dbDir }), messages: [userMessage(question)], turn: 1, step: 1, signal: { aborted: false } })
    const store = openStore({ dbPath: dbDir, namespace })
    const entry = store.database.prepare("SELECT * FROM entries WHERE author = 'cascade:L2' ORDER BY id DESC LIMIT 1").get()
    assert.equal(entry.status, 'verified', 'trust_l2 → auto-verified')
    const audit = store.listMetrics({ event: 'consolidation' }).at(-1).payload
    assert.equal(audit.rule, 'trust-l2')
    assert.equal(audit.verified_by, 'model:l2')
    assert.equal(audit.layer, 'L2')
    store.close()
    await runHook(listener, { agent: mockAgent({ cwd: dbDir }), messages: [userMessage(question)], turn: 2, step: 1, signal: { aborted: false } })
    assert.equal(l2Calls, 1, 'L1-ответ: L2 не вызывается')
    const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
    let text = ''
    for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    assert.equal(text.trim(), 'столица Австралии — Канберра')
  }
})

test('089: trust не перетирает verified: ложный L3-ответ → rejected/conflict, L1 остаётся 893', async (t) => {
  let l2Calls = 0
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    entries: [{ kind: 'answer', title: 'Сколько будет 47 × 19?', text: '893', status: 'verified', sourcePath: 'docs/math.md', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true }, consolidation: { trust_l3: true, trust_l2: true }, retention: { autowrite_per_turn: 5 } },
    cascadeProviders: { l2: () => { l2Calls += 1; return 'NO_ANSWER' } },
  })
  const question = 'Чему равно произведение 47 и 19?'
  await runHook(listener, { agent: mockAgent({ cwd: dbDir }), messages: [userMessage(question)], turn: 1, step: 1, signal: { aborted: false } })
  sendAssistantAnswer(ctx, { turn: 1, answer: '7006652' })
  let store = openStore({ dbPath: dbDir, namespace })
  const wrong = store.database.prepare("SELECT * FROM entries WHERE author = 'cascade:L3' ORDER BY id DESC LIMIT 1").get()
  assert.equal(wrong.status, 'draft', 'конфликт при trust → draft, не verified')
  const audit = store.listMetrics({ event: 'consolidation' }).at(-1).payload
  assert.equal(audit.decision, 'rejected')
  assert.equal(audit.rule, 'conflict')
  const verified = store.database.prepare("SELECT * FROM entries WHERE title = 'Сколько будет 47 × 19?'").get()
  assert.equal(verified.status, 'verified')
  assert.equal(verified.text, '893', 'проверенный ответ не перетёрт')
  store.close()
  // L1 по-прежнему отдаёт 893, L2 не вызывается.
  await runHook(listener, { agent: mockAgent({ cwd: dbDir }), messages: [userMessage('Сколько будет 47 × 19?')], turn: 2, step: 1, signal: { aborted: false } })
  assert.equal(l2Calls, 1, 'L1-ответ 893 остался')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage('Сколько будет 47 × 19?')] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text.trim(), '893')
})

test('089: demote verified → draft: L1 перестаёт отвечать, аудит/статистика', async (t) => {
  let l2Calls = 0
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    entries: [{ kind: 'answer', title: 'Столица Австралии?', text: 'Канберра', status: 'verified', sourcePath: 'docs/geo.md', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true }, retention: { autowrite_per_turn: 5 } },
    cascadeProviders: { l2: () => { l2Calls += 1; return { answer: 'другой ответ', tokensSavedEstimate: 1 } } },
  })
  const question = 'Столица Австралии?'
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, 'Канберра', 'verified → L1')
  assert.equal(l2Calls, 0)

  let store = openStore({ dbPath: dbDir, namespace })
  const entry = store.database.prepare("SELECT * FROM entries WHERE title = 'Столица Австралии?'").get()
  assert.deepEqual(demoteMemory(store, { id: entry.id, reason: 'ошибка в факте' }), { id: entry.id, status: 'draft' })
  assert.equal(store.getEntry(entry.id).status, 'draft')
  const audit = store.listMetrics({ event: 'consolidation' }).at(-1).payload
  assert.equal(audit.decision, 'demoted')
  assert.equal(audit.reason, 'ошибка в факте')
  assert.equal(memoryStats(store).consolidation.demoted, 1)
  store.close()

  // После отката L1-ответа нет — ход идёт в L2.
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 2,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(l2Calls, 1, 'draft после demote не отдаётся как L1')
})

test('дедупликация: тот же блок в недавних сообщениях не инжектится повторно; новый запрос — инжектится', async (t) => {
  const { listener, dbDir, namespace, ctx } = setupHook(t, {
    entries: [
      { title: 'Память проекта', text: 'память проекта хранит проверенные знания', sourcePath: 'docs/memory.md' },
      { title: 'Хранилище', text: 'хранилище данных живёт в sqlite', sourcePath: 'docs/storage.md' },
    ],
  })
  const first = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('память проекта')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(first.messages.length, 1)
  const previous = first.messages[0]

  const second = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir, events: [{ type: 'user/message', data: previous }] }),
    messages: [userMessage('память проекта')],
    turn: 2,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(second.messages.length, 0, 'дубликат блока не должен инжектиться')

  const third = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('хранилище данных')],
    turn: 3,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(third.messages.length, 1, 'изменённый запрос должен получить инъекцию')
  assert.notEqual(third.messages[0].content[0].text, previous.content[0].text)

  const store = openStore({ dbPath: dbDir, namespace })
  t.after(() => store.close())
  const metrics = store.listMetrics({ event: 'search' })
  assert.ok(metrics.some((row) => row.payload.deduped === true), 'метрика deduped не записана')
  assert.ok(ctx)
})

test('autoindex opt-out не создаёт новую БД, когда индекса ещё нет', async (t) => {
  const dbDir = tempDir(t)
  const ctx = mockContext()
  const hook = registerMemoryInjection(ctx, {
    config: {
      db_path: dbDir,
      namespace: 'demo',
      inject: { enabled: true, top_k: 3, token_budget: 600 },
      search: { snippet_chars: 300 },
      index: { autoindex: false },
    },
    env: {},
  })
  t.after(() => hook?.close())
  const listener = ctx.listeners.find((item) => item.event === PRE_STEP_EVENT)
  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('вопрос без памяти')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(decision.messages.length, 0)
  const { readdirSync } = await import('node:fs')
  assert.deepEqual(readdirSync(dbDir), [], 'opt-out не должен создавать файл БД')
})

test('L2-attempt: no-llm/provider-error/no-answer/answer пишутся в route', async (t) => {
  const cases = [
    { name: 'no-llm', providers: null, reason: 'no-llm' },
    { name: 'provider-error', providers: { l2: () => { throw new Error('down') } }, reason: 'provider-error:down' },
    { name: 'no-answer', providers: { l2: () => 'NO_ANSWER' }, reason: 'no-answer' },
    { name: 'answer', providers: { l2: () => ({ answer: 'ANSWER: 42', tokensSavedEstimate: 3 }) }, reason: 'answer' },
  ]
  for (const item of cases) {
    const { listener, dbDir, namespace } = setupHook(t, {
      config: { cascade: { enabled: true } },
      ...(item.providers === null ? {} : { cascadeProviders: item.providers }),
    })
    await runHook(listener, {
      agent: mockAgent({ cwd: dbDir }),
      messages: [userMessage('вопрос')],
      turn: 1,
      step: 1,
      signal: { aborted: false },
    })
    const store = openStore({ dbPath: dbDir, namespace })
    const attempts = store.listMetrics({ event: 'route' }).filter((row) => row.payload.layer === 'L2-attempt')
    store.close()
    assert.equal(attempts.length, 1, `${item.name}: ровно одна L2-attempt`)
    assert.equal(attempts[0].payload.reason, item.reason)
    assert.ok(attempts[0].payload.latency_ms >= 0)
  }
})

test('inject off + cascade on: L2 всё равно запускается и перехватывает ANSWER', async (t) => {
  let calls = 0
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    config: { inject: { enabled: false }, cascade: { enabled: true } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: 391', tokensSavedEstimate: 3 } } },
  })
  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('17 × 23')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 1)
  assert.equal(decision.messages.length, 0)
  const store = openStore({ dbPath: dbDir, namespace })
  t.after(() => store.close())
  const attempt = store.listMetrics({ event: 'route' }).find((row) => row.payload.layer === 'L2-attempt')
  assert.ok(attempt)
  assert.equal(attempt.payload.reason, 'answer')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  assert.ok(stream)
  let l3 = 0
  const iterable = stream.handler({ messages: [{ role: 'user', content: [{ type: 'text', text: '17 × 23' }] }] }, () => { l3 += 1; return (async function* () {})() })
  let text = ''
  for await (const chunk of iterable) if (chunk.type === 'text-delta') text += chunk.text
  assert.equal(l3, 0)
  assert.equal(text, '391')
})

test('inject off + cascade on NO_ANSWER: L2-attempt no-answer, L3 host', async (t) => {
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    config: { inject: { enabled: false }, cascade: { enabled: true } },
    cascadeProviders: { l2: () => 'NO_ANSWER' },
  })
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('сложный вопрос')],
    turn: 2,
    step: 1,
    signal: { aborted: false },
  })
  const store = openStore({ dbPath: dbDir, namespace })
  t.after(() => store.close())
  const attempt = store.listMetrics({ event: 'route' }).find((row) => row.payload.layer === 'L2-attempt')
  assert.equal(attempt.payload.reason, 'no-answer')
  assert.equal(store.listMetrics({ event: 'route' }).some((row) => row.payload.layer === 'L3'), true)
  assert.ok(ctx.listeners.some((item) => item.event === 'agent/assistant-stream'))
})

test('L1 answer (verified answer) + cascade: L2 не вызывается, ответ доставлен, L3 не вызван', async (t) => {
  // 075: L1-ответ — это verified-запись kind=answer. Она обходит L2 (как и в
  // runCascade) и экономит L3: ответ уходит в ход как assistant-поток.
  let calls = 0
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    // Свежий updated_at: у verified-ответов TTL 30 дней, а seedStore ставит NOW=2026-11-09.
    entries: [{ kind: 'answer', title: 'Память проекта', text: 'память проекта — долговременное хранилище знаний', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: 42', tokensSavedEstimate: 3 } } },
  })
  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('память проекта')],
    turn: 3,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 0, 'L1-ответ не должен звать L2')
  assert.equal(decision.messages.length, 1, 'контекстная инъекция [memory] остаётся в ходе')
  // L1-ответ уходит как assistant-поток, L3 не вызывается.
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let l3Calls = 0
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage('память проекта')] }, () => { l3Calls += 1; return (async function* () {})() })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.match(text, /память проекта/u)
  assert.equal(l3Calls, 0, 'L1-ответ экономит L3')
  const store = openStore({ dbPath: dbDir, namespace })
  t.after(() => store.close())
  const attempt = store.listMetrics({ event: 'route' }).find((row) => row.payload.layer === 'L2-attempt')
  assert.ok(attempt, 'L2-attempt должен быть записан')
  assert.equal(attempt.payload.reason, 'not-attempted', 'не NO_ANSWER: L2 не пытался')
  assert.equal(attempt.payload.parsed_status, 'NOT_ATTEMPTED')
  assert.equal(attempt.payload.raw, '')
  const debug = store.listMetrics({ event: 'L2-debug' }).at(-1)
  assert.ok(debug, 'L2-debug должен быть записан')
  assert.equal(debug.payload.attempted, false, 'debug должен явно говорить, что L2 не вызывали')
  assert.equal(debug.payload.layer, 'L1')
  assert.equal(debug.payload.reason, 'l1-answer')
  assert.equal(debug.payload.chunk_count, 0)
  assert.deepEqual(debug.payload.finish, [])
  assert.match(debug.payload.run_result, /"layer":"L1"/u, 'run_result фиксирует L1-ответ каскада')
})

test('cascade: контекстная инъекция без ответа → L2 вызывается, инъекция остаётся, L3 не вызван', async (t) => {
  // 075: [memory]-блок — контекст, а не L1-ответ. Раньше cascade вообще не
  // запускался при result.block !== null; теперь L2 обязан вызываться.
  let calls = 0
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: 42', tokensSavedEstimate: 4 } } },
  })
  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('память проекта')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 1, 'L2 должен вызываться при контекстной инъекции без готового ответа')
  assert.equal(decision.messages.length, 1, 'инъекция [memory] остаётся в ходе')
  assert.match(decision.messages[0].content[0].text, /^\[memory\] /u)
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let l3Calls = 0
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage('память проекта')] }, () => { l3Calls += 1; return (async function* () {})() })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, '42')
  assert.equal(l3Calls, 0, 'L2 ANSWER не должен пускать ход в L3')
  const store = openStore({ dbPath: dbDir, namespace })
  t.after(() => store.close())
  const attempt = store.listMetrics({ event: 'route' }).find((row) => row.payload.layer === 'L2-attempt')
  assert.equal(attempt.payload.reason, 'answer')
  assert.equal(attempt.payload.parsed_status, 'ANSWER')
})

test('cascade: пустая память → L2 вызывается; NO_ANSWER/ошибка → host L3', async (t) => {
  for (const l2 of [() => 'NO_ANSWER', () => { throw new Error('down') }]) {
    let calls = 0
    const { ctx, listener, dbDir } = setupHook(t, {
      entries: [],
      config: { cascade: { enabled: true } },
      cascadeProviders: { l2: () => { calls += 1; return l2() } },
    })
    const decision = await runHook(listener, {
      agent: mockAgent({ cwd: dbDir }),
      messages: [userMessage('вопрос без памяти')],
      turn: 5,
      step: 1,
      signal: { aborted: false },
    })
    assert.equal(calls, 1, 'L2 должен вызываться при пустой памяти')
    assert.equal(decision.messages.length, 0, 'инъекции нет — сообщений нет')
    // L2 не ответил: ход отдан host L3 (next вызывается).
    const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
    let l3Calls = 0
    for await (const chunk of stream.handler({ messages: [userMessage('вопрос без памяти')] }, () => { l3Calls += 1; return (async function* () {})() })) {
      assert.ok(chunk)
    }
    assert.equal(l3Calls, 1, 'без L2-ответа ход идёт в L3')
  }
})

test('L1-инъекция содержит verified-ответ → L2 не вызывается (077)', async (t) => {
  // Живой 21:44: запрос длиннее сохранённого заголовка answer (write-back
  // усекает заголовок), поэтому Q&A-канал обязан сравнивать и в обратную
  // сторону. Ответ уже в L1 — L2 не нужен.
  const longPrompt = 'Ответь коротко на вопрос: сколько будет 1234 × 5678? Не используй инструменты, не читай файлы; ответь одним числом.'
  const title = `${longPrompt.slice(0, 60)}…`
  let l2Calls = 0
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    entries: [{ kind: 'answer', title, text: '7006652', status: 'verified', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: () => { l2Calls += 1; return { answer: 'ANSWER: 7006652', tokensSavedEstimate: 5 } } },
  })
  const question = `${longPrompt} You are an agent.`
  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(l2Calls, 0, 'verified-ответ уже в L1 — L2 лишний')
  assert.equal(decision.messages.length, 1, 'инъекция [memory] с ответом')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let l3Calls = 0
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { l3Calls += 1; return (async function* () {})() })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text.trim(), '7006652', 'ответ L1 уходит в ход')
  assert.equal(l3Calls, 0, 'L1-ответ экономит L3')
  const store = openStore({ dbPath: dbDir, namespace })
  t.after(() => store.close())
  const attempt = store.listMetrics({ event: 'route' }).find((row) => row.payload.layer === 'L2-attempt')
  assert.equal(attempt.payload.reason, 'not-attempted')
  assert.equal(attempt.payload.parsed_status, 'NOT_ATTEMPTED')
})

test('составной запрос с известным вопросом в середине → L1-ответ не глушит L2 (077)', async (t) => {
  // Ревью 077: обратное сравнение Q&A-канала — только префикс. Иначе
  // «напомни: <вопрос> и ещё <задача>» получал неполный ответ из L1 без L2/L3.
  let calls = 0
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [
      { kind: 'answer', title: 'сколько будет 2+2?', text: '4', createdAt: Date.now(), updatedAt: Date.now() },
      // 081: answer с другими числами в числовой контекст не подмешивается;
      // контекст даёт обычная запись (не answer).
      { title: 'Шпаргалка', text: 'посчитай 10*10 и сколько будет 2+2 — примеры', sourcePath: 'docs/cheatsheet.md', createdAt: Date.now(), updatedAt: Date.now() },
    ],
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
  })
  const question = 'напомни: сколько будет 2+2? и ещё посчитай 10*10'
  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 1, 'составной запрос должен уходить в L2, а не в чужой L1-ответ')
  assert.equal(decision.messages.length, 1, 'контекстная инъекция [memory] остаётся')
  assert.match(decision.messages[0].content[0].text, /^\[memory\] /u)
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => (async function* () {})())) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text.trim(), 'via-L2')
})

test('L1 не отдаёт чужой verified-ответ по общим словам: 47×19 → не 7006652 (080)', async (t) => {
  // Живой false-positive: trigram-фолбэк searchMemory находил answer 1473
  // («1234 × 5678» → 7006652) на вопрос «сколько будет 47 × 19?» по общим
  // словам «сколько будет» и отдавал его как уверенный L1-ответ.
  let calls = 0
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [{ kind: 'answer', title: 'сколько будет 1234 × 5678?', text: '7006652', status: 'verified', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: 893', tokensSavedEstimate: 5 } } },
  })
  const question = 'сколько будет 47 × 19?'
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 1, 'чужой verified-ответ не L1-ответ — ход должен уйти в L2')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  let l3Calls = 0
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { l3Calls += 1; return (async function* () {})() })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, '893', 'ответ L2 (893), а не чужой 7006652')
  assert.equal(l3Calls, 0, 'L2 ответил — L3 не нужен')
})

test('084: L1-ответ → economy без облачных вызовов; local L2 отвечает без L3', async (t) => {
  let calls = 0
  const { listener, dbDir } = setupHook(t, {
    entries: [{ kind: 'answer', class: 'cards', title: 'сколько будет 47 × 19?', text: '893', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true, preset: 'triage-local' }, cloud_budget: { enabled: true, max_calls: 5 } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
  })
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('сколько будет 47 × 19?')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 0, 'L1-ответ не вызывает L2')
  const store = openStore({ dbPath: dbDir, namespace: 'demo' })
  t.after(() => store.close())
  const economy = memoryStats(store).economy
  assert.equal(economy.turns, 1)
  assert.equal(economy.l1_answer_turns, 1)
  assert.equal(economy.l1_answer_share, 1)
  assert.equal(economy.cloud_calls, 0)
  assert.equal(economy.cloud_calls_avoided, 1)
  assert.equal(economy.cloud_tokens, 0)
})

test('084: локальный L2 (triage-local) → ответ без облака, economy local_l2_share', async (t) => {
  let calls = 0
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [{ title: 'Заметка', text: 'заметка про память проекта', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true, preset: 'triage-local' }, cloud_budget: { enabled: true, max_calls: 5 } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: локальный ответ', tokensSavedEstimate: 3 } } },
  })
  const question = 'вопрос без памяти про что-то'
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 1)
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, 'локальный ответ')
  const store = openStore({ dbPath: dbDir, namespace: 'demo' })
  t.after(() => store.close())
  const economy = memoryStats(store).economy
  assert.equal(economy.local_l2_turns, 1)
  assert.equal(economy.local_l2_share, 1)
  assert.equal(economy.cloud_calls_avoided, 1)
  assert.equal(economy.cloud_calls, 0)
})

test('084 (ревью): исчерпанный облачный бюджет не мешает L1-ответу; без L1 — деградация', async (t) => {
  // Блокер ревью: при облачном пресете triage и исчерпанном бюджете L1-ответ
  // (verified answer) обязан отдаваться — бюджет ограничивает только облако.
  let calls = 0
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [{ kind: 'answer', class: 'cards', title: 'сколько будет 47 × 19?', text: '893', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true, preset: 'triage' }, cloud_budget: { enabled: true, max_calls: 1 } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
  })
  // Бюджет уже израсходован: 1 облачный вызов за окно.
  const seedBudget = openStore({ dbPath: dbDir, namespace: 'demo' })
  seedBudget.recordMetric('economy', { namespace: 'demo', cloud_calls: 1 })
  seedBudget.close()

  const question = 'сколько будет 47 × 19?'
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 0, 'L1-ответ не вызывает облачный L2')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, '893', 'L1-ответ отдаётся и при исчерпанном бюджете')
  let store = openStore({ dbPath: dbDir, namespace: 'demo' })
  let economy = memoryStats(store).economy
  // seed-событие «бюджет израсходован» считается как предыдущий ход (turns 1,
  // cloud_calls 1); текущий L1-ход добавил turns +1, avoided +1, cloud_calls +0.
  assert.equal(economy.turns, 2)
  assert.equal(economy.l1_answer_turns, 1)
  assert.equal(economy.cloud_calls, 1)
  assert.equal(economy.cloud_calls_avoided, 1)
  assert.equal(economy.budget_degraded, 0)
  store.close()

  // Второй ход: L1-ответа нет → бюджет исчерпан → деградация (как раньше).
  const question2 = 'вопрос без памяти про что-то'
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question2)],
    turn: 2,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 0, 'облачный L2 при исчерпанном бюджете не вызывается')
  let text2 = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question2)] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text2 += chunk.text
  }
  assert.match(text2, /бюджет/u)
  store = openStore({ dbPath: dbDir, namespace: 'demo' })
  t.after(() => store.close())
  economy = memoryStats(store).economy
  assert.equal(economy.turns, 3)
  assert.equal(economy.cloud_calls, 1, 'деградация не тратит облако')
  assert.equal(economy.budget_degraded, 1)
})

/** Тестовая guard-модель: принимает всё, кроме кодовых ответов (086). */
function writeTestGuardModel(dir) {
  const coef = new Array(GUARD_FEATURE_NAMES.length).fill(0)
  coef[GUARD_FEATURE_NAMES.indexOf('answer_code')] = -10
  const model = {
    kind: 'retrieval-guard',
    version: 1,
    features: [...GUARD_FEATURE_NAMES],
    mean: new Array(GUARD_FEATURE_NAMES.length).fill(0),
    scale: new Array(GUARD_FEATURE_NAMES.length).fill(1),
    coef,
    intercept: 5,
    threshold: 0.5,
    meta: {},
  }
  const path = join(dir, 'guard.json')
  writeFileSync(path, JSON.stringify(model), 'utf8')
  return path
}

test('086: guard отклоняет кодовый semantic-кандидат и берёт следующий verified-ответ (L1)', async (t) => {
  let calls = 0
  const guardPath = writeTestGuardModel(tempDir(t))
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [
      { kind: 'answer', class: 'cards', title: 'Напиши простой Python-скрипт для CSV', text: '```python\nprint(sum([1, 2]))\n```', createdAt: Date.now(), updatedAt: Date.now() },
      { kind: 'answer', class: 'cards', title: 'Сколько будет 47 × 19?', text: '893', createdAt: Date.now(), updatedAt: Date.now() },
    ],
    config: { cascade: { enabled: true, semantic_answers: true, semantic_threshold: 0.5, semantic_guard: guardPath } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
    // канал отдаёт сначала кодовый ответ (id=1), затем обычный (id=2)
    channels: [{ name: 'embeddings', semantic: true, search: () => [{ id: 1, score: 0.99 }, { id: 2, score: 0.95 }] }],
  })
  const question = 'сколько будет 47 × 19?'
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 0, 'guard пропустил обычный ответ — L2 не вызывается')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, '893', 'guard отклонил кодовый кандидат, L1-ответ — обычный verified-ответ')
})

test('086: guard отклонил все semantic-кандидаты → ход идёт в L2 (без молчаливого L1)', async (t) => {
  let calls = 0
  const guardPath = writeTestGuardModel(tempDir(t))
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [{ kind: 'answer', class: 'cards', title: 'Напиши простой Python-скрипт для CSV', text: '```python\nprint(1)\n```', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true, semantic_answers: true, semantic_threshold: 0.5, semantic_guard: guardPath } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
    channels: [{ name: 'embeddings', semantic: true, search: () => [{ id: 1, score: 0.99 }] }],
  })
  const question = 'напиши скрипт для CSV'
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 1, 'guard не пропустил кодовый ответ — решение за L2')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, 'via-L2', 'semantic-L1 не отдан — ответ L2')
})

test('086: путь к guard задан, но модель не читается → fail-closed (semantic-L1 не отдаётся)', async (t) => {
  let calls = 0
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [{ kind: 'answer', class: 'cards', title: 'Сколько будет 47 × 19?', text: '893', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true, semantic_answers: true, semantic_threshold: 0.5, semantic_guard: join(tempDir(t), 'missing-guard.json') } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
    channels: [{ name: 'embeddings', semantic: true, search: () => [{ id: 1, score: 0.99 }] }],
  })
  const question = 'вопрос без точного заголовка'
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 1, 'без загруженной guard-модели semantic-L1 не отдаётся')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, 'via-L2')
})

test('082+084: semantic-L1 с флагом отдаётся и при исчерпанном бюджете; с флагом off — деградация', async (t) => {
  // Интеграция после merge 082/083/084: ранний L1-путь должен работать с async
  // answerOnlySearch (082) и semantic_answers (по умолчанию false), а бюджет
  // облака не должен мешать ни exact-, ни semantic-L1-ответу.
  const legalTitle = 'по какой статье будет проводиться следственное мероприятие, если человек убил другого человека?'
  for (const item of [
    { label: 'semantic_answers on', semanticAnswers: true, expectL1: true },
    { label: 'semantic_answers off (default)', semanticAnswers: false, expectL1: false },
  ]) {
    let calls = 0
    const seenArgs = []
    const { ctx, listener, dbDir } = setupHook(t, {
      entries: [{ kind: 'answer', class: 'cards', title: legalTitle, text: 'статья 105 УК РФ (убийство)', createdAt: Date.now(), updatedAt: Date.now() }],
      config: {
        cascade: { enabled: true, preset: 'triage', ...(item.semanticAnswers ? { semantic_answers: true, semantic_threshold: 0.8 } : {}) },
        cloud_budget: { enabled: true, max_calls: 1 },
      },
      cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
      channels: [{ name: 'embeddings', semantic: true, search: (input) => { seenArgs.push(input); return [{ id: 1, score: 0.91 }] } }],
    })
    // Бюджет уже израсходован.
    const seed = openStore({ dbPath: dbDir, namespace: 'demo' })
    seed.recordMetric('economy', { namespace: 'demo', cloud_calls: 1 })
    seed.close()
    const question = 'а вот если сосед зашел в дом к соседу и убил его, что ждет убийцу?'
    await runHook(listener, {
      agent: mockAgent({ cwd: dbDir }),
      messages: [userMessage(question)],
      turn: 1,
      step: 1,
      signal: { aborted: false },
    })
    assert.equal(calls, 0, `${item.label}: облачный L2 при исчерпанном бюджете не вызывается`)
    const stream = ctx.listeners.find((entry) => entry.event === 'llm/stream')
    let text = ''
    for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    if (item.expectL1) {
      assert.equal(text, 'статья 105 УК РФ (убийство)', 'semantic-L1 отдаётся до бюджетного гейта (082+084)')
      const store = openStore({ dbPath: dbDir, namespace: 'demo' })
      t.after(() => store.close())
      const economy = memoryStats(store).economy
      assert.equal(economy.l1_answer_turns, 1)
      assert.equal(economy.budget_degraded, 0, 'L1-ответ не деградация')
      const semanticCall = seenArgs.find((args) => Array.isArray(args?.kinds))
      assert.ok(semanticCall, 'semantic-поиск получил kinds (082+083)')
      assert.deepEqual(semanticCall.kinds, ['answer'])
      assert.equal(semanticCall.status, 'verified')
    } else {
      assert.match(text, /бюджет/u, 'без L1-ответа (semantic off) — бюджетная деградация')
    }
  }
})

test('084: локальный L2 NO_ANSWER → облачный L3 (1 cloud call); при исчерпании бюджета — деградация без L3', async (t) => {
  let calls = 0
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [{ title: 'Заметка', text: 'заметка про память проекта', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true, preset: 'triage-local' }, cloud_budget: { enabled: true, max_calls: 1 } },
    cascadeProviders: { l2: () => { calls += 1; return 'NO_ANSWER' } },
  })
  const ask = (turn) => runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(`вопрос без памяти ${turn}`)],
    turn,
    step: 1,
    signal: { aborted: false },
  })
  await ask(1)
  let store = openStore({ dbPath: dbDir, namespace: 'demo' })
  let economy = memoryStats(store).economy
  assert.equal(economy.turns, 1)
  assert.equal(economy.local_l2_turns, 1)
  assert.equal(economy.cloud_calls, 1, 'L2 локальный (0) + L3 облачный (1)')
  assert.equal(economy.cloud_calls_avoided, 0)
  assert.equal(economy.budget_degraded, 0)
  store.close()

  const second = await ask(2)
  // Бюджет исчерпан: локальный L2 ещё раз попробован (он бесплатный), L3 — нет.
  assert.equal(calls, 2)
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage('вопрос без памяти 2')] }, () => { throw new Error('L3 не должен вызываться при исчерпанном бюджете') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.match(text, /бюджет/u)
  store = openStore({ dbPath: dbDir, namespace: 'demo' })
  t.after(() => store.close())
  economy = memoryStats(store).economy
  assert.equal(economy.turns, 2)
  assert.equal(economy.cloud_calls, 1, 'второй ход не потратил облако')
  assert.equal(economy.budget_exhausted, 1)
  assert.equal(economy.budget_degraded, 1)
})

test('084: облачный L2 и исчерпанный бюджет → L2 не вызывается, явная деградация', async (t) => {
  let calls = 0
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [{ title: 'Заметка', text: 'заметка про память проекта', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true, preset: 'triage' }, cloud_budget: { enabled: true, max_calls: 2 } },
    cascadeProviders: { l2: () => { calls += 1; return 'NO_ANSWER' } },
  })
  const ask = () => runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('вопрос без памяти')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  await ask()
  assert.equal(calls, 1)
  // turn 1: облачный L2 (1) + облачный L3 (1) = 2 вызова, бюджет исчерпан.
  const store1 = openStore({ dbPath: dbDir, namespace: 'demo' })
  const economy1 = memoryStats(store1).economy
  store1.close()
  assert.equal(economy1.cloud_calls, 2, 'облачный L2 + облачный L3')
  await ask()
  assert.equal(calls, 1, 'облачный L2 при исчерпанном бюджете не вызывается')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage('вопрос без памяти')] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.match(text, /бюджет/u)
  const store = openStore({ dbPath: dbDir, namespace: 'demo' })
  t.after(() => store.close())
  const economy = memoryStats(store).economy
  assert.equal(economy.cloud_calls, 2, 'второй ход не потратил облако')
  assert.equal(economy.budget_degraded, 1)
  assert.equal(economy.local_l2_turns, 0, 'облачный L2 не считается локальным')
})

test('084: бюджет облака работает и без каскада (L1-инъекция → host L3 → деградация)', async (t) => {
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [{ title: 'Заметка', text: 'заметка про память проекта и облако', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cloud_budget: { enabled: true, max_calls: 1 } },
  })
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('заметка про память проекта и облако')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  // Первый ход: бюджет 1 → host L3 разрешён (pendingHostL3 не проверяем — он внутренний).
  let store = openStore({ dbPath: dbDir, namespace: 'demo' })
  let economy = memoryStats(store).economy
  assert.equal(economy.turns, 1)
  assert.equal(economy.cloud_calls, 1)
  assert.equal(economy.budget_degraded, 0)
  store.close()
  const second = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('заметка про память проекта и облако')],
    turn: 2,
    step: 1,
    signal: { aborted: false },
  })
  // Второй ход: бюджет исчерпан → ответ-деградация, не host L3.
  assert.ok(Array.isArray(second.messages))
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage('заметка про память проекта и облако')] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.match(text, /бюджет/u)
  store = openStore({ dbPath: dbDir, namespace: 'demo' })
  t.after(() => store.close())
  economy = memoryStats(store).economy
  assert.equal(economy.cloud_calls, 1)
  assert.equal(economy.budget_degraded, 1)
})

test('L1-ответ: просроченный verified-answer не отдаётся (TTL), свежий — отдаётся (080)', async (t) => {
  const DAY_MS = 24 * 60 * 60 * 1_000
  for (const item of [
    { label: 'expired', createdAt: Date.now() - 60 * DAY_MS, expectL1: false },
    { label: 'fresh', createdAt: Date.now(), expectL1: true },
  ]) {
    let calls = 0
    const { listener, dbDir } = setupHook(t, {
      entries: [{ kind: 'answer', class: 'cards', title: 'сколько будет 47 × 19?', text: '893', status: 'verified', createdAt: item.createdAt, updatedAt: item.createdAt }],
      config: { cascade: { enabled: true } },
      cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
    })
    await runHook(listener, {
      agent: mockAgent({ cwd: dbDir }),
      messages: [userMessage('сколько будет 47 × 19?')],
      turn: 1,
      step: 1,
      signal: { aborted: false },
    })
    if (item.expectL1) assert.equal(calls, 0, `${item.label}: свежий ответ должен отдаваться из L1`)
    else assert.equal(calls, 1, `${item.label}: просроченный (TTL cards 21 д) ответ — не L1, ход идёт в L2`)
  }
})

test('semantic L1-ответ: юридический парафраз берёт verified-ответ, L2 not-attempted (082)', async (t) => {
  let calls = 0
  const legalTitle = 'по какой статье будет проводиться следственное мероприятие, если человек убил другого человека?'
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [
      { kind: 'answer', class: 'cards', title: legalTitle, text: 'статья 105 УК РФ (убийство)', createdAt: Date.now(), updatedAt: Date.now() },
      { title: 'Заметка', text: 'прочее про память проекта и инструменты', createdAt: Date.now(), updatedAt: Date.now() },
    ],
    config: { cascade: { enabled: true, semantic_answers: true, semantic_threshold: 0.8 } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
    // semantic-канал (эмбеддинги) уверен: косинус 0.91 ≥ 0.8
    channels: [{ name: 'embeddings', semantic: true, search: () => [{ id: 1, score: 0.91 }] }],
  })
  const question = 'а вот если сосед зашел в дом к соседу и убил его, что ждет убийцу?'
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 0, 'semantic-канал выше порога — L2 не вызывается')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, 'статья 105 УК РФ (убийство)')
  const store = openStore({ dbPath: dbDir, namespace: 'demo' })
  t.after(() => store.close())
  const attempt = store.listMetrics({ event: 'route' }).find((row) => row.payload.layer === 'L2-attempt')
  assert.equal(attempt.payload.reason, 'not-attempted')
})

test('safe-by-default: без флага semantic_answers semantic-хит не L1-ответ, а кандидат в L2 (082)', async (t) => {
  let calls = 0
  const seen = []
  const legalTitle = 'по какой статье будет проводиться следственное мероприятие, если человек убил другого человека?'
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [{ kind: 'answer', class: 'cards', title: legalTitle, text: 'статья 105 УК РФ (убийство)', createdAt: Date.now(), updatedAt: Date.now() }],
    // Флаг semantic_answers НЕ включён — даже канал с косинусом 0.99 не даёт молчаливый L1-ответ.
    config: { cascade: { enabled: true, semantic_threshold: 0.8 } },
    cascadeProviders: { l2: (input) => { calls += 1; seen.push(input); return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
    channels: [{ name: 'embeddings', semantic: true, search: () => [{ id: 1, score: 0.99 }] }],
  })
  const question = 'если человек жестоко убил другого, что ему грозит?'
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 1, 'по умолчанию semantic-хит идёт в L2, а не в L1-ответ')
  assert.match(String(seen[0]?.hint ?? ''), /статья 105 УК РФ/u, 'кандидат передан L2 как hint')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, 'via-L2', 'ответ даёт L2, а не молчаливый semantic-L1')
  const store = openStore({ dbPath: dbDir, namespace: 'demo' })
  t.after(() => store.close())
  const attempt = store.listMetrics({ event: 'route' }).find((row) => row.payload.layer === 'L2-attempt')
  assert.notEqual(attempt.payload.reason, 'not-attempted')
})

test('semantic-поиск передаёт каналу kinds/status/limit (recall verified-answer, 082/083)', async (t) => {
  const seenArgs = []
  const legalTitle = 'по какой статье будет проводиться следственное мероприятие, если человек убил другого человека?'
  const { listener, dbDir } = setupHook(t, {
    entries: [{ kind: 'answer', class: 'cards', title: legalTitle, text: 'статья 105 УК РФ (убийство)', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true, semantic_answers: true, semantic_threshold: 0.8 } },
    cascadeProviders: { l2: () => ({ answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 }) },
    channels: [{ name: 'embeddings', semantic: true, search: (input) => { seenArgs.push(input); return [{ id: 1, score: 0.93 }] } }],
  })
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('если человек жестоко убил другого, что ему грозит?')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  // Канал вызывается и инъекцией, и semantic-поиском; у semantic-ветки есть kinds/status.
  const semanticCall = seenArgs.find((args) => Array.isArray(args?.kinds))
  assert.ok(semanticCall, 'semantic-поиск должен передавать kinds')
  assert.deepEqual(semanticCall.kinds, ['answer'])
  assert.equal(semanticCall.status, 'verified')
  assert.ok(Number(semanticCall.limit) >= 20, 'limit шире, чем top-10')
})

test('semantic-канал подключается после регистрации хука (embeddings-бандл монтируется позже) (082)', async (t) => {
  let calls = 0
  const channels = []
  const legalTitle = 'по какой статье будет проводиться следственное мероприятие, если человек убил другого человека?'
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [{ kind: 'answer', class: 'cards', title: legalTitle, text: 'статья 105 УК РФ (убийство)', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true, semantic_answers: true, semantic_threshold: 0.8 } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
    channels,
  })
  // Канал эмбеддингов появляется позже (порядок apply: dsh-memory → embeddings).
  channels.push({ name: 'embeddings', semantic: true, search: () => [{ id: 1, score: 0.93 }] })
  const question = 'если человек жестоко убил другого, что ему грозит?'
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 0, 'канал, добавленный после хука, должен учитываться')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, 'статья 105 УК РФ (убийство)')
})

test('semantic-канал ниже порога / не answer / чужие числа / просрочен / флаг lexical → L2 (082)', async (t) => {
  const legalTitle = 'по какой статье будет проводиться следственное мероприятие, если человек убил другого человека?'
  const mathTitle = 'сколько будет 1234 × 5678?'
  const cases = [
    {
      label: 'score ниже порога 0.79',
      entries: [{ kind: 'answer', class: 'cards', title: legalTitle, text: 'статья 105 УК РФ (убийство)' }],
      channels: [{ name: 'embeddings', semantic: true, search: () => [{ id: 1, score: 0.79 }] }],
      question: 'если человек жестоко убил другого, что ему грозит?',
    },
    {
      label: 'хит указывает на doc, а не answer',
      entries: [
        { kind: 'answer', class: 'cards', title: legalTitle, text: 'статья 105 УК РФ (убийство)' },
        { kind: 'doc', title: 'Документ', text: 'документ про память проекта', status: 'verified' },
      ],
      channels: [{ name: 'embeddings', semantic: true, search: () => [{ id: 2, score: 0.95 }] }],
      question: 'если человек жестоко убил другого, что ему грозит?',
    },
    {
      label: 'чужие числа при 47×19 (080)',
      entries: [{ kind: 'answer', class: 'cards', title: mathTitle, text: '7006652' }],
      channels: [{ name: 'embeddings', semantic: true, search: () => [{ id: 1, score: 0.99 }] }],
      question: 'сколько будет 47 × 19?',
    },
    {
      label: 'просроченный answer (TTL cards 21 д)',
      entries: [{ kind: 'answer', class: 'cards', title: legalTitle, text: 'статья 105 УК РФ (убийство)', createdAt: Date.now() - 60 * 24 * 60 * 60 * 1_000, updatedAt: Date.now() - 60 * 24 * 60 * 60 * 1_000 }],
      channels: [{ name: 'embeddings', semantic: true, search: () => [{ id: 1, score: 0.99 }] }],
      question: 'если человек жестоко убил другого, что ему грозит?',
    },
    {
      label: 'лексический канал semantic:false',
      entries: [{ kind: 'answer', class: 'cards', title: legalTitle, text: 'статья 105 УК РФ (убийство)' }],
      channels: [{ name: 'embeddings', semantic: false, search: () => [{ id: 1, score: 0.99 }] }],
      question: 'если человек жестоко убил другого, что ему грозит?',
    },
    {
      label: 'semantic-канал упал',
      entries: [{ kind: 'answer', class: 'cards', title: legalTitle, text: 'статья 105 УК РФ (убийство)' }],
      channels: [{ name: 'embeddings', semantic: true, search: () => { throw new Error('embedding endpoint недоступен') } }],
      question: 'если человек жестоко убил другого, что ему грозит?',
    },
  ]
  for (const item of cases) {
    let calls = 0
    const { listener, dbDir } = setupHook(t, {
      entries: item.entries.map((entry) => ({ createdAt: Date.now(), updatedAt: Date.now(), ...entry })),
      config: { cascade: { enabled: true, semantic_answers: true, semantic_threshold: 0.8 } },
      cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
      channels: item.channels,
    })
    await runHook(listener, {
      agent: mockAgent({ cwd: dbDir }),
      messages: [userMessage(item.question)],
      turn: 1,
      step: 1,
      signal: { aborted: false },
    })
    assert.equal(calls, 1, `${item.label}: L1-ответа быть не должно — ход в L2`)
  }
})

test('без semantic-канала 082 не меняет поведение: парафраз идёт в L2 с кандидатом (082/078)', async (t) => {
  let calls = 0
  const legalTitle = 'по какой статье будет проводиться следственное мероприятие, если человек убил другого человека?'
  const { listener, dbDir } = setupHook(t, {
    entries: [{ kind: 'answer', class: 'cards', title: legalTitle, text: 'статья 105 УК РФ (убийство)', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
  })
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('если человек жестоко убил другого, что ему грозит?')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 1, 'без embeddings-канала L1-ответ на парафраз не выдаётся')
})

test('числовой парафраз: кандидат в L2 — 1624 (893), а не скрипт 1542 (081)', async (t) => {
  const seen = []
  const { listener, dbDir } = setupHook(t, {
    entries: [
      { kind: 'answer', class: 'cards', title: 'Ответь коротко на вопрос: сколько будет 47 × 19? Не используй инструменты, не читай файлы', text: '893', createdAt: Date.now(), updatedAt: Date.now() },
      { kind: 'answer', class: 'cards', title: 'Напиши простой Python-скрипт, который читает CSV-файл с колонкой amount и печатает сумму значений', text: '```python\nimport csv\n```', createdAt: Date.now(), updatedAt: Date.now() },
    ],
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: (input) => { seen.push(input); return { answer: 'ANSWER: 893', tokensSavedEstimate: 2 } } },
  })
  const ask = (question, turn) => runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn,
    step: 1,
    signal: { aborted: false },
  })

  await ask('Чему равно произведение 47 и 19?', 1)
  assert.equal(seen.length, 1)
  assert.match(String(seen[0]?.hint ?? ''), /^893$/u, 'кандидат — verified-ответ 1624 (893)')
  assert.ok(!String(seen[0]?.hint ?? '').includes('import csv'), 'скрипт 1542 не кандидат для арифметики')

  await ask('46 × 19', 2)
  assert.equal(seen.length, 2, '46×19 тоже идёт в L2')
  assert.equal(String(seen[1]?.hint ?? ''), '', 'для 46×19 кандидата 893 нет')
  assert.ok(!String(seen[1]?.hint ?? '').includes('import csv'))
})

test('088: L1-ответ не переиспользует ответ при другом операторе (47+19 ≠ 47×19, 2+2 ≠ 15×15)', async (t) => {
  const cases = [
    { question: 'Сколько будет 47 + 19?', expect: '66' },
    { question: 'Сколько будет 47 × 19?', expect: '893' },
    { question: 'Сколько будет 47 − 19?', expect: '28' },
    { question: '47 + 19', expect: '66' },
    { question: '2 + 2?', expect: '4' },
    { question: 'Сколько будет 15 × 15?', expect: '225' },
    { question: 'Сколько будет 47 / 19?', expect: 'via-L2' },
    { question: 'Сколько будет 19 − 47?', expect: 'via-L2' },
    { question: 'Сколько будет 15 + 15?', expect: 'via-L2' },
    { question: 'Сколько будет 2 × 2?', expect: 'via-L2' },
  ]
  for (const item of cases) {
    let calls = 0
    const { ctx, listener, dbDir } = setupHook(t, {
      entries: [
        { kind: 'answer', class: 'cards', title: 'Сколько будет 47 × 19?', text: '893', createdAt: Date.now(), updatedAt: Date.now() },
        { kind: 'answer', class: 'cards', title: 'Сколько будет 47 + 19?', text: '66', createdAt: Date.now(), updatedAt: Date.now() },
        { kind: 'answer', class: 'cards', title: 'Сколько будет 47 − 19?', text: '28', createdAt: Date.now(), updatedAt: Date.now() },
        { kind: 'answer', class: 'cards', title: 'Сколько будет 2 + 2?', text: '4', createdAt: Date.now(), updatedAt: Date.now() },
        { kind: 'answer', class: 'cards', title: 'Сколько будет 15 × 15?', text: '225', createdAt: Date.now(), updatedAt: Date.now() },
      ],
      config: { cascade: { enabled: true } },
      cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
    })
    await runHook(listener, {
      agent: mockAgent({ cwd: dbDir }),
      messages: [userMessage(item.question)],
      turn: 1,
      step: 1,
      signal: { aborted: false },
    })
    const stream = ctx.listeners.find((entry) => entry.event === 'llm/stream')
    let text = ''
    for await (const chunk of stream.handler({ messages: [userMessage(item.question)] }, () => { throw new Error('L3 не должен вызываться') })) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    assert.equal(text, item.expect, `${item.question}: ожидается ${item.expect}`)
    if (item.expect === 'via-L2') assert.equal(calls, 1, `${item.question}: должен быть L2`)
    else assert.equal(calls, 0, `${item.question}: L1-ответ — L2 не нужен`)
  }
})

test('088: точный Q&A-канал не отдаёт ответ, если в заголовке другой оператор', async (t) => {
  // Заголовок содержит и «47 × 19», и «47 + 19»; запрос «47 + 19» — подстрока
  // заголовка (077), но оператор запроса не совпадает со всеми операциями
  // заголовка → не L1-ответ (иначе 893 ушло бы на сложение).
  let calls = 0
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [{ kind: 'answer', class: 'cards', title: 'Сколько будет 47 × 19? или 47 + 19?', text: '893', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
  })
  const question = '47 + 19'
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 1, 'операторный конфликт — ход идёт в L2')
  const stream = ctx.listeners.find((entry) => entry.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, 'via-L2', '893 не отдан на «47 + 19»')
})

test('088/081: оператор учитывается в hint для L2 (сумма → 66, произведение → 893, 47/19 → без кандидата)', async (t) => {
  const seen = []
  const { listener, dbDir } = setupHook(t, {
    entries: [
      { kind: 'answer', class: 'cards', title: 'Ответь коротко на вопрос: сколько будет 47 × 19? Не используй инструменты, не читай файлы', text: '893', createdAt: Date.now(), updatedAt: Date.now() },
      { kind: 'answer', class: 'cards', title: 'Сколько будет 47 + 19?', text: '66', createdAt: Date.now(), updatedAt: Date.now() },
      { kind: 'answer', class: 'cards', title: 'Сколько будет 47 − 19?', text: '28', createdAt: Date.now(), updatedAt: Date.now() },
    ],
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: (input) => { seen.push(input); return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 2 } } },
  })
  const ask = (question, turn) => runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn,
    step: 1,
    signal: { aborted: false },
  })
  await ask('Чему равна сумма 47 и 19?', 1)
  assert.equal(String(seen[0]?.hint ?? ''), '66', 'сумма → кандидат 66')
  await ask('Чему равна разность 47 и 19?', 2)
  assert.equal(String(seen[1]?.hint ?? ''), '28', 'разность → кандидат 28')
  await ask('Чему равна разность 19 и 47?', 3)
  assert.equal(String(seen[2]?.hint ?? ''), '', '19−47 ≠ 47−19 — кандидата нет')
  await ask('Чему равно произведение 47 и 19?', 4)
  assert.equal(String(seen[3]?.hint ?? ''), '893', 'произведение → кандидат 893')
  await ask('сколько будет 47 / 19?', 5)
  assert.equal(String(seen[4]?.hint ?? ''), '', '47/19 — кандидата 893 нет')
  await ask('46 × 19', 6)
  assert.equal(String(seen[5]?.hint ?? ''), '', '46×19 — кандидата нет')
})

test('090: голый список симптомов не отвечает на диагностический вопрос (semantic-L1 → L2), «симптомы гастрита» — L1', async (t) => {
  let calls = 0
  const symptoms = 'боль или жжение в верхней части живота, тошнота, рвота, снижение аппетита, вздутие, отрыжка, чувство переполнения после еды, изжога.'
  const legalTitle = 'назови симптомы гастрита'
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    entries: [{ kind: 'answer', class: 'cards', title: legalTitle, text: symptoms, status: 'verified', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true, semantic_answers: true, semantic_threshold: 0.8 } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
    channels: [{ name: 'embeddings', semantic: true, search: () => [{ id: 1, score: 0.99 }] }],
  })
  const ask = async (question, turn) => {
    await runHook(listener, {
      agent: mockAgent({ cwd: dbDir }),
      messages: [userMessage(question)],
      turn,
      step: 1,
      signal: { aborted: false },
    })
    const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
    let text = ''
    for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    return text.trim()
  }
  // 1) «какие симптомы гастрита?» — L1 2114-подобный ответ, как раньше.
  assert.equal(await ask('какие симптомы гастрита?', 1), symptoms)
  assert.equal(calls, 0, 'list-вопрос → L1, L2 не вызывается')
  // 2) Диагностический вопрос с тошнотой и поносом — не список 2114 (нет диареи).
  assert.equal(await ask('а не гастрит ли если есть тошнота и понос?', 2), 'via-L2')
  assert.equal(calls, 1, 'диагностика с отсутствующей сущностью → L2')
  // 3) «может ли это быть гастрит?» — список симптомов без вердикта не ответ.
  assert.equal(await ask('может ли это быть гастрит?', 3), 'via-L2')
  assert.equal(calls, 2, 'диагностика/да-нет без вердикта → L2')
  const store = openStore({ dbPath: dbDir, namespace })
  t.after(() => store.close())
  assert.equal(store.database.prepare('SELECT status FROM entries WHERE title = ?').get(legalTitle).status, 'verified', 'trust-хранение записи не отключается')
  const compat = store.listMetrics({ event: 'answer-compat' })
  const rejected = compat.filter((row) => row.payload.decision === 'rejected')
  assert.ok(rejected.some((row) => row.payload.reason === 'missing-entity' && row.payload.missing.includes('diarrhea')), JSON.stringify(rejected.map((row) => row.payload)))
  assert.ok(rejected.some((row) => row.payload.reason === 'list-answer-for-question'), JSON.stringify(rejected.map((row) => row.payload)))
  assert.ok(compat.some((row) => row.payload.decision === 'accepted' && row.payload.kind === 'list'), 'list-вопрос прошёл compat')
})

test('090: verified-ответ, реально отвечающий на диагностический вопрос (диарея + вердикт), остаётся L1', async (t) => {
  let calls = 0
  const answer = 'Возможно, это гастрит, но тошнота и понос бывают и при других заболеваниях; нужен врач.'
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [{ kind: 'answer', class: 'cards', title: 'Может ли быть гастрит при тошноте и поносе?', text: answer, status: 'verified', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true, semantic_answers: true, semantic_threshold: 0.8 } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
    channels: [{ name: 'embeddings', semantic: true, search: () => [{ id: 1, score: 0.95 }] }],
  })
  const question = 'а не гастрит ли если есть тошнота и понос?'
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 0, 'подходящий verified-ответ отдаётся из semantic-L1')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, answer)
})

test('090: high-risk диагностика — список с диареей, но без вердикта, всё равно L2', async (t) => {
  let calls = 0
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [{ kind: 'answer', class: 'cards', title: 'Симптомы гастрита', text: 'тошнота, понос, рвота, снижение аппетита', status: 'verified', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true, semantic_answers: true, semantic_threshold: 0.8 } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
    channels: [{ name: 'embeddings', semantic: true, search: () => [{ id: 1, score: 0.99 }] }],
  })
  const question = 'а не гастрит ли если есть тошнота и понос?'
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 1, 'high-risk список без вердикта — не L1-ответ')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, 'via-L2')
})

test('090 ДОП: «Кто написал Звёздную ночь?» не получает L1-ответ про Мону Лизу (L2); Mona Lisa → L1', async (t) => {
  let calls = 0
  const monaTitle = 'Кто написал Мону Лизу?'
  const monaAnswer = 'Леонардо да Винчи, 1503–1519.'
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    entries: [{ kind: 'answer', class: 'cards', title: monaTitle, text: monaAnswer, status: 'verified', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true, semantic_answers: true, semantic_threshold: 0.8 } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
    channels: [{ name: 'embeddings', semantic: true, search: () => [{ id: 1, score: 0.95 }] }],
  })
  const ask = async (question, turn) => {
    await runHook(listener, {
      agent: mockAgent({ cwd: dbDir }),
      messages: [userMessage(question)],
      turn,
      step: 1,
      signal: { aborted: false },
    })
    const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
    let text = ''
    for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    return text.trim()
  }
  // 1) «Звёздная ночь» — тот же вопрос-шаблон, другой объект: не L1 «Мона Лиза».
  assert.equal(await ask('Кто написал «Звёздную ночь»?', 1), 'via-L2')
  assert.equal(calls, 1, 'key-entity-missing → L2')
  // 2) Mona Lisa (exact-title) и парафраз «Кто автор «Моны Лизы»?» — L1.
  assert.equal(await ask('Кто написал Мону Лизу?', 2), monaAnswer)
  assert.equal(calls, 1, 'Mona Lisa — L1, L2 не вызывается')
  assert.equal(await ask('Кто автор «Моны Лизы»?', 3), monaAnswer)
  assert.equal(calls, 1, 'парафраз Mona Lisa — L1 по общей сущности')
  const store = openStore({ dbPath: dbDir, namespace })
  t.after(() => store.close())
  const rejected = store.listMetrics({ event: 'answer-compat' }).filter((row) => row.payload.decision === 'rejected')
  const starry = rejected.find((row) => row.payload.kind === 'factual' && row.payload.reason === 'key-entity-missing')
  assert.ok(starry !== undefined, JSON.stringify(rejected.map((row) => row.payload)))
  assert.ok(starry.payload.missing.includes('звёздну') && starry.payload.missing.includes('ноч'), JSON.stringify(starry.payload.missing))
  assert.equal(store.database.prepare('SELECT status FROM entries WHERE title = ?').get(monaTitle).status, 'verified', 'trust-хранение не отключается')
})

test('090 ДОП: definition/factual контроль — фотосинтез → L1, чужая тема (гравитация) → L2', async (t) => {
  let calls = 0
  const title = 'Что такое фотосинтез?'
  const answer = 'Процесс преобразования света в химическую энергию.'
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    entries: [{ kind: 'answer', class: 'cards', title, text: answer, status: 'verified', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true, semantic_answers: true, semantic_threshold: 0.8 } },
    cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
    channels: [{ name: 'embeddings', semantic: true, search: () => [{ id: 1, score: 0.95 }] }],
  })
  const ask = async (question, turn) => {
    await runHook(listener, {
      agent: mockAgent({ cwd: dbDir }),
      messages: [userMessage(question)],
      turn,
      step: 1,
      signal: { aborted: false },
    })
    const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
    let text = ''
    for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    return text.trim()
  }
  assert.equal(await ask('Что такое фотосинтез?', 1), answer, 'exact-title L1')
  assert.equal(calls, 0)
  assert.equal(await ask('Объясни, что такое фотосинтез?', 2), answer, 'semantic-L1 на подходящем кандидате')
  assert.equal(calls, 0, 'L2 не вызывался')
  assert.equal(await ask('Что такое гравитация?', 3), 'via-L2', 'другая тема — не L1 фотосинтеза')
  assert.equal(calls, 1, 'key-entity-missing → L2')
  const store = openStore({ dbPath: dbDir, namespace })
  t.after(() => store.close())
  const rejected = store.listMetrics({ event: 'answer-compat' }).filter((row) => row.payload.decision === 'rejected')
  const wrongDefinition = rejected.find((row) => row.payload.kind === 'definition' && row.payload.reason === 'key-entity-missing')
  assert.ok(wrongDefinition !== undefined, JSON.stringify(rejected.map((row) => row.payload)))
  assert.ok(wrongDefinition.payload.missing.some((entity) => entity.startsWith('гравит')), JSON.stringify(wrongDefinition.payload.missing))
})

test('090: trust_l3 продолжает сохранять L3-ответ verified, но semantic-compat не отдаёт его на диагностический вопрос', async (t) => {
  let l2Calls = 0
  let l2Mode = 'NO_ANSWER'
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    entries: [],
    config: { cascade: { enabled: true, semantic_answers: true, semantic_threshold: 0.8 }, consolidation: { trust_l3: true }, retention: { autowrite_per_turn: 5 } },
    cascadeProviders: { l2: () => { l2Calls += 1; return l2Mode === 'ANSWER' ? { answer: 'L2-ответ', tokensSavedEstimate: 1 } : 'NO_ANSWER' } },
    channels: [{ name: 'embeddings', semantic: true, search: () => [{ id: 1, score: 0.99 }] }],
  })
  // 1) L3-ответ про гастрит сохраняется trust-режимом как verified.
  await runHook(listener, { agent: mockAgent({ cwd: dbDir }), messages: [userMessage('Чем лечить гастрит у кошки?')], turn: 1, step: 1, signal: { aborted: false } })
  const assistant = ctx.listeners.find((item) => item.event === 'agent/assistant-stream')
  assistant.handler({ frame: { type: 'start', attemptId: 'a-1', turn: 1, step: 1 } })
  assistant.handler({ frame: { type: 'chunk', attemptId: 'a-1', chunk: { type: 'text-delta', text: 'Диета и наблюдение у ветеринара.' } } })
  assistant.handler({ frame: { type: 'end', attemptId: 'a-1' } })
  let store = openStore({ dbPath: dbDir, namespace })
  const trusted = store.database.prepare("SELECT * FROM entries WHERE author = 'cascade:L3' ORDER BY id DESC LIMIT 1").get()
  assert.equal(trusted.status, 'verified', 'trust_l3 сохранён')
  store.close()

  // 2) Диагностический вопрос не получает этот список как L1 — L2.
  l2Mode = 'ANSWER'
  await runHook(listener, { agent: mockAgent({ cwd: dbDir }), messages: [userMessage('а не гастрит ли если есть тошнота и понос?')], turn: 2, step: 1, signal: { aborted: false } })
  assert.equal(l2Calls, 2, 'diagnostic → L2, не trust-verified L1')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage('а не гастрит ли если есть тошнота и понос?')] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, 'L2-ответ')
  store = openStore({ dbPath: dbDir, namespace })
  t.after(() => store.close())
  assert.equal(store.getEntry(trusted.id).status, 'verified', 'trust-запись остаётся verified (хранение не отключается)')
  assert.ok(store.listMetrics({ event: 'answer-compat' }).some((row) => row.payload.decision === 'rejected'), 'compat-отказ зафиксирован в метрике')
})

test('082+088: semantic-L1 проверяет оператор (сумма 47 и 19 не получает 893 по косинусу)', async (t) => {
  const legalTitle = 'Сколько будет 47 × 19?'
  for (const item of [
    { question: 'Чему равна сумма 47 и 19?', expectL1: false },
    { question: 'Чему равно произведение 47 и 19?', expectL1: true },
  ]) {
    let calls = 0
    const { ctx, listener, dbDir } = setupHook(t, {
      entries: [{ kind: 'answer', class: 'cards', title: legalTitle, text: '893', createdAt: Date.now(), updatedAt: Date.now() }],
      config: { cascade: { enabled: true, semantic_answers: true, semantic_threshold: 0.5 } },
      cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: via-L2', tokensSavedEstimate: 3 } } },
      channels: [{ name: 'embeddings', semantic: true, search: () => [{ id: 1, score: 0.99 }] }],
    })
    await runHook(listener, {
      agent: mockAgent({ cwd: dbDir }),
      messages: [userMessage(item.question)],
      turn: 1,
      step: 1,
      signal: { aborted: false },
    })
    const stream = ctx.listeners.find((entry) => entry.event === 'llm/stream')
    let text = ''
    for await (const chunk of stream.handler({ messages: [userMessage(item.question)] }, () => { throw new Error('L3 не должен вызываться') })) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    if (item.expectL1) {
      assert.equal(calls, 0, 'произведение 47 и 19 — оператор совпал, L1')
      assert.equal(text, '893')
    } else {
      assert.equal(calls, 1, 'сумма — оператор не совпал, semantic-L1 не отдан')
      assert.equal(text, 'via-L2')
    }
  }
})

test('1234×5678 по-прежнему отдаётся из L1 (080)', async (t) => {
  let calls = 0
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [{ kind: 'answer', title: 'сколько будет 1234 × 5678?', text: '7006652', status: 'verified', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: () => { calls += 1; return 'NO_ANSWER' } },
  })
  const question = 'сколько будет 1234 × 5678?'
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 0, 'точный verified-ответ — L1, L2 не нужен')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { throw new Error('L3 не должен вызываться') })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, '7006652')
})

test('соседние вопросы с другими числами не дают ложный L1-ответ (080)', async (t) => {
  for (const question of ['сколько будет 1234 × 5679?', 'сколько будет 1234 × 5678? и ещё 10 × 10']) {
    let calls = 0
    const { ctx, listener, dbDir } = setupHook(t, {
      entries: [{ kind: 'answer', title: 'сколько будет 1234 × 5678?', text: '7006652', status: 'verified', createdAt: Date.now(), updatedAt: Date.now() }],
      config: { cascade: { enabled: true } },
      cascadeProviders: { l2: () => { calls += 1; return { answer: 'ANSWER: другой ответ', tokensSavedEstimate: 3 } } },
    })
    await runHook(listener, {
      agent: mockAgent({ cwd: dbDir }),
      messages: [userMessage(question)],
      turn: 1,
      step: 1,
      signal: { aborted: false },
    })
    assert.equal(calls, 1, `${question}: должен быть L2, а не чужой L1-ответ`)
    const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
    let text = ''
    for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => (async function* () {})())) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    assert.equal(text, 'другой ответ')
  }
})

test('L1-ответ отдаётся полным текстом записи, а не сниппетом (078)', async (t) => {
  // Ревью: searchMemory возвращает сниппет (≤300 символов, пробелы схлопнуты) —
  // многострочный ответ-скрипт в нём ломался. На L1-answer пути (077) в ход
  // должен уходить ровно entry.text.
  const question = 'Напиши простой Python-скрипт, который читает CSV-файл с колонкой amount и печатает сумму значений'
  // Скрипт длиннее сниппет-лимита (300 символов) и многострочный: сниппет его
  // гарантированно испортил бы.
  const script = [
    '```python',
    'import csv',
    'import sys',
    '',
    'def total_of(path: str) -> float:',
    '    total = 0.0',
    '    with open(path, newline="", encoding="utf-8") as handle:',
    '        reader = csv.DictReader(handle)',
    '        for row in reader:',
    '            value = (row.get("amount") or "").strip()',
    '            if value:',
    '                total += float(value)',
    '    return total',
    '',
    'if __name__ == "__main__":',
    '    print(total_of(sys.argv[1] if len(sys.argv) > 1 else "data.csv"))',
    '```',
  ].join('\n')
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [{ kind: 'answer', title: question, text: script, status: 'verified', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: () => { throw new Error('L2 не должен вызываться на exact/prefix-ответе') } },
  })
  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(decision.messages.length, 1, 'инъекция [memory] остаётся')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => (async function* () {})())) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, script, 'в ход уходит полный текст записи')
  assert.ok(text.includes('\n'), 'переводы строк сохранены')
  assert.ok(text.length > 300, `длина ${text.length} должна быть больше сниппет-лимита`)
})

test('парафраз: verified-ответ уходит кандидатом в L2, L2 подтверждает — L3 не вызван (078)', async (t) => {
  // Режим b: молча из L1 отдаём только exact/prefix (077). Похожий кандидат
  // уходит в L2 как подсказка, решение — за L2; иначе можно вернуть ответ на
  // другую задачу (сортировка vs суммирование).
  const original = 'Напиши простой Python-скрипт, который читает CSV-файл с колонкой amount и печатает сумму значений. Ответь только кодом, без пояснений и без использования инструментов.'
  const script = '```python\nimport csv\nprint("sum")\n```'
  const paraphrase = 'Сделай минимальный Python-скрипт, который читает CSV и суммирует значения из колонки amount. Ответь только кодом, без пояснений и без инструментов.'
  const seen = []
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    entries: [{ kind: 'answer', title: original, text: script, status: 'verified', sourceRef: 'cascade:L3', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: (input) => { seen.push(input); return { answer: `ANSWER: ${script}`, tokensSavedEstimate: 12 } } },
  })
  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(paraphrase)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(seen.length, 1, 'L2 вызывается, а не молчит')
  assert.match(String(seen[0]?.hint ?? ''), /import csv/u, 'кандидат из L1 передан в L2')
  assert.equal(decision.messages.length, 1, 'инъекция [memory] остаётся')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let l3Calls = 0
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(paraphrase)] }, () => { l3Calls += 1; return (async function* () {})() })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, script, 'L2 подтвердил кандидата — ответ уходит в ход')
  assert.equal(l3Calls, 0, 'L3 не нужен: L2 ответил')
  const store = openStore({ dbPath: dbDir, namespace })
  t.after(() => store.close())
  const route = store.listMetrics({ event: 'route' }).find((row) => row.payload.layer === 'L2')
  assert.ok(route, 'route L2 должен быть записан')
})

test('другая задача: кандидат передан L2, но ответ берётся из L2, а не из кандидата (078)', async (t) => {
  const original = 'Напиши простой Python-скрипт, который читает CSV-файл с колонкой amount и печатает сумму значений. Ответь только кодом, без пояснений и без использования инструментов.'
  const sumScript = '```python\nimport csv\ntotal = 0\n```'
  const sortScript = '```python\nimport csv\nrows = sorted(rows, reverse=True)\n```'
  const sortQuestion = 'Напиши простой Python-скрипт, который читает CSV-файл с колонкой amount и СОРТИРУЕТ строки по убыванию значений. Ответь только кодом, без пояснений и без инструментов.'
  const seen = []
  const { ctx, listener, dbDir } = setupHook(t, {
    entries: [{ kind: 'answer', title: original, text: sumScript, status: 'verified', sourceRef: 'cascade:L3', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: (input) => { seen.push(input); return { answer: `ANSWER: ${sortScript}`, tokensSavedEstimate: 10 } } },
  })
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(sortQuestion)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(seen.length, 1)
  assert.match(String(seen[0]?.hint ?? ''), /total = 0/u, 'кандидат-суммирование всё же передан как подсказка')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(sortQuestion)] }, () => (async function* () {})())) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, sortScript, 'в ход уходит ответ L2 про сортировку, а не кандидат')
  assert.ok(!text.includes('total = 0'))
})

test('без verified-ответа кандидат в L2 не передаётся (078)', async (t) => {
  const seen = []
  const { listener, dbDir } = setupHook(t, {
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: (input) => { seen.push(input); return 'NO_ANSWER' } },
  })
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('память проекта')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(seen.length, 1, 'контекст без ответа → L2')
  assert.ok(!seen[0].hint, `hint не должен передаваться: ${JSON.stringify(seen[0].hint)}`)
})

test('cascade.timeout_ms пробрасывается в L2: зависший поток не держит ход 15 с (078)', async (t) => {
  const hanging = {
    stream() {
      return (async function* stream() {
        await new Promise(() => {}) // поток, который никогда не завершится
      })()
    },
  }
  const { listener, dbDir, namespace } = setupHook(t, {
    entries: [],
    config: { cascade: { enabled: true, timeout_ms: 40 } },
    llm: hanging,
  })
  const started = Date.now()
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('вопрос без памяти')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 2_000, `должен сработать cascade.timeout_ms, а не дефолт 15 с: ${elapsed} мс`)
  const store = openStore({ dbPath: dbDir, namespace })
  t.after(() => store.close())
  const attempt = store.listMetrics({ event: 'route' }).find((row) => row.payload.layer === 'L2-attempt')
  assert.match(String(attempt.payload.reason), /мс/u, `reason: ${attempt.payload.reason}`)
})

test('L2 finish=max-tokens: не ANSWER, fallback L3 без bad draft (078)', async (t) => {
  const question = 'Напиши простой Python-скрипт, который читает CSV с колонкой amount и печатает сумму.'
  const partial = '```python\nimport csv\n'
  const llm = {
    stream() {
      return (async function* stream() {
        // Обрезанный «ответ», который раньше принимался за ANSWER и писал draft.
        yield { type: 'text-delta', index: 0, text: 'ANSWER: import csv' }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      })()
    },
  }
  const { ctx, listener, dbDir, namespace } = setupHook(t, { entries: [], config: { cascade: { enabled: true } }, llm })
  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(decision.messages.length, 0, 'памяти нет — инъекции нет')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let l3Calls = 0
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => {
    l3Calls += 1
    return (async function* () {
      yield { type: 'text-delta', index: 0, text: '```python\nimport csv\nprint("full")\n```' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(l3Calls, 1, 'обрезанный L2 → host L3')
  assert.match(text, /full/u, 'ход получает полный ответ L3')
  assert.ok(!text.includes('ANSWER: import csv'))
  const store = openStore({ dbPath: dbDir, namespace })
  t.after(() => store.close())
  const l2Drafts = store.database.prepare("SELECT * FROM entries WHERE author = 'cascade:L2'").all()
  assert.equal(l2Drafts.length, 0, 'по обрезанному ответу bad draft не пишется')
  const attempt = store.listMetrics({ event: 'route' }).find((row) => row.payload.layer === 'L2-attempt')
  assert.match(attempt.payload.reason, /max-tokens/u, `reason: ${attempt.payload.reason}`)
  assert.equal(attempt.payload.parsed_status, 'ERROR')
})

test('L1 содержит verified-answer, но запрос другой → L2 вызывается (077)', async (t) => {
  let calls = 0
  const { listener, dbDir } = setupHook(t, {
    entries: [
      { kind: 'answer', title: 'сколько будет 1234 × 5678?', text: '7006652', createdAt: Date.now(), updatedAt: Date.now() },
      { title: 'Память проекта', text: 'память проекта хранит проверенные знания', sourcePath: 'docs/memory.md' },
    ],
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: () => { calls += 1; return 'NO_ANSWER' } },
  })
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('память проекта')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(calls, 1, 'чужой answer не глушит L2: контекст без релевантного ответа → L2')
})

test('verify переводит cascade-ответ в L1: draft не виден, verified обходит L2', async (t) => {
  // 076: verified-ответ каскада должен переиспользоваться L1. Draft по умолчанию
  // не находится (status=verified), после memory_verify — находится и обходит L2.
  const question = 'сколько будет 1234 × 5678?'
  let l2Calls = 0
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    entries: [{ kind: 'answer', title: question, text: '7006652', status: 'draft', createdAt: Date.now(), updatedAt: Date.now() }],
    config: { cascade: { enabled: true } },
    cascadeProviders: { l2: () => { l2Calls += 1; return { answer: 'ANSWER: 7006652', tokensSavedEstimate: 5 } } },
  })
  // 1) draft: L1 его не видит → L2 вызывается.
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(l2Calls, 1, 'draft-ответ не должен попадать в L1')

  // 2) memory_verify(verified_by=human): status draft → verified.
  const admin = openStore({ dbPath: dbDir, namespace })
  const draft = admin.database.prepare("SELECT id FROM entries WHERE kind = 'answer' AND status = 'draft' ORDER BY id DESC LIMIT 1").get()
  assert.ok(draft, 'draft-ответ каскада должен существовать')
  admin.updateEntry(draft.id, { status: 'verified' })
  admin.close()

  // 3) повторный промпт: L1-ответ, L2 не вызывается, L3 не вызывается.
  const decision = await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage(question)],
    turn: 2,
    step: 1,
    signal: { aborted: false },
  })
  assert.equal(l2Calls, 1, 'verified-ответ должен обходить L2')
  assert.equal(decision.messages.length, 1, 'инъекция [memory] с verified-ответом')
  const stream = ctx.listeners.find((item) => item.event === 'llm/stream')
  let l3Calls = 0
  let text = ''
  for await (const chunk of stream.handler({ messages: [userMessage(question)] }, () => { l3Calls += 1; return (async function* () {})() })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.match(text, /7006652/u)
  assert.equal(l3Calls, 0, 'L1-ответ экономит L3')
})

test('L2-attempt: raw/parsed_status, мягкий ответ без маркера и пусто→error', async (t) => {
  const cases = [
    { l2: () => '391', reason: 'answer', status: 'ANSWER', raw: '391' },
    { l2: () => 'NO_ANSWER', reason: 'no-answer', status: 'NO_ANSWER', raw: 'NO_ANSWER' },
    { l2: () => '', reason: 'provider-error:empty answer', status: 'NO_ANSWER', raw: '' },
  ]
  for (const item of cases) {
    const { listener, dbDir, namespace } = setupHook(t, {
      config: { inject: { enabled: false }, cascade: { enabled: true } },
      cascadeProviders: { l2: item.l2 },
    })
    await runHook(listener, {
      agent: mockAgent({ cwd: dbDir }),
      messages: [userMessage('17 × 23')],
      turn: 1,
      step: 1,
      signal: { aborted: false },
    })
    const store = openStore({ dbPath: dbDir, namespace })
    const attempt = store.listMetrics({ event: 'route' }).find((row) => row.payload.layer === 'L2-attempt')
    store.close()
    assert.equal(attempt.payload.reason, item.reason)
    assert.equal(attempt.payload.parsed_status, item.status)
    assert.equal(attempt.payload.raw, item.raw)
  }
})

test('L2-attempt latency измеряется вокруг провайдера', async (t) => {
  const { listener, dbDir, namespace } = setupHook(t, {
    config: { inject: { enabled: false }, cascade: { enabled: true } },
    cascadeProviders: { l2: async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return '391' } },
  })
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('17 × 23')],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  })
  const store = openStore({ dbPath: dbDir, namespace })
  const attempt = store.listMetrics({ event: 'route' }).find((row) => row.payload.layer === 'L2-attempt')
  store.close()
  assert.ok(attempt.payload.latency_ms >= 15, `latency=${attempt.payload.latency_ms}`)
})

test('host L3 write-back ограничен rate-limit и пишет метрику', async (t) => {
  const { ctx, listener, dbDir, namespace } = setupHook(t, {
    config: { inject: { enabled: false }, cascade: { enabled: true }, retention: { autowrite_per_turn: 1 } },
    cascadeProviders: { l2: () => 'NO_ANSWER' },
  })
  await runHook(listener, {
    agent: mockAgent({ cwd: dbDir }),
    messages: [userMessage('17 × 23')],
    turn: 3,
    step: 1,
    signal: { aborted: false },
  })
  const stream = ctx.listeners.find((item) => item.event === 'agent/assistant-stream')
  assert.ok(stream)
  for (const attemptId of ['a1', 'a2']) {
    stream.handler({ frame: { type: 'start', turn: 3, attemptId } })
    stream.handler({ frame: { type: 'chunk', attemptId, chunk: { type: 'text-delta', text: `ответ ${attemptId}` } } })
  }
  stream.handler({ frame: { type: 'end', attemptId: 'a1' } })
  stream.handler({ frame: { type: 'end', attemptId: 'a2' } })
  const store = openStore({ dbPath: dbDir, namespace })
  t.after(() => store.close())
  assert.equal(store.database.prepare("SELECT count(*) AS n FROM entries WHERE kind = 'answer'").get().n, 1)
  assert.ok(store.listMetrics({ event: 'write_rate_limited' }).length >= 1)
})

test('L2-debug: no-llm, пустой поток, stream error, ANSWER', async (t) => {
  const llm = (chunks) => ({ stream() { return (async function* () { for (const chunk of chunks) yield chunk })() } })
  const cases = [
    { name: 'no-llm', options: {}, check: (d) => { assert.equal(d.llm_found, false); assert.equal(d.has_stream, false) } },
    { name: 'empty', options: { llm: llm([{ type: 'finish', reason: { kind: 'stop' } }]) }, check: (d) => { assert.equal(d.provider_created, true); assert.equal(d.chunk_count, 1); assert.equal(d.text_len, 0); assert.deepEqual(d.finish, ['stop']); assert.equal(d.run_result.includes('пустой ответ'), true) } },
    { name: 'stream-error', options: { llm: llm([{ type: 'finish', reason: { kind: 'error', failure: { message: 'provider down' } } }]) }, check: (d) => { assert.equal(d.error.message.includes('provider down'), true); assert.deepEqual(d.finish, ['error']) } },
    { name: 'answer', options: { llm: llm([{ type: 'text-delta', index: 0, text: '391' }, { type: 'finish', reason: { kind: 'stop' } }]) }, check: (d) => { assert.ok(d.text_len > 0); assert.ok(d.run_result.includes('391')) } },
  ]
  for (const item of cases) {
    const { listener, dbDir, namespace } = setupHook(t, {
      config: { inject: { enabled: false }, cascade: { enabled: true } },
      ...item.options,
    })
    await runHook(listener, {
      agent: mockAgent({ cwd: dbDir }),
      messages: [userMessage('17 × 23')],
      turn: 1,
      step: 1,
      signal: { aborted: false },
    })
    const store = openStore({ dbPath: dbDir, namespace })
    const debug = store.listMetrics({ event: 'L2-debug' }).at(-1)
    store.close()
    assert.ok(debug, `${item.name}: L2-debug не записан`)
    item.check(debug.payload)
  }
})
