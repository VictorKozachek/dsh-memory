/**
 * Парсер usage/событий DSH-сессии (задачи 045/046).
 *
 * События берутся из `session.ownEvents()` / `snapshotEvents()` (DSH Session),
 * fallback — `session.events`; usage лежит у `assistant/message`
 * (input/output/cacheRead/cacheWrite/total), инъекция памяти — `user/message`
 * с `source.kind: plugin:dsh-memory`, tool-вызовы — `tool/call`/content
 * `tool-call`. Модуль не делает модельных/сетевых вызовов.
 *
 * @module dsh-memory/usage
 */

import { estimateTokens } from './indexer.js'

/** Поля usage, которые суммируем. */
const USAGE_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'total']

/**
 * Нормализовать usage из разных форм (`inputTokens`/`input_tokens`).
 *
 * @param {unknown} usage — объект usage.
 * @returns {{ input: number, output: number, cacheRead: number, cacheWrite: number, total: number }} usage.
 */
export function normalizeUsage(usage) {
  const source = usage !== null && typeof usage === 'object' ? usage : {}
  const pick = (...keys) => {
    for (const key of keys) {
      const value = Number(source[key])
      if (Number.isFinite(value) && value >= 0) return value
    }
    return 0
  }
  const input = pick('inputTokens', 'input_tokens', 'input')
  const output = pick('outputTokens', 'output_tokens', 'output')
  const cacheRead = pick('cacheReadTokens', 'cache_read_tokens', 'cacheRead', 'cache_read')
  const cacheWrite = pick('cacheWriteTokens', 'cache_write_tokens', 'cacheWrite', 'cache_write')
  const total = pick('totalTokens', 'total_tokens', 'total') || input + output + cacheRead + cacheWrite
  return { input, output, cacheRead, cacheWrite, total }
}

/** Достать массив событий из значения метода/поля. */
function asEvents(value) {
  if (Array.isArray(value)) return value
  if (Array.isArray(value?.events)) return value.events
  if (value !== null && typeof value === 'object' && typeof value[Symbol.iterator] === 'function') return [...value]
  return []
}

/**
 * События DSH-сессии: ownEvents() → snapshotEvents() → session.events.
 *
 * У Session нет поля `events`; живой ход отдаёт методы. Функция не бросает:
 * ошибка метода — fallback к следующему источнику.
 *
 * @param {object} session — сессия.
 * @returns {Array<object>} события.
 */
export function sessionEvents(session) {
  for (const method of ['ownEvents', 'snapshotEvents']) {
    if (typeof session?.[method] !== 'function') continue
    try {
      const events = asEvents(session[method]())
      if (events.length > 0) return events
    } catch {
      // пробуем следующий источник
    }
  }
  return asEvents(session?.events)
}

/** Время события (мс) или null. */
export function eventTime(event) {
  for (const value of [event?.ts, event?.time, event?.timestamp, event?.data?.ts, event?.data?.timestamp]) {
    const date = typeof value === 'number' ? value : Date.parse(value)
    if (Number.isFinite(date)) return date
  }
  return null
}

/** Является ли user-сообщение инъекцией памяти. */
export function isMemoryInjection(message) {
  const kind = message?.source?.kind
  if (typeof kind !== 'string' || !kind.startsWith('plugin:dsh-memory')) return false
  const text = textOf(message)
  return text.includes('[memory]')
}

/** Текст сообщения/блока. */
function textOf(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  return content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n')
}

/** Названия tool-call из assistant content. */
function toolNamesFrom(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  return content.filter((part) => part?.type === 'tool-call' && typeof part.name === 'string').map((part) => part.name)
}

/**
 * Разобрать события сессии в нормализованные записи.
 *
 * @param {Array<object>} events — события сессии.
 * @returns {{ messages: object[], tools: string[], injections: number[], turns: Set<number>, models: Map<string, number>, usage: object }} разбор.
 */
export function parseSessionEvents(events = []) {
  const result = {
    messages: [],
    tools: [],
    injections: [],
    turns: new Set(),
    models: new Map(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
  const list = Array.isArray(events) ? events : []
  const contentTools = []
  const eventTools = []
  for (const event of list) {
    if (event?.type === 'assistant/message') {
      const data = event.data ?? event
      const message = data.message ?? data
      const usage = normalizeUsage(data.usage ?? message.usage ?? event.usage)
      for (const field of USAGE_FIELDS) result.usage[field] += usage[field]
      const turn = Number(data.turn ?? message.turn ?? event.turn)
      if (Number.isFinite(turn)) result.turns.add(turn)
      const model = message.source?.model ?? message.model ?? data.model ?? event.model
      if (typeof model === 'string' && model.trim() !== '') result.models.set(model, (result.models.get(model) ?? 0) + 1)
      contentTools.push(...toolNamesFrom(message))
      result.messages.push({ type: 'assistant', time: eventTime(event), usage, model: model ?? null })
      continue
    }
    if (event?.type === 'user/message') {
      const data = event.data ?? event
      if (isMemoryInjection(data)) {
        result.injections.push(estimateTokens(textOf(data)))
        result.messages.push({ type: 'injection', time: eventTime(event) })
      }
      continue
    }
    if (event?.type === 'turn/start') {
      const turn = Number(event.data?.turn ?? event.turn)
      if (Number.isFinite(turn)) result.turns.add(turn)
      continue
    }
    if (event?.type === 'tool/call' || event?.type === 'tool/result') {
      const name = event.data?.name ?? event.data?.toolName ?? event.name
      if (typeof name === 'string') eventTools.push(name)
    }
  }
  // Один источник: реальные tool/call точнее (assistant content дублирует их).
  // Если событий tool/call нет, используем content tool-call (старые логи).
  result.tools = eventTools.length > 0 ? eventTools : contentTools
  return result
}

/**
 * Отфильтровать события по периоду.
 *
 * @param {Array<object>} events — события.
 * @param {number|null} from — начало (мс).
 * @param {number|null} to — конец (мс).
 * @returns {Array<object>} события в периоде; события без времени остаются.
 */
export function filterEventsByPeriod(events = [], from = null, to = null) {
  return (Array.isArray(events) ? events : []).filter((event) => {
    const time = eventTime(event)
    if (time === null) return true
    if (from !== null && time < from) return false
    if (to !== null && time > to) return false
    return true
  })
}
