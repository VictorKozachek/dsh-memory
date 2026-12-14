#!/usr/bin/env node
/**
 * Живая проверка 081 (L1-контекст/кандидат на парафразах 47×19) на read-only
 * снимке живой БД.
 *
 *   DSH_HOME=~/.dsh node scripts/l1-paraphrase-context-live.mjs [namespace=dsh-memory]
 *
 * Кейсы (таблица T3/081):
 *   A «сколько будет 47 × 19?»            → L1-ответ 893, L2 не вызван;
 *   B «Чему равно произведение 47 и 19?»  → 1624 в L1-контексте, L2 с кандидатом
 *                                            «893», ответ 893, L3 не вызван;
 *   C «Сколько получится, если умножить 47 на 19?» → то же, что B;
 *   D «46 × 19»                           → 1624/1542 в контексте нет, L2 без
 *                                            кандидата 893, ответ 874;
 *   E/F скриптовые парафразы              → в контексте/кандидате 1542 (скрипт).
 *
 * Живой сервер не трогаем: БД копируется, L2 — шпион (запоминает hint).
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

const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-081-'))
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
  const listeners = []
  let l2Calls = 0
  let lastHint = null
  let nextAnswer = 'spy-answer'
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
      shared: { enabled: true, inject: true, kinds: ['fact', 'decision'], require_verified: true },
    },
    env: {},
    sharedStoreFor: () => sharedStore,
    cascadeProviders: {
      l2: (input) => {
        l2Calls += 1
        lastHint = typeof input?.hint === 'string' ? input.hint : ''
        return { answer: `ANSWER: ${nextAnswer}`, tokensSavedEstimate: 3 }
      },
    },
  })
  const userMessage = (text, index) => ({ id: `p-${index}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  const pre = listeners.find((item) => item.event === PRE_STEP_EVENT)
  const stream = listeners.find((item) => item.event === 'llm/stream')
  const ask = async (question, turn) => {
    l2Calls = 0
    lastHint = null
    const decision = await pre.handler({
      agent: { session: { header: { cwd: '/probe' }, events: [] } },
      messages: [userMessage(question, turn)],
      turn,
      step: 1,
      signal: { aborted: false },
    }, async () => ({ kind: 'enter', messages: [] }))
    const injected = decision.messages.map((m) => m.content?.[0]?.text ?? '').join('\n')
    let text = ''
    let l3Calls = 0
    for await (const chunk of stream.handler({ messages: [userMessage(question, turn)] }, () => { l3Calls += 1; return (async function* () {})() })) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    return { question, l2Calls, l3Calls, hint: lastHint ?? '', text: text.trim(), injected }
  }

  const checks = []
  const check = (name, ok, detail) => {
    checks.push(ok)
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }

  nextAnswer = '893'
  const a = await ask('сколько будет 47 × 19?', 1)
  check('A: 47×19 → L1-ответ 893, L2 не вызван', a.l2Calls === 0 && a.text === '893', `l2=${a.l2Calls} text=${a.text}`)

  nextAnswer = '893'
  const b = await ask('Чему равно произведение 47 и 19?', 2)
  check('B: парафраз → 1624 в L1-контексте', /Ответь коротко на вопрос: сколько будет 47 × 19\?/u.test(b.injected))
  check('B: L2 получил кандидата 893, ответ 893', b.l2Calls === 1 && b.hint.includes('893') && b.text === '893' && b.l3Calls === 0, `hint=${JSON.stringify(b.hint.slice(0, 40))} text=${b.text}`)

  nextAnswer = '893'
  const c = await ask('Сколько получится, если умножить 47 на 19?', 3)
  check('C: парафраз 2 → 1624 в контексте, кандидат 893', /Ответь коротко на вопрос: сколько будет 47 × 19\?/u.test(c.injected) && c.hint.includes('893') && c.text === '893', `l2=${c.l2Calls}`)

  nextAnswer = '874'
  const d = await ask('46 × 19', 4)
  check('D: 46×19 → нет 1624/1542 в контексте и кандидате 893', !d.injected.includes('сколько будет 47 × 19') && !d.injected.includes('import csv') && !d.hint.includes('893') && d.text === '874', `l2=${d.l2Calls} hint=${JSON.stringify(d.hint.slice(0, 40))}`)

  for (const [label, question] of [
    ['E', 'Напиши простой Python-скрипт, который читает CSV-файл с колонкой amount и печатает сумму значений'],
    ['F', 'Мне нужен питоновский скрипт, который читает CSV с колонкой amount и печатает сумму значений'],
  ]) {
    nextAnswer = 'spy-answer'
    const r = await ask(question, 5 + label.charCodeAt(0))
    // E может уйти и в L1-ответ (заголовок 1542 содержит запрос — 077), и в L2 с
    // кандидатом 1542; важно, что скрипт 1542 в контексте/кандидате/ответе.
    check(
      `${label}: скриптовый парафраз → 1542 в контексте/кандидате/ответе`,
      /Напиши простой Python-скрипт/u.test(r.injected)
        && (r.hint.includes('import csv') || r.text.includes('import csv'))
        && r.l2Calls <= 1
        && r.l3Calls === 0,
      `l2=${r.l2Calls} textLen=${r.text.length}`,
    )
  }

  const ok = checks.every(Boolean)
  console.log(ok ? '\nPASS' : '\nFAIL')
  hook?.close?.()
  localStore.close()
  sharedStore.close()
  process.exit(ok ? 0 : 1)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
