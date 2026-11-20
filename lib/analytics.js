/**
 * `/analytics` (задача 046): отчёт по текущей сессии за период.
 *
 * Читает события через session.ownEvents()/snapshotEvents() (fallback events)
 * и (опционально) метрики store; не вызывает
 * модель/сеть. Ошибки периода возвращаются подсказкой, не исключением.
 *
 * @module dsh-memory/analytics
 */

import { estimateTokens } from './indexer.js'
import { filterEventsByPeriod, parseSessionEvents, sessionEvents } from './usage.js'

/** Подсказка по аргументам. */
export const ANALYTICS_USAGE = 'Формат: /analytics [YYYY-MM-DD | YYYY-MM-DDTHH:MM] [YYYY-MM-DD | YYYY-MM-DDTHH:MM]'

/**
 * Разобрать период из rawInput.
 *
 * @param {string} rawInput — аргументы после команды.
 * @returns {{ from: number|null, to: number|null, error: string|null }} период.
 */
export function parseAnalyticsPeriod(rawInput = '') {
  const parts = String(rawInput ?? '').trim().split(/\s+/u).filter(Boolean)
  if (parts.length > 2) return { from: null, to: null, error: ANALYTICS_USAGE }
  const parse = (value, endOfDay) => {
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value)
    const dateTime = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/u.exec(value)
    if (dateOnly === null && dateTime === null) return null
    const [, year, month, day] = dateOnly ?? dateTime
    const hour = dateTime?.[4] ?? '00'
    const minute = dateTime?.[5] ?? '00'
    const second = dateTime?.[6] ?? '00'
    const date = new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second))
    if (Number.isNaN(date.getTime())) return null
    if (date.getFullYear() !== Number(year) || date.getMonth() !== Number(month) - 1 || date.getDate() !== Number(day)
      || date.getHours() !== Number(hour) || date.getMinutes() !== Number(minute) || date.getSeconds() !== Number(second)) return null
    if (dateOnly !== null && endOfDay) date.setHours(23, 59, 59, 999)
    return date.getTime()
  }
  if (parts.length === 0) return { from: null, to: null, error: null }
  const from = parse(parts[0], false)
  if (from === null) return { from: null, to: null, error: ANALYTICS_USAGE }
  if (parts.length === 1) return { from, to: parse(parts[0], true), error: null }
  const to = parse(parts[1], true)
  if (to === null || to < from) return { from: null, to: null, error: ANALYTICS_USAGE }
  return { from, to, error: null }
}

/**
 * Собрать отчёт.
 *
 * @param {object} session — сессия с `events`.
 * @param {string} [rawInput] — период.
 * @param {{ metrics?: Array<object> }} [options] — метрики store (dedupe/инъекции).
 * @returns {{ text: string, data: object }} отчёт.
 */
export function buildAnalytics(session, rawInput = '', { metrics = [] } = {}) {
  const period = parseAnalyticsPeriod(rawInput)
  if (period.error !== null) return { text: period.error, data: { error: period.error } }
  const events = filterEventsByPeriod(sessionEvents(session), period.from, period.to)
  const parsed = parseSessionEvents(events)
  const turns = parsed.turns.size
  const modelCalls = parsed.messages.filter((message) => message.type === 'assistant').length
  const injections = parsed.injections.length
  const injectedTokens = parsed.injections.reduce((sum, value) => sum + value, 0)
  const misses = Math.max(0, turns - injections)
  const periodMetrics = metrics.filter((metric) => {
    const ts = Number(metric?.ts)
    if (!Number.isFinite(ts)) return true
    if (period.from !== null && ts < period.from) return false
    if (period.to !== null && ts > period.to) return false
    return true
  })
  const deduped = periodMetrics.filter((metric) => metric?.event === 'search' && metric?.payload?.deduped === true).length
  const tools = {}
  for (const name of parsed.tools) {
    const key = ['read', 'grep', 'glob', 'bash'].find((tool) => name === tool || name.endsWith(`.${tool}`) || name.endsWith(`/${tool}`)) ?? name
    tools[key] = (tools[key] ?? 0) + 1
  }
  const models = [...parsed.models.entries()].sort((left, right) => right[1] - left[1])
  const avg = (value) => turns === 0 ? 0 : Math.round(value / turns)
  const usage = parsed.usage
  const lines = [
    `Analytics сессии ${session?.header?.id ?? session?.id ?? '(текущая)'}${period.from === null ? '' : ` за ${new Date(period.from).toISOString()} — ${new Date(period.to).toISOString()}`}`,
    `Ходы: ${turns}, вызовы модели: ${modelCalls}`,
    `Токены: input=${usage.input}, output=${usage.output}, cacheRead=${usage.cacheRead}, cacheWrite=${usage.cacheWrite}, total=${usage.total}`,
    `Средние на ход: input=${avg(usage.input)}, output=${avg(usage.output)}, total=${avg(usage.total)}`,
    `Память: инъекций ${injections}, токенов добавлено ≈${injectedTokens}, dedupe=${deduped}, ходов без инъекции=${misses}`,
    `Инструменты: ${Object.entries(tools).map(([name, count]) => `${name}=${count}`).join(', ') || '—'}`,
    `Модели: ${models.map(([name, count]) => `${name}×${count}`).join(', ') || '—'}`,
  ]
  if (usage.total === 0 && modelCalls === 0) lines.push('usage: нет данных о токенах (пустая сессия или старый лог)')
  return {
    text: lines.join('\n'),
    data: { turns, modelCalls, usage, injections, injectedTokens, deduped, misses, tools, models, from: period.from, to: period.to },
  }
}

/**
 * Handler счётчика токенов для команды.
 *
 * @param {object} input — invocation команды.
 * @param {{ storeFor?: Function, log?: Function }} [options] — зависимости.
 * @returns {Promise<string>} текст отчёта.
 */
export async function analyticsCommand(input = {}, { storeFor, log = () => {} } = {}) {
  try {
    const agent = input?.invocation?.agent ?? input?.agent
    const session = agent?.session ?? input?.session
    const rawInput = input?.rawInput ?? input?.input ?? ''
    let metrics = []
    try {
      const store = typeof storeFor === 'function'
        ? storeFor(session?.header?.cwd ?? process.cwd())
        : null
      if (store && typeof store.listMetrics === 'function') metrics = store.listMetrics({ event: 'search' })
    } catch (error) {
      log('debug', `analytics: метрики недоступны: ${error instanceof Error ? error.message : String(error)}`)
    }
    return buildAnalytics(session, rawInput, { metrics }).text
  } catch (error) {
    log('warn', `analytics: отчёт не собран: ${error instanceof Error ? error.message : String(error)}`)
    return 'Analytics: не удалось прочитать сессию; попробуйте ещё раз.'
  }
}

/** Экспорт для тестов/045. */
export { estimateTokens }
