#!/usr/bin/env node
/**
 * Живая проверка 080 / T3 на read-only снимке живой БД: L1 не отдаёт чужой
 * verified-ответ по общим словам.
 *
 *   DSH_HOME=~/.dsh node scripts/t3-arithmetic-live.mjs [namespace=dsh-memory]
 *
 * Сценарий (как в живом 2026-12-14):
 *   1. «сколько будет 47 × 19?», ответ 893 ещё draft → L2 вызван, в ход идёт
 *      ответ L2 (893), а НЕ 7006652 из verified-answer 1473;
 *   2. verify 1624 (893) в копии БД → тот же вопрос отдаётся из L1 (893),
 *      L2 не вызывается;
 *   3. «сколько будет 1234 × 5678?» по-прежнему отдаётся из L1 (7006652).
 *
 * Живой сервер не трогаем: БД копируется (VACUUM INTO, при недоступном
 * read-only WAL — копия файла), L2 — шпион.
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_HOME = resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
const namespace = process.argv[2] ?? 'dsh-memory'
const source = join(DSH_HOME, 'memory', `${namespace}.db`)
const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
const { registerMemoryInjection, PRE_STEP_EVENT } = await import(pathToFileURL(join(ROOT, 'lib', 'hook.js')).href)
const { openStore } = await import(pathToFileURL(join(ROOT, 'lib', 'store.js')).href)

const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-t3-'))
try {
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
  const listeners = []
  let l2Calls = 0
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
      namespace,
      inject: { enabled: true, top_k: 3, token_budget: 600 },
      search: { snippet_chars: 300 },
      index: { autoindex: false },
      cascade: { enabled: true },
    },
    env: {},
    // Шпион L2: отражает 893, чтобы отличить ответ L2 от чужого L1-ответа.
    cascadeProviders: { l2: () => { l2Calls += 1; return { answer: 'ANSWER: 893', tokensSavedEstimate: 5 } } },
  })
  const userMessage = (text, index) => ({ id: `t3-${index}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  const ask = async (question, turn) => {
    l2Calls = 0
    const pre = listeners.find((item) => item.event === PRE_STEP_EVENT)
    const stream = listeners.find((item) => item.event === 'llm/stream')
    await pre.handler({
      agent: { session: { header: { cwd: '/probe' }, events: [] } },
      messages: [userMessage(question, turn)],
      turn,
      step: 1,
      signal: { aborted: false },
    }, async () => ({ kind: 'enter', messages: [] }))
    let text = ''
    let l3Calls = 0
    for await (const chunk of stream.handler({ messages: [userMessage(question, turn)] }, () => { l3Calls += 1; return (async function* () {})() })) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    return { question, l2Calls, l3Calls, text: text.trim() }
  }

  const before = await ask('сколько будет 47 × 19?', 1)
  console.log(JSON.stringify(before))
  const store = openStore({ dbPath: dir, namespace })
  const draft = store.database.prepare("SELECT id, status FROM entries WHERE id = 1624").get()
  console.log('entry 1624:', JSON.stringify(draft))
  if (draft !== undefined && draft.status !== 'verified') store.updateEntry(1624, { status: 'verified' })
  store.close()
  const afterVerify = await ask('сколько будет 47 × 19?', 2)
  console.log(JSON.stringify(afterVerify))
  const known = await ask('сколько будет 1234 × 5678?', 3)
  console.log(JSON.stringify(known))

  // TTL: просроченный verified-answer (cards, 60 дней при TTL 21) не L1-ответ.
  const expiredStore = openStore({ dbPath: dir, namespace })
  expiredStore.insertEntry({
    kind: 'answer',
    class: 'cards',
    title: 'сколько будет 11 × 11?',
    text: '121',
    status: 'verified',
    confidence: 1,
    createdAt: Date.now() - 60 * 24 * 60 * 60 * 1_000,
    updatedAt: Date.now() - 60 * 24 * 60 * 60 * 1_000,
  })
  expiredStore.close()
  const expired = await ask('сколько будет 11 × 11?', 4)
  console.log(JSON.stringify(expired))

  const ok = before.l2Calls === 1 && before.text === '893'
    && afterVerify.l2Calls === 0 && afterVerify.text === '893'
    && known.l2Calls === 0 && known.text === '7006652'
    && expired.l2Calls === 1 && expired.text !== '121'
  console.log(ok
    ? 'PASS — 47×19 не получает 7006652 (L2 → 893; после verify — L1 893), 1234×5678 — L1 7006652, просроченный ответ — L2'
    : 'FAIL — см. вывод выше')
  hook?.close?.()
  process.exit(ok ? 0 : 1)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
