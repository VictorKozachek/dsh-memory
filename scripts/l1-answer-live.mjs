#!/usr/bin/env node
/**
 * Проверка 077 на снимке живой БД: если L1 уже содержит verified-ответ, L2 не
 * вызывается. Прогон идёт через настоящий хук плагина, но БД копируется
 * read-only (VACUUM INTO), а L2 — шпион: живой сервер DSH не трогаем.
 *
 *   DSH_HOME=~/.dsh node scripts/l1-answer-live.mjs [entryId]
 *
 * Без `entryId` берётся последний verified-ответ (`kind=answer`) из снимка.
 * Вопрос синтезируется из сохранённого заголовка (write-back усекает его
 * символом «…») плюс хвост — так воспроизводится живой 21:44-сценарий, где
 * запрос длиннее заголовка.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_HOME = resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
const MEMORY_DIR = join(DSH_HOME, 'memory')
const entryArg = Number(process.argv[2])
const { DatabaseSync } = process.getBuiltinModule('node:sqlite')

const { registerMemoryInjection, PRE_STEP_EVENT } = await import(pathToFileURL(join(ROOT, 'lib/hook.js')).href)
const { openStore } = await import(pathToFileURL(join(ROOT, 'lib/store.js')).href)

const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-l1-answer-'))
try {
  // Снимок только на чтение: живые файлы не открываем на запись.
  for (const name of ['dsh-memory', 'shared']) {
    const source = join(MEMORY_DIR, `${name}.db`)
    const db = new DatabaseSync(source, { readOnly: true })
    db.exec(`VACUUM INTO '${join(dir, `${name}.db`)}'`)
    db.close()
  }
  const store = openStore({ dbPath: dir, namespace: 'dsh-memory' })
  const shared = openStore({ dbPath: dir, namespace: 'shared' })
  const entry = Number.isSafeInteger(entryArg) && entryArg > 0
    ? store.getEntry(entryArg)
    : store.database.prepare("SELECT id FROM entries WHERE kind = 'answer' AND status = 'verified' ORDER BY updated_at DESC LIMIT 1").get()
  const id = typeof entry === 'object' && entry !== null ? entry.id : entry
  const answer = id === undefined ? null : store.getEntry(id)
  if (answer === null || answer === undefined) {
    console.log('в снимке нет verified-ответа (kind=answer) — нечего проверять')
    process.exit(2)
  }
  const title = String(answer.title).replace(/[.…]+$/u, '').trim()
  const question = `${title} You are an agent.`
  console.log('entry:', JSON.stringify({ id: answer.id, kind: answer.kind, status: answer.status, titleLen: answer.title.length, text: String(answer.text).slice(0, 40) }))
  console.log('question длиннее заголовка на', question.length - title.length, 'символов')

  const listeners = []
  let l2Calls = 0
  const startTs = Date.now()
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
    sharedStoreFor: () => shared,
    // Шпион: если L1-ответ найден, L2 не должен вызываться вовсе.
    cascadeProviders: { l2: () => { l2Calls += 1; return 'NO_ANSWER' } },
  })
  const userMessage = (text) => ({ id: 'probe-1', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  const decision = await listeners.find((item) => item.event === PRE_STEP_EVENT).handler({
    agent: { session: { header: { cwd: '/probe' }, events: [] } },
    messages: [userMessage(question)],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  }, async () => ({ kind: 'enter', messages: [] }))

  let l3Calls = 0
  let text = ''
  for await (const chunk of listeners.find((item) => item.event === 'llm/stream').handler({ messages: [userMessage(question)] }, () => { l3Calls += 1; return (async function* () {})() })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  const routes = store.listMetrics({ event: 'route' })
    .filter((row) => Number(row.ts) >= startTs)
    .map((row) => row.payload)
    .filter((payload) => ['L1', 'L2', 'L2-attempt', 'L3'].includes(payload.layer))
    .map((payload) => ({ layer: payload.layer, reason: payload.reason }))
  console.log(JSON.stringify({ l2Calls, l3Calls, text, decisionMessages: decision.messages.length, routes }))
  const ok = l2Calls === 0 && l3Calls === 0 && text.trim() === String(answer.text).trim() && routes.some((payload) => payload.layer === 'L1' && payload.reason === 'memory hit')
  console.log(ok
    ? 'PASS — L1-ответ использован, L2/L3 не вызывались'
    : 'FAIL — L2 или L3 были вызваны (или ответ не пришёл из L1)')
  hook?.close?.()
  store.close()
  shared.close()
  process.exit(ok ? 0 : 1)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
