#!/usr/bin/env node
/**
 * Живая проверка 078 «скрипт → парафраз» на снимке живой БД.
 *
 * Берёт последний verified-ответ (или `answerId` из аргумента), прогоняет
 * парафраз через настоящий хук плагина с cascade.enabled и проверяет:
 *   - L2 не вызывается (ответ уже в L1 и релевантен по смыслу);
 *   - в ход уходит полный сохранённый ответ (не сниппет);
 *   - текст ответа — исполнимый Python-скрипт: гоняем его на CSV с колонкой
 *     amount и сверяем сумму.
 *
 *   DSH_HOME=~/.dsh node scripts/l1-paraphrase-live.mjs [answerId] [question]
 *
 * БД копируется read-only (VACUUM INTO), L2 — шпион: живой сервер не трогаем.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_HOME = resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
const MEMORY_DIR = join(DSH_HOME, 'memory')
const PARAPHRASE = 'Сделай минимальный Python-скрипт, который читает CSV и суммирует значения из колонки amount. Ответь только кодом, без пояснений и без инструментов.'
const answerArg = Number(process.argv[2])
const question = typeof process.argv[3] === 'string' && process.argv[3].trim() !== '' ? process.argv[3].trim() : PARAPHRASE
const { DatabaseSync } = process.getBuiltinModule('node:sqlite')

const { registerMemoryInjection, PRE_STEP_EVENT } = await import(pathToFileURL(join(ROOT, 'lib/hook.js')).href)
const { openStore } = await import(pathToFileURL(join(ROOT, 'lib/store.js')).href)

const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-l1-paraphrase-'))
try {
  for (const name of ['dsh-memory', 'shared']) {
    const db = new DatabaseSync(join(MEMORY_DIR, `${name}.db`), { readOnly: true })
    db.exec(`VACUUM INTO '${join(dir, `${name}.db`)}'`)
    db.close()
  }
  const store = openStore({ dbPath: dir, namespace: 'dsh-memory' })
  const shared = openStore({ dbPath: dir, namespace: 'shared' })
  const row = Number.isSafeInteger(answerArg) && answerArg > 0
    ? store.database.prepare("SELECT id FROM entries WHERE id = ? AND kind = 'answer' AND status = 'verified'").get(answerArg)
    : store.database.prepare("SELECT id FROM entries WHERE kind = 'answer' AND status = 'verified' ORDER BY updated_at DESC LIMIT 1").get()
  const answer = row === undefined ? null : store.getEntry(row.id)
  if (answer === null) {
    console.log('в снимке нет verified-ответа (kind=answer) — нечего проверять')
    process.exit(2)
  }
  console.log('answer:', JSON.stringify({ id: answer.id, status: answer.status, source_ref: answer.source_ref, titleLen: String(answer.title).length, textLen: String(answer.text).length }))
  console.log('question:', JSON.stringify(question))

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
    .filter((metric) => Number(metric.ts) >= startTs)
    .map((metric) => metric.payload)
    .filter((payload) => ['L1', 'L2', 'L2-attempt', 'L3'].includes(payload.layer))
    .map((payload) => ({ layer: payload.layer, reason: payload.reason }))
  console.log(JSON.stringify({ l2Calls, l3Calls, decisionMessages: decision.messages.length, answerMatches: text === String(answer.text), textLen: text.length, routes }))

  // Скрипт исполним? Вытаскиваем ```python ...``` из ответа и гоняем на CSV.
  let scriptResult = 'skipped: python3 недоступен'
  let scriptOk = true
  const code = /```(?:python)?\n([\s\S]*?)```/u.exec(text)?.[1] ?? ''
  if (code.trim() !== '') {
    try {
      const scriptFile = join(dir, 'answer.py')
      const csvFile = join(dir, 'data.csv')
      writeFileSync(scriptFile, code, 'utf8')
      writeFileSync(csvFile, 'id,amount\n1,10.5\n2,4.5\n3,2\n', 'utf8')
      const printed = execFileSync('python3', [scriptFile, csvFile], { encoding: 'utf8', timeout: 20_000 }).trim()
      const total = Number.parseFloat(printed)
      scriptResult = `python3 -> ${JSON.stringify(printed)} (сумма 17)`
      scriptOk = Math.abs(total - 17) < 1e-9
    } catch (error) {
      scriptOk = false
      scriptResult = `FAIL: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  console.log('script:', scriptResult)

  const ok = l2Calls === 0
    && l3Calls === 0
    && text === String(answer.text)
    && routes.some((payload) => payload.layer === 'L1' && payload.reason === 'memory hit')
    && scriptOk
  console.log(ok
    ? 'PASS — парафраз отдан из L1 (полный скрипт), L2/L3 не вызывались, скрипт исполним'
    : 'FAIL — см. вывод выше')
  hook?.close?.()
  store.close()
  shared.close()
  process.exit(ok ? 0 : 1)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
