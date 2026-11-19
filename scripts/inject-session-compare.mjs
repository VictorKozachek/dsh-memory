/**
 * Сравнить две живые сессии DSH с inject on/off (задача 042).
 *
 * Вход — JSON-экспорт сессий:
 *   { "turns": [{ "question": "...", "input_tokens": 123, "read_calls": 2,
 *                 "grep_calls": 1, "tokens_saved_estimate": 50 }, ...] }
 *
 * Вопросы в on/off должны совпадать по порядку. Скрипт печатает таблицу и
 * markdown-отчёт; сам сессии не запускает (живой прогон — вручную).
 *
 * @module scripts/inject-session-compare
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

/** Разобрать аргументы. */
function parseArgs(argv) {
  const options = { on: '', off: '', report: '' }
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (value === '--help' || value === '-h') return { help: true }
    else if (value === '--on') options.on = resolve(argv[++index] ?? '')
    else if (value === '--off') options.off = resolve(argv[++index] ?? '')
    else if (value === '--report') options.report = resolve(argv[++index] ?? '')
    else throw new Error(`неизвестный аргумент "${value}"`)
  }
  if (options.on === '' || options.off === '') throw new Error('нужны --on <session.json> и --off <session.json>')
  return options
}

/** Прочитать и провалидировать сессию. */
function loadSession(file) {
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(parsed?.turns) || parsed.turns.length === 0) throw new Error(`${file}: нужен непустой turns[]`)
  return parsed.turns.map((turn, index) => {
    if (typeof turn?.question !== 'string' || turn.question.trim() === '') throw new Error(`${file}: turns[${index}].question пуст`)
    const number = (value, fallback = 0) => Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : fallback
    return {
      question: turn.question,
      inputTokens: number(turn.input_tokens),
      readCalls: number(turn.read_calls),
      grepCalls: number(turn.grep_calls),
      tokensSaved: number(turn.tokens_saved_estimate),
    }
  })
}

/** Сумма поля. */
const sum = (turns, field) => turns.reduce((total, turn) => total + turn[field], 0)

/** Отрисовать отчёт. */
function render({ on, off, onFile, offFile }) {
  if (on.length !== off.length) throw new Error(`разное число вопросов: on=${on.length}, off=${off.length}`)
  for (let index = 0; index < on.length; index += 1) {
    if (on[index].question !== off[index].question) throw new Error(`вопрос ${index + 1} не совпадает`)
  }
  const totals = {
    onInput: sum(on, 'inputTokens'), offInput: sum(off, 'inputTokens'),
    onRead: sum(on, 'readCalls'), offRead: sum(off, 'readCalls'),
    onGrep: sum(on, 'grepCalls'), offGrep: sum(off, 'grepCalls'),
    onSaved: sum(on, 'tokensSaved'), offSaved: sum(off, 'tokensSaved'),
  }
  const rows = on.map((turn, index) => `| ${index + 1} | ${escapeCell(turn.question)} | ${turn.inputTokens} | ${off[index].inputTokens} | ${turn.readCalls} | ${off[index].readCalls} | ${turn.tokensSaved} |`)
  return `# Живой замер инъекции памяти (inject on/off)

Источники: \`${onFile}\` (inject on), \`${offFile}\` (inject off).
Вопросов: ${on.length}. Это результат сравнения сессий на одинаковых вопросах;
скрипт не подменяет живой прогон и не считает токены заново — он агрегирует
экспорт хоста.

| Метрика | inject on | inject off | Δ (on − off) |
|---|---:|---:|---:|
| Входные токены | ${totals.onInput} | ${totals.offInput} | ${totals.onInput - totals.offInput} |
| read-вызовы | ${totals.onRead} | ${totals.offRead} | ${totals.onRead - totals.offRead} |
| grep-вызовы | ${totals.onGrep} | ${totals.offGrep} | ${totals.onGrep - totals.offGrep} |
| tokens_saved_estimate | ${totals.onSaved} | ${totals.offSaved} | ${totals.onSaved - totals.offSaved} |

## По вопросам

| # | Вопрос | input on | input off | read on | read off | saved on |
|---:|---|---:|---:|---:|---:|---:|
${rows.join('\n')}

## Вывод

Сравнение фиксирует фактический расход сессии с инъекцией и без неё. Если
\`input on\` не ниже \`input off\`, инъекция не экономит контекст на этом наборе;
если read/grep падают — L1 заменяет инструментальный поиск. Порог/решение
фиксирует владелец задачи.
`
}

/** Экранировать ячейку markdown. */
function escapeCell(value) {
  return String(value).replace(/\|/gu, '\\|').replace(/\n/gu, ' ')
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
    console.log('node scripts/inject-session-compare.mjs --on <on.json> --off <off.json> [--report <md>]')
    return
  }
  try {
    const on = loadSession(options.on)
    const off = loadSession(options.off)
    const markdown = render({ on, off, onFile: options.on, offFile: options.off })
    if (options.report !== '') writeFileSync(options.report, markdown)
    else console.log(markdown)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

main()
