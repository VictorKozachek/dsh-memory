#!/usr/bin/env node
/**
 * A/B-приёмка памяти (задача 058) по **сохранённым** логам сессий DSH.
 *
 * Скрипт не запускает сессии и ничего не пишет в `~/.dsh/memory`: он читает
 * `~/.dsh/sessions/**` (`session.v4.jsonl[.zstd]`) и `--db` только на чтение.
 *
 * Что считается:
 * - ход (`turn/start` → `turn/end`): wall time, usage (input/output/cacheRead/
 *   cacheWrite/total), tool-вызовы по именам, ошибки (`turn/end`/`step/end`
 *   не `completed`), повторы (одинаковый tool+args внутри хода);
 * - инъекция: `user/message source.kind=plugin:dsh-memory` (токены блока —
 *   оценка `chars/4`; это оценка, а не usage);
 * - arm: `on`, если в ходе была инъекция, иначе `off`.
 *
 * Встроенный `metrics`-анализ (read-only) даёт живые hit-rate (в том числе по
 * повторным запросам), `injected_tokens`, `saved_retrieval_tokens`, `net`.
 *
 * Запуск:
 *   node scripts/live-ab-058.mjs [--sessions ~/.dsh/sessions] \
 *     [--workspace /Users/victor/projects/dsh-memory] \
 *     [--db ~/.dsh/memory/dsh-memory.db] [--namespace dsh-memory] \
 *     [--question "как устроен каскад L0 → L1 → L2 → L3?"] \
 *     [--on session-… --off session-…] [--out file.json]
 *
 * @module scripts/live-ab-058
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const DEFAULT_QUESTION = 'как устроен каскад L0 → L1 → L2 → L3?'
const DAY_MS = 24 * 60 * 60 * 1_000
const HOME = homedir()

/** Путь без домашнего каталога: артефакт в репозиторий не должен светить /Users/… */
function cleanPath(path) {
  if (path === '') return ''
  if (path === HOME) return '~'
  return path.startsWith(`${HOME}/`) ? `~/${path.slice(HOME.length + 1)}` : path
}

/** Стабильный ярлык сессии: полный id в артефакте не нужен, но связь сохраняется. */
function sessionLabel(id) {
  if (id === '') return ''
  return `session-${createHash('sha256').update(id).digest('hex').slice(0, 10)}`
}

/** Разобрать аргументы. */
function parseArgs(argv) {
  const options = {
    sessions: join(homedir(), '.dsh', 'sessions'),
    workspace: '/Users/victor/projects/dsh-memory',
    db: join(homedir(), '.dsh', 'memory', 'dsh-memory.db'),
    namespace: 'dsh-memory',
    question: DEFAULT_QUESTION,
    on: '',
    off: '',
    out: '',
    json: false,
    summary: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--sessions') options.sessions = resolve(argv[++index] ?? '')
    else if (arg === '--workspace') options.workspace = resolve(argv[++index] ?? '')
    else if (arg === '--db') options.db = resolve(argv[++index] ?? '')
    else if (arg === '--namespace') options.namespace = argv[++index] ?? ''
    else if (arg === '--question') options.question = argv[++index] ?? ''
    else if (arg === '--on') options.on = argv[++index] ?? ''
    else if (arg === '--off') options.off = argv[++index] ?? ''
    else if (arg === '--out') options.out = resolve(argv[++index] ?? '')
    else if (arg === '--json') options.json = true
    else if (arg === '--summary') options.summary = true
    else throw new Error(`неизвестный аргумент "${arg}"`)
  }
  return options
}

/** Прочитать zstd/plain лог. */
function readLines(file) {
  const text = file.endsWith('.zstd')
    ? execFileSync('zstd', ['-dc', file], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
    : readFileSync(file, 'utf8')
  return text.split('\n').filter((line) => line.trim() !== '')
}

/** Найти логи сессий. */
function findLogs(root) {
  if (!existsSync(root)) throw new Error(`каталог сессий не найден: ${root}`)
  const files = []
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) visit(path)
      else if (entry.isFile() && (entry.name.endsWith('.jsonl.zstd') || entry.name.endsWith('.jsonl'))) files.push(path)
    }
  }
  visit(root)
  return files.filter((file) => !(file.endsWith('.jsonl') && existsSync(`${file}.zstd`)))
}

/** Разобрать один лог в ходы. */
function parseSession(lines) {
  const meta = lines.find((event) => event.type === 'session') ?? {}
  const turns = []
  let current = null
  let parseErrors = 0
  for (const event of lines) {
    if (event.type === 'turn/start') {
      current = {
        turn: Number(event.data?.turn ?? turns.length + 1),
        start: Number(event.time ?? 0),
        end: null,
        reason: null,
        prompt: null,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        tools: [],
        injections: [],
        errors: [],
      }
      turns.push(current)
    } else if (event.type === 'turn/end') {
      if (current !== null) {
        current.end = Number(event.time ?? 0)
        current.reason = event.data?.reason?.kind ?? null
        if (current.reason !== null && current.reason !== 'completed') current.errors.push(`turn:${current.reason}`)
        current = null
      }
    } else if (event.type === 'user/message' && current !== null) {
      const kind = String(event.data?.source?.kind ?? '')
      const text = (event.data?.content ?? []).map((chunk) => chunk?.text ?? '').join(' ')
      if (kind === 'user' && current.prompt === null) current.prompt = text
      if (kind.startsWith('plugin:dsh-memory')) current.injections.push({ chars: text.length, tokens: Math.ceil(text.length / 4) })
    } else if (event.type === 'assistant/message') {
      const target = turns.find((turn) => turn.turn === Number(event.data?.turn)) ?? current
      if (target === null) continue
      const usage = event.data?.usage ?? {}
      target.usage.input += Number(usage.inputTokens) || 0
      target.usage.output += Number(usage.outputTokens) || 0
      target.usage.cacheRead += Number(usage.cacheReadTokens) || 0
      target.usage.cacheWrite += Number(usage.cacheWriteTokens) || 0
      target.usage.total += Number(usage.totalTokens) || 0
    } else if (event.type === 'tool/call' && current !== null) {
      const name = String(event.data?.name ?? event.data?.toolName ?? '')
      const args = JSON.stringify(event.data?.arguments ?? event.data?.args ?? {})
      current.tools.push({ name, args })
    } else if (event.type === 'tool/result' && current !== null) {
      if (event.data?.isError === true || event.data?.error !== undefined) current.errors.push('tool')
    } else if (event.type === 'step/end' && event.data?.reason?.kind && event.data.reason.kind !== 'completed') {
      current.errors.push(`step:${event.data.reason.kind}`)
    }
  }
  // tool/call может прийти до turn/start? тогда он потерян — фиксируем как ошибку парсинга.
  if (turns.length === 0 && lines.some((event) => event.type === 'tool/call')) parseErrors += 1
  return {
    id: String(meta.id ?? ''),
    cwd: String(meta.cwd ?? ''),
    createdAt: Number(meta.createdAt ?? 0),
    turns: turns.map((turn) => ({
      turn: turn.turn,
      prompt: turn.prompt,
      arm: turn.injections.length > 0 ? 'on' : 'off',
      startedAt: turn.start,
      endedAt: turn.end,
      durationMs: turn.end === null ? null : turn.end - turn.start,
      reason: turn.reason,
      usage: turn.usage,
      toolCalls: turn.tools.length,
      tools: countTools(turn.tools),
      retries: turn.tools.length - new Set(turn.tools.map((tool) => `${tool.name}\u0000${tool.args}`)).size,
      injectionMessages: turn.injections.length,
      injectionTokensEstimate: turn.injections.reduce((sum, injection) => sum + injection.tokens, 0),
      errors: turn.errors.length,
      errorReasons: turn.errors,
    })),
    parseErrors,
  }
}

/** Счётчики tool-вызовов. */
function countTools(tools) {
  const counts = {}
  for (const tool of tools) counts[tool.name] = (counts[tool.name] ?? 0) + 1
  return counts
}

/** Сумма метрик по ходам. */
function aggregate(turns) {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  const tools = {}
  let durationMs = 0
  let toolCalls = 0
  let retries = 0
  let errors = 0
  let injectionTokens = 0
  for (const turn of turns) {
    for (const key of Object.keys(usage)) usage[key] += turn.usage[key]
    for (const [name, count] of Object.entries(turn.tools)) tools[name] = (tools[name] ?? 0) + count
    durationMs += turn.durationMs ?? 0
    toolCalls += turn.toolCalls
    retries += turn.retries
    errors += turn.errors
    injectionTokens += turn.injectionTokensEstimate
  }
  return { turns: turns.length, durationMs, usage, tools, toolCalls, retries, errors, injectionTokens }
}

/** Δ между двумя агрегатами. */
function delta(on, off) {
  const pct = (value, base) => (base === 0 ? null : Number(((value - base) / base * 100).toFixed(2)))
  return {
    durationMs: on.durationMs - off.durationMs,
    durationPct: pct(on.durationMs, off.durationMs),
    input: on.usage.input - off.usage.input,
    inputPct: pct(on.usage.input, off.usage.input),
    output: on.usage.output - off.usage.output,
    outputPct: pct(on.usage.output, off.usage.output),
    cacheRead: on.usage.cacheRead - off.usage.cacheRead,
    cacheReadPct: pct(on.usage.cacheRead, off.usage.cacheRead),
    cacheWrite: on.usage.cacheWrite - off.usage.cacheWrite,
    total: on.usage.total - off.usage.total,
    totalPct: pct(on.usage.total, off.usage.total),
    toolCalls: on.toolCalls - off.toolCalls,
    retries: on.retries - off.retries,
    errors: on.errors - off.errors,
    injectionTokens: on.injectionTokens - off.injectionTokens,
  }
}

/** Анализ metrics живой БД (read-only). */
function analyzeMetrics(dbFile, namespace) {
  if (!existsSync(dbFile)) return { error: `БД не найдена: ${dbFile}` }
  const db = new DatabaseSync(dbFile, { readOnly: true })
  try {
    const rows = db.prepare('SELECT ts, event, payload FROM metrics ORDER BY ts').all()
    const searches = []
    let injected = 0
    let savedRoute = 0
    let savedRetrieval = 0
    for (const row of rows) {
      let payload
      try { payload = JSON.parse(row.payload) } catch { continue }
      if (row.event === 'search') searches.push(payload)
      else if (row.event === 'route') {
        injected += Number(payload.injected_tokens) || 0
        if ((payload.layer === 'L2' || payload.layer === 'L3') && Number(payload.tokens_saved_estimate) > 0) savedRoute += Number(payload.tokens_saved_estimate)
      } else if (row.event === 'ab') {
        if (Number(payload.saved_tokens) > 0) savedRetrieval += Number(payload.saved_tokens)
      }
    }
    const hit = (list) => list.filter((payload) => Number(payload.hits) > 0).length
    const groups = new Map()
    for (const search of searches) {
      const hash = String(search.query_hash ?? 'unknown')
      const list = groups.get(hash) ?? []
      list.push(search)
      groups.set(hash, list)
    }
    const repeated = [...groups.values()].filter((list) => list.length >= 2).flat()
    const hitRate = searches.length === 0 ? 0 : hit(searches) / searches.length
    const repeatHitRate = repeated.length === 0 ? 0 : hit(repeated) / repeated.length
    return {
      db: dbFile,
      namespace,
      searches: searches.length,
      searchHits: hit(searches),
      hit_rate: Number(hitRate.toFixed(4)),
      unique_queries: groups.size,
      repeated_queries: [...groups.values()].filter((list) => list.length >= 2).length,
      repeated_search_events: repeated.length,
      repeated_search_hits: hit(repeated),
      repeated_hit_rate: Number(repeatHitRate.toFixed(4)),
      injected_tokens: Math.round(injected),
      saved_route_tokens: Math.round(savedRoute),
      saved_retrieval_tokens: Math.round(savedRetrieval),
      net_tokens: Math.round(savedRoute + savedRetrieval - injected),
    }
  } finally {
    db.close()
  }
}

/** Текстовый вывод. */
function render(report) {
  const fmt = (value) => (value === null ? '—' : String(value))
  const lines = []
  lines.push(`# A/B по логам сессий\n`)
  lines.push(`Сессий: ${report.session_count}; логов: ${report.sessions.length}; workspace: \`${report.workspace}\`.`)
  lines.push(`Контрольная пара: ${report.controlled_pair === null ? 'не задана' : `on=\`${report.controlled_pair.on.id}\`, off=\`${report.controlled_pair.off.id}\``}.`)
  if (report.metrics && report.metrics.error === undefined) {
    lines.push(`\n## Живые metrics\n`)
    lines.push(`| hit-rate | повторные hit-rate | injected | saved_route | saved_retrieval | net |`)
    lines.push(`|---:|---:|---:|---:|---:|---:|`)
    lines.push(`| ${report.metrics.hit_rate} | ${report.metrics.repeated_hit_rate} | ${report.metrics.injected_tokens} | ${report.metrics.saved_route_tokens} | ${report.metrics.saved_retrieval_tokens} | ${report.metrics.net_tokens} |`)
  }
  lines.push(`\n## Совпавшие промпты в обеих руках\n`)
  if (report.cross_arm_prompts.length === 0) lines.push('Совпавших промптов on/off не найдено.')
  for (const group of report.cross_arm_prompts) {
    lines.push(`\n### ${group.prompt}\n`)
    lines.push(`| Метрика | on | off | Δ |`)
    lines.push(`|---|---:|---:|---:|`)
    lines.push(`| ходов | ${group.on.turns} | ${group.off.turns} | — |`)
    lines.push(`| wall, мс | ${fmt(group.on.durationMs)} | ${fmt(group.off.durationMs)} | ${fmt(group.delta.durationMs)} (${fmt(group.delta.durationPct)}%) |`)
    lines.push(`| input | ${fmt(group.on.usage.input)} | ${fmt(group.off.usage.input)} | ${fmt(group.delta.input)} (${fmt(group.delta.inputPct)}%) |`)
    lines.push(`| output | ${fmt(group.on.usage.output)} | ${fmt(group.off.usage.output)} | ${fmt(group.delta.output)} (${fmt(group.delta.outputPct)}%) |`)
    lines.push(`| cacheRead | ${fmt(group.on.usage.cacheRead)} | ${fmt(group.off.usage.cacheRead)} | ${fmt(group.delta.cacheRead)} (${fmt(group.delta.cacheReadPct)}%) |`)
    lines.push(`| total | ${fmt(group.on.usage.total)} | ${fmt(group.off.usage.total)} | ${fmt(group.delta.total)} (${fmt(group.delta.totalPct)}%) |`)
    lines.push(`| tool calls | ${fmt(group.on.toolCalls)} | ${fmt(group.off.toolCalls)} | ${fmt(group.delta.toolCalls)} |`)
    lines.push(`| retries | ${fmt(group.on.retries)} | ${fmt(group.off.retries)} | ${fmt(group.delta.retries)} |`)
  }
  return lines.join('\n')
}

/** Основной прогон. */
function main(options) {
  const files = findLogs(options.sessions)
  const sessions = []
  for (const file of files) {
    try {
      const session = parseSession(readLines(file).map((line) => JSON.parse(line)))
      if (options.workspace !== '' && session.cwd !== options.workspace && !session.cwd.startsWith(`${options.workspace}/`)) continue
      sessions.push(session)
    } catch {
      // битый лог пропускаем: он не должен ронять приёмку
    }
  }
  sessions.sort((left, right) => left.createdAt - right.createdAt)

  const allTurns = sessions.flatMap((session) => session.turns.map((turn) => ({ ...turn, sessionId: session.id, createdAt: session.createdAt })))
  const questionTurns = allTurns.filter((turn) => turn.prompt !== null && turn.prompt.trim() === options.question.trim())
  const onTurns = questionTurns.filter((turn) => turn.arm === 'on')
  const offTurns = questionTurns.filter((turn) => turn.arm === 'off')
  const matched = onTurns.length > 0 && offTurns.length > 0
    ? { question: options.question, on: aggregate(onTurns), off: aggregate(offTurns) }
    : null
  if (matched !== null) matched.delta = delta(matched.on, matched.off)

  // Все точные промпты, встречавшиеся и в on-, и в off-сессиях.
  const byPrompt = new Map()
  for (const turn of allTurns) {
    if (turn.prompt === null || turn.prompt.trim() === '') continue
    const prompt = turn.prompt.trim()
    const record = byPrompt.get(prompt) ?? { on: [], off: [] }
    record[turn.arm].push(turn)
    byPrompt.set(prompt, record)
  }
  const crossArmPrompts = [...byPrompt.entries()]
    .filter(([, record]) => record.on.length > 0 && record.off.length > 0)
    .map(([prompt, record]) => {
      const on = aggregate(record.on)
      const off = aggregate(record.off)
      return { prompt, on, off, delta: delta(on, off), sessions: [...record.on, ...record.off].map((turn) => turn.sessionId) }
    })
    .sort((left, right) => (right.on.turns + right.off.turns) - (left.on.turns + left.off.turns))

  let controlledPair = null
  if (options.on !== '' && options.off !== '') {
    const pick = (id) => {
      const session = sessions.find((item) => item.id === id || item.id.endsWith(id))
      if (session === undefined) throw new Error(`сессия не найдена: ${id}`)
      const turn = session.turns.find((item) => item.prompt !== null && item.prompt.trim() === options.question.trim()) ?? session.turns[0]
      return { id: session.id, createdAt: session.createdAt, turn, arm: turn.arm }
    }
    const on = pick(options.on)
    const off = pick(options.off)
    controlledPair = {
      question: on.turn.prompt,
      on: { ...on, aggregate: aggregate([on.turn]) },
      off: { ...off, aggregate: aggregate([off.turn]) },
      delta: delta(aggregate([on.turn]), aggregate([off.turn])),
    }
  }

  const injectionEstimates = allTurns.map((turn) => turn.injectionTokensEstimate).filter((tokens) => tokens > 0)
  const metrics = analyzeMetrics(options.db, options.namespace)
  if (typeof metrics.db === 'string') metrics.db = cleanPath(metrics.db)
  const safeGroups = crossArmPrompts.map((group) => ({ ...group, sessions: group.sessions.map(sessionLabel) }))
  const safePair = controlledPair === null
    ? null
    : {
        ...controlledPair,
        on: { ...controlledPair.on, id: sessionLabel(controlledPair.on.id) },
        off: { ...controlledPair.off, id: sessionLabel(controlledPair.off.id) },
      }
  const report = {
    generated_at: new Date().toISOString(),
    method: 'retrospective session-log analysis; not a fresh A/B (DSH not restarted), user prompts matched exactly',
    sanitized: 'home → ~, session ids → sha256 prefix; full ids stay only in the owner\'s ~/.dsh/sessions',
    sessions_root: cleanPath(options.sessions),
    workspace: cleanPath(options.workspace),
    session_count: sessions.length,
    turn_count: allTurns.length,
    question: options.question,
    matched_prompt: matched,
    cross_arm_prompts: safeGroups,
    controlled_pair: safePair,
    injection_stats: {
      turns_with_injection: injectionEstimates.length,
      max_tokens_estimate: injectionEstimates.length === 0 ? null : Math.max(...injectionEstimates),
      min_tokens_estimate: injectionEstimates.length === 0 ? null : Math.min(...injectionEstimates),
      token_estimate: 'chars/4, не usage',
    },
    metrics,
    sessions: sessions.map((session) => ({
      id: sessionLabel(session.id),
      cwd: cleanPath(session.cwd),
      createdAt: session.createdAt,
      turns: session.turns.length,
      arms: [...new Set(session.turns.map((turn) => turn.arm))],
      usage: aggregate(session.turns).usage,
      tools: aggregate(session.turns).tools,
      injectionMessages: session.turns.reduce((sum, turn) => sum + turn.injectionMessages, 0),
    })),
    turns: allTurns.map((turn) => ({
      sessionId: sessionLabel(turn.sessionId),
      createdAt: turn.createdAt,
      prompt: turn.prompt,
      arm: turn.arm,
      turn: turn.turn,
      durationMs: turn.durationMs,
      usage: turn.usage,
      toolCalls: turn.toolCalls,
      tools: turn.tools,
      retries: turn.retries,
      errors: turn.errors,
      errorReasons: turn.errorReasons,
      injectionTokensEstimate: turn.injectionTokensEstimate,
      reason: turn.reason,
    })),
  }
  // Для отчёта в репозиторий: 647 ходов дают сотни килобайт, а нужны агрегаты.
  if (options.summary) delete report.turns
  const json = JSON.stringify(report, null, 2)
  if (options.out !== '') writeFileSync(options.out, `${json}\n`)
  if (options.json) process.stdout.write(`${json}\n`)
  else process.stdout.write(`${render(report)}\n`)
  return report
}

const options = parseArgs(process.argv.slice(2))
if (options.help) {
  process.stdout.write('node scripts/live-ab-058.mjs [--sessions dir] [--workspace dir] [--db file] [--question text] [--on id --off id] [--out file] [--summary] [--json]\n')
  process.exit(0)
}
try {
  main(options)
} catch (error) {
  console.error(`live-ab-058: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
