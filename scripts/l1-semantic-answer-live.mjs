#!/usr/bin/env node
/**
 * Живая проверка 082 на read-only снимке живой БД: semantic L1-ответ на
 * смысловых парафразах (юридические вопросы).
 *
 *   DSH_HOME=~/.dsh node scripts/l1-semantic-answer-live.mjs [namespace=dsh-memory]
 *
 * В живом профиле эмбеддингов нет (bundle dsh-memory-embeddings не смонтирован,
 * таблица embeddings пуста), поэтому поведение по умолчанию не меняется:
 * юридические парафразы по-прежнему решает L2 с кандидатом (verified 1724).
 * Сценарии:
 *   A — semantic-канала нет: парафразы → L2 с кандидатом 1724, L3 нет;
 *   B — semantic-канал есть И явно включён флаг cascade.semantic_answers: true
 *       (после калибровки модели/порога, 083): парафразы → L1-ответ 1724,
 *       L2 not-attempted; несвязанные/числа — как раньше;
 *   C — semantic-канал есть, но safe-by-default (флаг off, как по умолчанию):
 *       парафразы НЕ получают молчаливый L1-ответ, хит уходит кандидатом в L2.
 * Лексический хэшированный канал (`semantic: false`) игнорируется — иначе
 * sort-vs-sum снова получил бы чужой скрипт (078).
 *
 * Живой сервер не трогаем: БД копируется, L2 — шпион.
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_HOME = resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
const namespace = process.argv[2] ?? 'dsh-memory'
const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
const { registerMemoryInjection, PRE_STEP_EVENT } = await import(pathToFileURL(join(ROOT, 'lib', 'hook.js')).href)
const { openStore } = await import(pathToFileURL(join(ROOT, 'lib', 'store.js')).href)

const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-082-'))
try {
  for (const name of [namespace, 'shared']) {
    const source = join(DSH_HOME, 'memory', `${name}.db`)
    if (!existsSync(source)) continue
    try {
      const db = new DatabaseSync(source, { readOnly: true })
      db.exec(`VACUUM INTO '${join(dir, `${name}.db`)}'`)
      db.close()
    } catch {
      copyFileSync(source, join(dir, `${name}.db`))
    }
  }
  const localStore = openStore({ dbPath: dir, namespace })
  const sharedStore = openStore({ dbPath: dir, namespace: 'shared' })
  // Адресат семантического сходства — verified-ответ 1724 «статья 105 УК РФ».
  const SEMANTIC_ANSWER_ID = 1724
  const legalTarget = localStore.getEntry(SEMANTIC_ANSWER_ID)
  console.log(`entry ${SEMANTIC_ANSWER_ID}:`, JSON.stringify({ kind: legalTarget?.kind, status: legalTarget?.status, title: legalTarget?.title?.slice(0, 50) }))

  const listeners = []
  let l2Calls = 0
  let l3Calls = 0
  let lastHint = ''
  let semanticEnabled = false
  // Флаг safe-by-default: semantic-L1 молча только при явном semantic_answers: true.
  const hookConfig = {
    db_path: dir,
    namespace,
    inject: { enabled: true, top_k: 3, token_budget: 600 },
    search: { snippet_chars: 300 },
    index: { autoindex: false },
    cascade: { enabled: true, semantic_answers: true, semantic_threshold: 0.8 },
    shared: { enabled: true, inject: true, kinds: ['fact', 'decision'], require_verified: true },
  }
  // Подмена нейросетевого эмбеддера: интерфейс тот же ({id, score}=косинус).
  // Семантически близкие юридические парафразы → 0.91, остальное → 0.4.
  const semanticChannel = {
    name: 'embeddings',
    semantic: true,
    search: ({ query }) => {
      if (!semanticEnabled) return []
      const legal = /убил|убийц|убийств/u.test(String(query ?? ''))
      return [{ id: SEMANTIC_ANSWER_ID, score: legal ? 0.91 : 0.4 }]
    },
  }
  // Хэшированный «local» канал: высокий лексический скор, но semantic:false —
  // L1-ответу не доверяем (иначе sort/sum снова сломался бы, 078).
  const lexicalChannel = {
    name: 'embeddings',
    semantic: false,
    search: () => [{ id: SEMANTIC_ANSWER_ID, score: 0.99 }],
  }
  const ctx = {
    on(event, handler, options) { listeners.push({ event, handler, options }); return () => {} },
    effect() { return () => {} },
    get() { return undefined },
    emit() {},
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  }
  const hook = registerMemoryInjection(ctx, {
    config: hookConfig,
    env: {},
    channels: [lexicalChannel, semanticChannel],
    sharedStoreFor: () => sharedStore,
    cascadeProviders: {
      l2: (input) => {
        l2Calls += 1
        lastHint = typeof input?.hint === 'string' ? input.hint : ''
        // Шпион не эхом кандидата: его ответ отличим от L1-ответа.
        return { answer: 'ANSWER: spy', tokensSavedEstimate: 3 }
      },
    },
  })
  const userMessage = (text, index) => ({ id: `s-${index}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  const pre = listeners.find((item) => item.event === PRE_STEP_EVENT)
  const stream = listeners.find((item) => item.event === 'llm/stream')
  const ask = async (question, turn) => {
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

  const checks = []
  const check = (name, ok, detail) => {
    checks.push(ok)
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }

  // A. Как в живом профиле (embeddings не смонтированы): L2 с кандидатом, L3 нет.
  semanticEnabled = false
  const a1 = await ask('если человек жестоко убил другого, что ему грозит?', 1)
  check('A: без embeddings парафраз 1 → L2 с кандидатом 1724, L3 не вызван',
    a1.l2Calls === 1 && a1.hint.includes('статья 105 УК РФ') && a1.text === 'spy' && a1.l3Calls === 0,
    `l2=${a1.l2Calls} hint=${JSON.stringify(a1.hint.slice(0, 30))}`)
  const a2 = await ask('а вот если сосед зашел в дом к соседу и убил его, что ждет убийцу?', 2)
  check('A: без embeddings парафраз 2 → L2 с кандидатом 1724, L3 не вызван',
    a2.l2Calls === 1 && a2.hint.includes('статья 105 УК РФ') && a2.text === 'spy' && a2.l3Calls === 0,
    `l2=${a2.l2Calls} hint=${JSON.stringify(a2.hint.slice(0, 30))}`)

  // B. Semantic-канал настроен (настоящие эмбеддинги в профиле): L1-ответ.
  semanticEnabled = true
  const b1 = await ask('если человек жестоко убил другого, что ему грозит?', 3)
  check('B: парафраз 1 → L1-ответ 1724, L2 not-attempted',
    b1.l2Calls === 0 && b1.text === 'статья 105 УК РФ (убийство)' && b1.l3Calls === 0,
    `l2=${b1.l2Calls} text=${JSON.stringify(b1.text)}`)
  const b2 = await ask('а вот если сосед зашел в дом к соседу и убил его, что ждет убийцу?', 4)
  check('B: парафраз 2 → L1-ответ 1724, L2 not-attempted',
    b2.l2Calls === 0 && b2.text === 'статья 105 УК РФ (убийство)' && b2.l3Calls === 0,
    `l2=${b2.l2Calls} text=${JSON.stringify(b2.text)}`)
  const b3 = await ask('сколько будет 47 × 19?', 5)
  check('B: 47×19 → по-прежнему L1 893 из 1624', b3.l2Calls === 0 && b3.text === '893', `l2=${b3.l2Calls} text=${JSON.stringify(b3.text)}`)
  const b4 = await ask('46 × 19', 6)
  check('B: 46×19 → не 893/не 1724, L2', b4.l2Calls === 1 && b4.text === 'spy', `l2=${b4.l2Calls} text=${JSON.stringify(b4.text)}`)
  // Ниже порога (0.4): L1-ответа нет, ход уходит в L2. Кандидат-подсказка в
  // промпте L2 — штатный режим 078 (решение всё равно за L2, не за L1).
  const b5 = await ask('как устроена память проекта?', 7)
  check('B: несвязанный вопрос → не L1-ответ, L2', b5.l2Calls === 1 && b5.text === 'spy', `l2=${b5.l2Calls} text=${JSON.stringify(b5.text)}`)
  const b6 = await ask('какая статья за кражу?', 8)
  check('B: «кража» → не L1-ответ, L2', b6.l2Calls === 1 && b6.text === 'spy', `l2=${b6.l2Calls} text=${JSON.stringify(b6.text)}`)

  // C. Safe-by-default: semantic-канал есть, но semantic_answers не включён —
  // парафразы не получают молчаливый L1-ответ, хит идёт кандидатом в L2.
  semanticEnabled = true
  hookConfig.cascade.semantic_answers = false
  const c1 = await ask('если человек жестоко убил другого, что ему грозит?', 9)
  check('C: канал есть, флаг off → L2 с кандидатом 1724, не L1', c1.l2Calls === 1 && c1.hint.includes('статья 105 УК РФ') && c1.text === 'spy' && c1.l3Calls === 0, `l2=${c1.l2Calls} hint=${JSON.stringify(c1.hint.slice(0, 30))}`)
  const c2 = await ask('какая статья за кражу?', 10)
  check('C: «кража» → L2, не L1', c2.l2Calls === 1 && c2.text === 'spy', `l2=${c2.l2Calls}`)
  hookConfig.cascade.semantic_answers = true

  // Точный 1724 (как раньше) — L1 без канала.
  semanticEnabled = false
  const exact = await ask('по какой статье будет проводиться следственное мероприятие, если человек убил другого человека?', 11)
  check('A: точный 1724 → L1-ответ без semantic-канала', exact.l2Calls === 0 && exact.text === 'статья 105 УК РФ (убийство)', `l2=${exact.l2Calls}`)

  const ok = checks.every(Boolean)
  console.log(ok ? '\nPASS' : '\nFAIL')
  hook?.close?.()
  localStore.close()
  sharedStore.close()
  process.exit(ok ? 0 : 1)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
