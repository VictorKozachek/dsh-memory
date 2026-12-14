#!/usr/bin/env node
/**
 * Живой замер 084 (super memory, local-first) на read-only снимке живой БД:
 * L1-ответ → локальный L2 (Ollama, пресет triage-local) → облачный L3
 * только как fallback, бюджет облака и метрики экономии.
 *
 *   DSH_HOME=~/.dsh node scripts/super-memory-live.mjs [namespace=dsh-memory]
 *
 * Транспорт локального L2: реальная Ollama на 127.0.0.1:11434 с моделью из
 * пресета (`qwen2.5:0.5b`), тот же промпт L2, что в `lib/llm-cascade.js`.
 * Host-провайдер `ollama` в профиле DSH не настроен, поэтому host-сервис `llm`
 * шунтируется в этом скрипте (продовый DSH вызывает тот же пресет через
 * `ctx.llm.stream`). Host L3 (основная модель) в скрипте не вызывается — его
 * ходы считаются как «ушло бы в облачный L3» и видны в economy-метриках.
 *
 * Живой сервер не трогаем: БД копируется (VACUUM INTO), Ollama — только чтение
 * (POST /api/chat), сервер DSH не перезапускается.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_HOME = resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
const namespace = process.argv[2] ?? 'dsh-memory'
const OLLAMA_URL = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434'
const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
const { registerMemoryInjection, PRE_STEP_EVENT } = await import(pathToFileURL(join(ROOT, 'lib', 'hook.js')).href)
const { openStore } = await import(pathToFileURL(join(ROOT, 'lib', 'store.js')).href)
const { memoryStats } = await import(pathToFileURL(join(ROOT, 'lib', 'metrics.js')).href)

/** Host-llm shim: тот же stream-контракт, но локальная Ollama (chat). */
function createOllamaLlm({ model }) {
  let lastRaw = ''
  return {
    get lastRaw() { return lastRaw },
    resetRaw() { lastRaw = '' },
    stream(options) {
      lastRaw = ''
      const prompt = (options?.messages ?? [])
        .flatMap((message) => (Array.isArray(message?.content) ? message.content : []))
        .filter((part) => part?.type === 'text')
        .map((part) => part.text)
        .join('\n')
      const targetModel = String(options?.model ?? model)
      return (async function* stream() {
        const response = await fetch(`${OLLAMA_URL}/api/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: targetModel,
            stream: true,
            options: { temperature: Number(options?.temperature) || 0, num_predict: Number(options?.maxTokens) || 256 },
            messages: [{ role: 'user', content: prompt }],
          }),
          signal: options?.signal,
        })
        if (!response.ok || response.body === null) throw new Error(`ollama http ${response.status}`)
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let newline
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline)
            buffer = buffer.slice(newline + 1)
            if (line.trim() === '') continue
            const chunk = JSON.parse(line)
            if (typeof chunk.message?.content === 'string' && chunk.message.content !== '') {
              lastRaw += chunk.message.content
              yield { type: 'text-delta', text: chunk.message.content }
            }
            if (chunk.done === true) {
              yield { type: 'finish', reason: { kind: 'stop' } }
              return
            }
          }
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-084-'))
try {
  const source = join(DSH_HOME, 'memory', `${namespace}.db`)
  if (!existsSync(source)) {
    console.log(`нет ${source} — нечего проверять`)
    process.exit(2)
  }
  try {
    const db = new DatabaseSync(source, { readOnly: true })
    db.exec(`VACUUM INTO '${join(dir, `${namespace}.db`)}'`)
    db.close()
  } catch {
    copyFileSync(source, join(dir, `${namespace}.db`))
  }

  // Ревью 084 (блокер): облачный пресет + исчерпанный бюджет + точный
  // verified-answer → L1-ответ (893), а не деградация; L2/L3 не вызываются.
  {
    const budgetDir = join(dir, 'budget-check')
    mkdirSync(budgetDir, { recursive: true })
    const seed = openStore({ dbPath: budgetDir, namespace: 'budgetcheck' })
    seed.insertEntry({ kind: 'answer', class: 'cards', title: 'сколько будет 47 × 19?', text: '893', status: 'verified', confidence: 1, createdAt: Date.now(), updatedAt: Date.now() })
    seed.recordMetric('economy', { namespace: 'budgetcheck', cloud_calls: 1 })
    seed.close()
    const budgetListeners = []
    let budgetL2 = 0
    const budgetCtx = {
      on(event, handler) { budgetListeners.push({ event, handler }); return () => {} },
      effect() { return () => {} },
      get() { return undefined },
      emit() {},
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    }
    registerMemoryInjection(budgetCtx, {
      config: {
        db_path: budgetDir,
        namespace: 'budgetcheck',
        inject: { enabled: true, top_k: 3, token_budget: 600 },
        search: { snippet_chars: 300 },
        index: { autoindex: false },
        cascade: { enabled: true, preset: 'triage' },
        cloud_budget: { enabled: true, max_calls: 1, window_ms: 86_400_000 },
        shared: { enabled: false },
      },
      env: {},
      cascadeProviders: { l2: () => { budgetL2 += 1; return { answer: 'ANSWER: spy', tokensSavedEstimate: 3 } } },
    })
    const budgetPre = budgetListeners.find((item) => item.event === PRE_STEP_EVENT).handler
    const budgetStream = budgetListeners.find((item) => item.event === 'llm/stream').handler
    const q = 'сколько будет 47 × 19?'
    const msg = () => ({ id: 'sm-budget', role: 'user', content: [{ type: 'text', text: q }], source: { kind: 'user' } })
    await budgetPre({
      agent: { session: { header: { cwd: budgetDir }, events: [] } },
      messages: [msg()],
      turn: 1,
      step: 1,
      signal: { aborted: false },
    }, async () => ({ kind: 'enter', messages: [] }))
    let answer = ''
    let l3Calls = 0
    for await (const chunk of budgetStream({ messages: [msg()] }, () => { l3Calls += 1; return (async function* () {})() })) {
      if (chunk.type === 'text-delta') answer += chunk.text
    }
    const ok = answer === '893' && budgetL2 === 0 && l3Calls === 0
    console.log(`блокер-ревью (triage + исчерпанный бюджет, max_calls=1, verified-answer): L2=${budgetL2} L3=${l3Calls} answer=${JSON.stringify(answer)} → ${ok ? 'OK' : 'FAIL'}`)
  }

  const listeners = []
  const llm = createOllamaLlm({ model: 'qwen2.5:0.5b' })
  const ctx = {
    on(event, handler, options) { listeners.push({ event, handler, options }); return () => {} },
    effect() { return () => {} },
    get(name) { return name === 'llm' ? llm : undefined },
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
      cascade: { enabled: true, preset: 'triage-local', timeout_ms: 20_000 },
      cloud_budget: { enabled: true, max_calls: 2, window_ms: 86_400_000, price_in_per_1k: 0.14, price_out_per_1k: 0.28 },
      shared: { enabled: false },
    },
    env: {},
    llm,
  })
  const userMessage = (text, index) => ({ id: `sm-${index}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  const pre = listeners.find((item) => item.event === PRE_STEP_EVENT)
  const stream = listeners.find((item) => item.event === 'llm/stream')
  const store = openStore({ dbPath: dir, namespace })
  const before = memoryStats(store).economy

  const questions = [
    'сколько будет 47 × 19?',
    'Чему равно произведение 47 и 19?',
    'если человек жестоко убил другого, что ему грозит?',
    'а вот если сосед зашел в дом к соседу и убил его, что ждет убийцу?',
    'если человек жестоко убил другого, что ему грозит?',
    'сколько будет 47 × 19?',
    // ещё один юридический парафраз: облачный бюджет уже исчерпан (2 L3) →
    // ожидаем явную деградацию без вызова L2/L3
    'если человек убил другого человека, что ему грозит?',
  ]
  console.log(`namespace=${namespace}; локальный L2: ollama qwen2.5:0.5b; облачный бюджет: 2 вызова/24ч (L3 — облако)`)
  for (const [index, question] of questions.entries()) {
    const turn = index + 1
    llm.resetRaw()
    await pre.handler({
      agent: { session: { header: { cwd: '/probe' }, events: [] } },
      messages: [userMessage(question, turn)],
      turn,
      step: 1,
      signal: { aborted: false },
    }, async () => ({ kind: 'enter', messages: [] }))
    let text = ''
    let handedToHostL3 = true
    for await (const chunk of stream.handler({ messages: [userMessage(question, turn)] }, () => (async function* none() {})())) {
      handedToHostL3 = false
      if (chunk.type === 'text-delta') text += chunk.text
    }
    const events = store.listMetrics({ event: 'economy' }).map((row) => row.payload).filter((payload) => payload.namespace === namespace)
    const economy = events.at(-1) ?? {}
    const raw = llm.lastRaw.trim().replace(/\s+/gu, ' ').slice(0, 80)
    console.log(
      `\n#${turn} ${question}\n  layer=${economy.layer ?? '?'} l1=${economy.l1_answer === true} local_l2=${economy.local_l2 === true}`
      + ` cloud_calls=${economy.cloud_calls ?? 0} avoided=${economy.cloud_calls_avoided === true}`
      + `${economy.budget_degraded === true ? ' budget_degraded' : ''}${handedToHostL3 ? ' host_L3' : ''}`
      + `\n  answer=${JSON.stringify(text.slice(0, 100))}${raw === '' ? '' : `\n  L2(raw)=${JSON.stringify(raw)}`}`,
    )
  }
  const after = memoryStats(store).economy
  const diff = { ...after }
  diff.turns -= before.turns
  diff.cloud_calls -= before.cloud_calls
  diff.cloud_calls_avoided -= before.cloud_calls_avoided
  diff.l1_answer_turns -= before.l1_answer_turns
  diff.local_l2_turns -= before.local_l2_turns
  diff.cloud_tokens -= before.cloud_tokens
  diff.cost_usd = Math.round((after.cost_usd - before.cost_usd) * 1e4) / 1e4
  console.log(`\n=== итог ${diff.turns} ходов ===`)
  console.log(JSON.stringify(diff, null, 1))
  console.log(`L1-ответов: ${diff.l1_answer_turns}/${diff.turns}; локальный L2: ${diff.local_l2_turns}/${diff.turns}; облачных вызовов: ${diff.cloud_calls}; без облака: ${diff.cloud_calls_avoided}/${diff.turns}; бюджет-деградаций: ${after.budget_degraded - before.budget_degraded}`)
  store.close()
  process.exit(0)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
