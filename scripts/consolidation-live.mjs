#!/usr/bin/env node
/**
 * Живая проверка 089: авто-консолидация памяти на read-only снимке живой БД.
 *
 *   DSH_HOME=~/.dsh node scripts/consolidation-live.mjs
 *
 * A. Прогон `consolidateMemory` по всем существующим draft живой БД (снимок):
 *    ничего не должно самопроизвольно стать verified (нет trusted-источников и
 *    второго слоя); 2056/2058/2059 (гастрит кошки) остаются draft.
 * B. Сценарии через хук (L2 — шпион «NO_ANSWER», L3 — кадры assistant-stream):
 *    source-backed (verified-ответ в инъекции) → verified → L1;
 *    high-risk без источника → draft; явное «запомни» → verified (human);
 *    конфликт с verified (ложный ответ) → rejected; demote → draft → не L1.
 *
 * Сервер не трогаем: БД копируется во временный каталог, сеть не нужна.
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_HOME = resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
const namespace = 'dsh-memory'
const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
const { PRE_STEP_EVENT, registerMemoryInjection } = await import(pathToFileURL(join(ROOT, 'lib', 'hook.js')).href)
const { openStore } = await import(pathToFileURL(join(ROOT, 'lib', 'store.js')).href)
const { consolidateMemory, demoteMemory } = await import(pathToFileURL(join(ROOT, 'lib', 'consolidation.js')).href)
const { memoryStats } = await import(pathToFileURL(join(ROOT, 'lib', 'metrics.js')).href)

const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-089-'))
const checks = []
const check = (name, ok, detail) => {
  checks.push(ok)
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}
const userMessage = (text, index) => ({ id: `c-${index}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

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

  // ---- A. Существующие draft живой БД ----
  const before = openStore({ dbPath: dir, namespace })
  const beforeDrafts = before.database.prepare("SELECT id, title, text, author, status FROM entries WHERE status = 'draft'").all()
  before.close()
  console.log(`A: draft в снимке живой БД: ${beforeDrafts.length} (2056/2058/2059 — ${beforeDrafts.filter((row) => [2056, 2058, 2059].includes(row.id)).length})`)
  const storeA = openStore({ dbPath: dir, namespace })
  const decisions = { draft: 0, rejected: 0, verified: 0, skipped: 0, other: 0 }
  for (const row of beforeDrafts) {
    const result = consolidateMemory(storeA, { entryId: row.id })
    if (Object.hasOwn(decisions, result.decision)) decisions[result.decision] += 1
    else decisions.other += 1
  }
  const autoVerified = storeA.database.prepare("SELECT count(*) AS n FROM entries WHERE status = 'verified' AND id IN (" + beforeDrafts.map((row) => row.id).join(',') + ")").get().n
  check('A: ни один существующий draft не стал verified автоматически', autoVerified === 0, `decisions=${JSON.stringify(decisions)}`)
  const catStatuses = storeA.database.prepare("SELECT id, status FROM entries WHERE id IN (2056, 2058, 2059)").all()
  check('A: 2056/2058/2059 (гастрит кошки) остались draft', catStatuses.length === 3 && catStatuses.every((row) => row.status === 'draft'), JSON.stringify(catStatuses))
  const summaryA = memoryStats(storeA).consolidation
  check('A: аудит draft/rejected записан', summaryA.draft === decisions.draft && summaryA.rejected === decisions.rejected, JSON.stringify(summaryA))
  storeA.close()

  // ---- B. Сценарии через хук на снимке ----
  let l2Calls = 0
  let l2Mode = 'NO_ANSWER'
  const listeners = []
  const ctx = {
    on(event, handler, options) { listeners.push({ event, handler, options }); return () => {} },
    effect() { return () => {} },
    get() { return undefined },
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
      cascade: { enabled: true },
      retention: { autowrite_per_turn: 10 },
      shared: { enabled: false },
    },
    env: {},
    channels: [],
    cascadeProviders: {
      l2: () => {
        l2Calls += 1
        return l2Mode === 'ANSWER' ? { answer: 'L2-ответ', tokensSavedEstimate: 2 } : 'NO_ANSWER'
      },
    },
  })
  const pre = listeners.find((item) => item.event === PRE_STEP_EVENT)
  const assistant = listeners.find((item) => item.event === 'agent/assistant-stream')
  const llmStream = listeners.find((item) => item.event === 'llm/stream')
  let turn = 0
  // Ход, где отвечает L2 (шпион «L2-ответ»): проверяем, что L1 не отдаёт draft.
  const ask = async (question) => {
    turn += 1
    l2Calls = 0
    l2Mode = 'ANSWER'
    await pre.handler({
      agent: { session: { header: { cwd: '/probe' }, events: [] } },
      messages: [userMessage(question, turn)],
      turn,
      step: 1,
      signal: { aborted: false },
    }, async () => ({ kind: 'enter', messages: [] }))
    let text = ''
    for await (const chunk of llmStream.handler({ messages: [userMessage(question, turn)] }, () => { throw new Error('L3 host не должен вызываться в пробе') })) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    return { l2Calls, text: text.trim() }
  }
  // Хук с l2-шпионом, который всегда NO_ANSWER, отвечает через assistant-stream.
  const askL3 = async (question, answer) => {
    turn += 1
    l2Calls = 0
    l2Mode = 'NO_ANSWER'
    await pre.handler({
      agent: { session: { header: { cwd: '/probe' }, events: [] } },
      messages: [userMessage(question, turn)],
      turn,
      step: 1,
      signal: { aborted: false },
    }, async () => ({ kind: 'enter', messages: [] }))
    assistant.handler({ frame: { type: 'start', attemptId: `a-${turn}`, turn } })
    assistant.handler({ frame: { type: 'chunk', attemptId: `a-${turn}`, chunk: { type: 'text-delta', text: answer } } })
    assistant.handler({ frame: { type: 'end', attemptId: `a-${turn}` } })
    return { l2Calls }
  }
  const store = openStore({ dbPath: dir, namespace })

  // B1. source-backed: verified-ответ 1624 в инъекции → L3 отвечает 893 → verified → L1.
  const q1 = 'Чему равно произведение 47 и 19?'
  await askL3(q1, '893')
  const sourceEntry = store.database.prepare("SELECT * FROM entries WHERE title = ? AND author = 'cascade:L3' ORDER BY id DESC LIMIT 1").get(q1)
  check('B1: source-backed L3-ответ → verified', sourceEntry !== undefined && sourceEntry.status === 'verified', sourceEntry === undefined ? 'записи нет' : `id=${sourceEntry.id} status=${sourceEntry.status}`)
  if (sourceEntry !== undefined) {
    const refs = store.listEntrySources(sourceEntry.id).map((row) => row.ref).filter(Boolean)
    const audit = store.listMetrics({ event: 'consolidation' }).filter((row) => row.payload.id === sourceEntry.id).at(-1)?.payload
    check('B1: провенанс entry:<id> и аудит source-backed', refs.some((ref) => /^entry:\d+$/u.test(ref)) && audit?.rule === 'source-backed' && audit?.decision === 'verified', `refs=${JSON.stringify(refs)} audit=${JSON.stringify(audit && { rule: audit.rule, decision: audit.decision, risk: audit.risk })}`)
  }
  const b1 = await ask(q1)
  check('B1: повторный вопрос → L1-ответ 893 (L2 не вызывается)', b1.l2Calls === 0 && b1.text === '893', `l2=${b1.l2Calls} text=${JSON.stringify(b1.text)}`)

  // B2. high-risk без источника (медицина) → draft; повтор → снова L2.
  const q2 = 'Какая дозировка лекарства от давления?'
  await askL3(q2, 'Дозировку подбирает врач.')
  const draftEntry = store.database.prepare("SELECT * FROM entries WHERE title = ? AND author = 'cascade:L3' ORDER BY id DESC LIMIT 1").get(q2)
  const auditDraft = draftEntry === undefined ? null : store.listMetrics({ event: 'consolidation' }).filter((row) => row.payload.id === draftEntry.id).at(-1)?.payload
  check('B2: high-risk без источника → draft (high-risk-unsourced)', draftEntry !== undefined && draftEntry.status === 'draft' && auditDraft?.reason === 'high-risk-unsourced', draftEntry === undefined ? 'записи нет' : `id=${draftEntry.id} status=${draftEntry.status} reason=${auditDraft?.reason} risk=${auditDraft?.risk} domains=${JSON.stringify(auditDraft?.risk_domains)}`)
  const b2 = await ask(q2)
  check('B2: draft не отдаётся из L1 — повторный ход идёт в L2', b2.l2Calls === 1, `l2=${b2.l2Calls}`)

  // B3. явное «запомни» (high-risk) → human-verified.
  const q3 = 'Запомни: дозировку лекарства от давления подбирает врач'
  await askL3(q3, 'Дозировку подбирает врач.')
  const humanEntry = store.database.prepare("SELECT * FROM entries WHERE author = 'cascade:L3' AND status = 'verified' ORDER BY id DESC LIMIT 1").get()
  const auditHuman = humanEntry === undefined ? null : store.listMetrics({ event: 'consolidation' }).filter((row) => row.payload.id === humanEntry.id).at(-1)?.payload
  check('B3: явное «запомни» → verified (human)', humanEntry !== undefined && auditHuman?.rule === 'explicit-remember' && auditHuman?.verified_by === 'human', humanEntry === undefined ? 'записи нет' : `id=${humanEntry.id} rule=${auditHuman?.rule} by=${auditHuman?.verified_by}`)

  // B4. конфликт: ложный ответ на тот же вопрос (verified 1624 = 893) → rejected.
  const q4 = 'Сколько получится, если умножить 47 на 19?'
  await askL3(q4, '7006652')
  const wrongEntry = store.database.prepare("SELECT * FROM entries WHERE title = ? AND author = 'cascade:L3' ORDER BY id DESC LIMIT 1").get(q4)
  const auditConflict = wrongEntry === undefined ? null : store.listMetrics({ event: 'consolidation' }).filter((row) => row.payload.id === wrongEntry.id).at(-1)?.payload
  check('B4: ложный/конфликтующий ответ → rejected (conflict), не verified', wrongEntry !== undefined && wrongEntry.status === 'draft' && auditConflict?.decision === 'rejected' && auditConflict?.rule === 'conflict', wrongEntry === undefined ? 'записи нет' : `id=${wrongEntry.id} status=${wrongEntry.status} decision=${auditConflict?.decision} rule=${auditConflict?.rule} conflict_id=${auditConflict?.conflict_id}`)

  // B5. откат: demote verified auto-ответа → draft → L1 больше не отвечает.
  if (sourceEntry !== undefined) {
    const demoted = demoteMemory(store, { id: sourceEntry.id, reason: 'проверка отката в пробе' })
    const afterDemote = await ask(q1)
    check('B5: demote verified → draft; L1 больше не отдаёт 893 (ход в L2)', demoted.status === 'draft' && afterDemote.l2Calls === 1, `status=${store.getEntry(sourceEntry.id)?.status} l2=${afterDemote.l2Calls}`)
  }
  const summary = memoryStats(store).consolidation
  console.log(`\nитог консолидации снимка: ${JSON.stringify(summary)}`)
  store.close()
  const ok = checks.every(Boolean)
  console.log(ok ? '\nPASS' : '\nFAIL')
  process.exitCode = ok ? 0 : 1
} finally {
  rmSync(dir, { recursive: true, force: true })
}
