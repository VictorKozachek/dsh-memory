#!/usr/bin/env node
/**
 * CLI сравнения токенов: сессии с инъекцией памяти vs без (задача 045).
 *
 * Читает zstd-логи DSH (`~/.dsh/sessions/* / * /session.v4.jsonl.zstd`),
 * суммирует `assistant/message.data.usage`, классифицирует сессии по наличию
 * `user/message source.kind=plugin:dsh-memory`, считает tool read/grep/glob/bash.
 * Это историческое сравнение, не A/B: задачи сессий разные (см. docs).
 *
 * @module bin/token-compare
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

const USAGE = `token-compare — сессии с памятью vs без

Использование:
  token-compare [--sessions <каталог>] [--workspace <путь>] [--since YYYY-MM-DD]
                [--prices <prices.json>] [--json] [--report <файл.md>]

--sessions  корень сессий (по умолчанию ~/.dsh/sessions)
--workspace фильтр по cwd сессии (точный каталог или его подкаталог)
--since     только события не раньше даты
--prices    { "input": цена_за_1M, "output": ..., "cacheRead": ... }

Без zstd в PATH — понятная ошибка. Битые строки/файлы пропускаются.`

/** Разобрать аргументы. */
function parseArgs(argv) {
  const options = { sessions: join(homedir(), '.dsh', 'sessions'), workspace: null, since: null, prices: null, json: false, report: null }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') return { help: true }
    else if (arg === '--sessions') options.sessions = resolve(argv[++index] ?? '')
    else if (arg === '--workspace') options.workspace = resolve(argv[++index] ?? '')
    else if (arg === '--since') options.since = parseSince(argv[++index] ?? '')
    else if (arg === '--prices') options.prices = resolve(argv[++index] ?? '')
    else if (arg === '--report') options.report = resolve(argv[++index] ?? '')
    else if (arg === '--json') options.json = true
    else throw new Error(`неизвестный аргумент "${arg}"`)
  }
  return options
}

/** Дата `--since` в мс. */
function parseSince(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(String(value))
  if (match === null) throw new Error(`--since: ожидался YYYY-MM-DD, получено "${value}"`)
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  if (Number.isNaN(date.getTime())) throw new Error(`--since: неверная дата "${value}"`)
  return date.getTime()
}

/** Проверить zstd. */
function requireZstd() {
  const result = spawnSync('zstd', ['--version'], { encoding: 'utf8' })
  if (result.error?.code === 'ENOENT' || result.status !== 0) {
    throw new Error('token-compare: нужен zstd в PATH (zstd --version не выполнился)')
  }
}

/** Найти файлы логов. */
function findLogs(root) {
  if (!existsSync(root)) throw new Error(`token-compare: каталог сессий не найден: ${root}`)
  const files = []
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) visit(path)
      else if (entry.isFile() && (entry.name.endsWith('.jsonl.zstd') || entry.name.endsWith('.jsonl'))) files.push(path)
    }
  }
  visit(root)
  // Если есть zstd-версия, plain-дубликат не читаем.
  return files.filter((file) => !(file.endsWith('.jsonl') && existsSync(`${file}.zstd`))).sort()
}

/** Прочитать JSONL (zstd или plain). */
function readLines(file) {
  const text = file.endsWith('.zstd')
    ? execFileSync('zstd', ['-dc', file], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 })
    : readFileSync(file, 'utf8')
  return text.split('\n').filter((line) => line.trim() !== '')
}

/** Нормализовать usage. */
function usageOf(data) {
  const source = data !== null && typeof data === 'object' ? (data.usage ?? data.message?.usage ?? {}) : {}
  const number = (key) => Number.isFinite(Number(source[key])) && Number(source[key]) >= 0 ? Number(source[key]) : 0
  const input = number('inputTokens') || number('input_tokens') || number('input')
  const output = number('outputTokens') || number('output_tokens') || number('output')
  const cacheRead = number('cacheReadTokens') || number('cache_read_tokens') || number('cacheRead')
  const cacheWrite = number('cacheWriteTokens') || number('cache_write_tokens') || number('cacheWrite')
  const total = number('totalTokens') || number('total_tokens') || number('total') || input + output + cacheRead + cacheWrite
  return { input, output, cacheRead, cacheWrite, total }
}

/** Собрать сессию. */
function parseSession(file, options) {
  let cwd = ''
  let turns = new Set()
  let hasInjection = false
  let broken = 0
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  const tools = { read: 0, grep: 0, glob: 0, bash: 0 }
  for (const line of readLines(file)) {
    let event
    try {
      event = JSON.parse(line)
    } catch {
      broken += 1
      continue
    }
    if (event?.type === 'session') {
      cwd = String(event.cwd ?? '')
      continue
    }
    const time = Number(event?.time ?? event?.ts ?? event?.timestamp)
    if (options.since !== null && Number.isFinite(time) && time < options.since) continue
    if (event?.type === 'assistant/message') {
      const data = event.data ?? {}
      const turn = Number(data.turn ?? data.message?.turn)
      if (Number.isFinite(turn)) turns.add(turn)
      const u = usageOf(data)
      for (const key of Object.keys(usage)) usage[key] += u[key]
    } else if (event?.type === 'user/message') {
      const kind = event.data?.source?.kind
      if (typeof kind === 'string' && kind.startsWith('plugin:dsh-memory')) hasInjection = true
    } else if (event?.type === 'tool/call') {
      const name = String(event.data?.name ?? event.data?.toolName ?? '')
      for (const tool of Object.keys(tools)) if (name === tool || name.endsWith(`.${tool}`) || name.endsWith(`/${tool}`)) tools[tool] += 1
    }
  }
  if (options.workspace !== null && cwd !== options.workspace && !cwd.startsWith(`${options.workspace}/`)) return null
  return { file, id: basename(file, '.jsonl.zstd').replace(/\.jsonl$/u, ''), cwd, turns: turns.size, hasInjection, usage, tools, broken }
}

/** Сумма. */
function sum(items, selector) {
  return items.reduce((total, item) => total + selector(item), 0)
}

/** Стоимость. */
function cost(usage, prices) {
  if (prices === null) return null
  const per = (key) => Number(prices[key]) || 0
  return (usage.input * per('input') + usage.output * per('output') + usage.cacheRead * per('cacheRead') + usage.cacheWrite * per('cacheWrite')) / 1_000_000
}

/** Сформировать отчёт. */
function buildReport(sessions, prices) {
  const withMemory = sessions.filter((session) => session.hasInjection)
  const without = sessions.filter((session) => !session.hasInjection)
  const group = (items) => {
    const turns = sum(items, (session) => session.turns)
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    for (const session of items) for (const key of Object.keys(usage)) usage[key] += session.usage[key]
    return {
      sessions: items.length,
      turns,
      usage,
      avg: {
        input: turns === 0 ? 0 : usage.input / turns,
        output: turns === 0 ? 0 : usage.output / turns,
        total: turns === 0 ? 0 : usage.total / turns,
      },
      cacheReadShare: usage.total === 0 ? 0 : usage.cacheRead / usage.total,
      cost: cost(usage, prices),
      tools: items.reduce((acc, session) => {
        for (const key of Object.keys(session.tools)) acc[key] += session.tools[key]
        return acc
      }, { read: 0, grep: 0, glob: 0, bash: 0 }),
    }
  }
  const a = group(withMemory)
  const b = group(without)
  const delta = b.avg.total === 0 ? null : (a.avg.total - b.avg.total) / b.avg.total
  return { withMemory: a, without: b, delta }
}

/** Markdown. */
function renderMarkdown(report, sessions) {
  const pct = (value) => value === null ? '—' : `${(value * 100).toFixed(1)}%`
  const money = (value) => value === null ? '—' : value.toFixed(4)
  return `# Сравнение токенов: сессии с памятью vs без

Историческое сравнение DSH-сессий (не A/B). Сессии отличаются задачами;
надёжнее смотреть средние на ход и долю cache-read, точный вывод даёт A/B (044).

| Метрика | С памятью | Без памяти | Δ (с − без) |
|---|---:|---:|---:|
| Сессий | ${report.withMemory.sessions} | ${report.without.sessions} | — |
| Ходов | ${report.withMemory.turns} | ${report.without.turns} | — |
| Input, токенов | ${report.withMemory.usage.input} | ${report.without.usage.input} | — |
| Output, токенов | ${report.withMemory.usage.output} | ${report.without.usage.output} | — |
| CacheRead, токенов | ${report.withMemory.usage.cacheRead} | ${report.without.usage.cacheRead} | — |
| Total, токенов | ${report.withMemory.usage.total} | ${report.without.usage.total} | — |
| Средний input/ход | ${report.withMemory.avg.input.toFixed(1)} | ${report.without.avg.input.toFixed(1)} | ${pct(report.delta)} |
| Средний total/ход | ${report.withMemory.avg.total.toFixed(1)} | ${report.without.avg.total.toFixed(1)} | ${pct(report.delta)} |
| Cache-read доля | ${pct(report.withMemory.cacheReadShare)} | ${pct(report.without.cacheReadShare)} | — |
| Стоимость (если --prices) | ${money(report.withMemory.cost)} | ${money(report.without.cost)} | — |
| read/grep/glob/bash | ${report.withMemory.tools.read}/${report.withMemory.tools.grep}/${report.withMemory.tools.glob}/${report.withMemory.tools.bash} | ${report.without.tools.read}/${report.without.tools.grep}/${report.without.tools.glob}/${report.without.tools.bash} | — |

Сессий с битыми строками: ${sum(sessions, (session) => session.broken)}.
`
}

/** CLI. */
function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
    return
  }
  if (options.help) {
    console.log(USAGE)
    return
  }
  try {
    requireZstd()
    const files = findLogs(options.sessions)
    const sessions = []
    for (const file of files) {
      try {
        const parsed = parseSession(file, options)
        if (parsed !== null) sessions.push(parsed)
      } catch (error) {
        process.stderr.write(`token-compare: пропущен ${file}: ${error instanceof Error ? error.message : String(error)}\n`)
      }
    }
    const prices = options.prices === null ? null : JSON.parse(readFileSync(options.prices, 'utf8'))
    const report = buildReport(sessions, prices)
    const markdown = renderMarkdown(report, sessions)
    if (options.report !== null) writeFileSync(options.report, markdown)
    if (options.json) console.log(JSON.stringify({ sessions, report }, null, 2))
    else if (options.report === null) console.log(markdown)
    if (options.report !== null) console.log(`отчёт: ${options.report}`)
  } catch (error) {
    console.error(`token-compare: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

main()
