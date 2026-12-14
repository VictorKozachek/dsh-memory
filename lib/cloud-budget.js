/**
 * Local-first: облачный бюджет и метрики экономии (задача 084).
 *
 * «Super memory» — это не только поиск, а маршрутизатор ответов:
 * L1-ответ (verified answer) → L2 (локальный пресет, если настроен) →
 * облачный L3 (host AgentLoop) только как fallback. Здесь — учёт облачных
 * вызовов и бюджет на окно (по namespace = тенанту), а также сводка экономии:
 * `cloud_calls`, `cloud_calls_avoided`, `local_l2_share`, `l1_answer_share`,
 * `cloud_tokens`, `cost_per_query`.
 *
 * Сеть здесь не используется: модуль только считает события `economy` в
 * `metrics` и классифицирует провайдеров по имени (local/облако).
 *
 * @module dsh-memory/cloud-budget
 */

/** Дефолты секции `cloud_budget`. */
export const CLOUD_BUDGET_DEFAULTS = Object.freeze({
  enabled: false,
  max_calls: 100,
  window_ms: 24 * 60 * 60 * 1_000,
  local_providers: ['local', 'local-onnx', 'ollama', 'llm-local'],
  l3_cloud: true,
  price_in_per_1k: 0,
  price_out_per_1k: 0,
  exhausted_message: 'Облачный бюджет на этот период исчерпан — отвечаю без облачной модели. Повторите позже или увеличьте лимит.',
})

/**
 * Разрешить секцию `cloud_budget` из конфига плагина (дефолты + валидные поля).
 * Валидацию с предупреждениями делает `config.js`; здесь — безопасный фолбэк.
 *
 * @param {object} [config] — конфиг плагина.
 * @returns {{ enabled: boolean, max_calls: number, window_ms: number, local_providers: string[], l3_cloud: boolean, price_in_per_1k: number, price_out_per_1k: number, exhausted_message: string }} настройки.
 */
export function resolveCloudBudget(config = {}) {
  const section = config?.cloud_budget ?? {}
  const maxCalls = Number(section.max_calls)
  const windowMs = Number(section.window_ms)
  const priceIn = Number(section.price_in_per_1k)
  const priceOut = Number(section.price_out_per_1k)
  const localProviders = Array.isArray(section.local_providers) && section.local_providers.length > 0
    ? section.local_providers.filter((item) => typeof item === 'string' && item.trim() !== '')
    : [...CLOUD_BUDGET_DEFAULTS.local_providers]
  return {
    enabled: section.enabled === true,
    max_calls: Number.isSafeInteger(maxCalls) && maxCalls >= 0 ? maxCalls : CLOUD_BUDGET_DEFAULTS.max_calls,
    window_ms: Number.isSafeInteger(windowMs) && windowMs > 0 ? windowMs : CLOUD_BUDGET_DEFAULTS.window_ms,
    local_providers: localProviders,
    l3_cloud: section.l3_cloud !== false,
    price_in_per_1k: Number.isFinite(priceIn) && priceIn >= 0 ? priceIn : CLOUD_BUDGET_DEFAULTS.price_in_per_1k,
    price_out_per_1k: Number.isFinite(priceOut) && priceOut >= 0 ? priceOut : CLOUD_BUDGET_DEFAULTS.price_out_per_1k,
    exhausted_message: typeof section.exhausted_message === 'string' && section.exhausted_message.trim() !== ''
      ? section.exhausted_message
      : CLOUD_BUDGET_DEFAULTS.exhausted_message,
  }
}

/**
 * Локальный ли провайдер модели (не облако). Сравнение по имени, регистр не
 * важен; `local-*`/`ollama` — локальные, всё остальное считается облаком
 * (консервативно: неизвестный провайдер = расход денег).
 *
 * @param {unknown} provider — имя провайдера из пресета (`ollama`, `deepseek-official`, ...).
 * @param {string[]} [localProviders] — локальные имена (дефолт `CLOUD_BUDGET_DEFAULTS.local_providers`).
 * @returns {boolean} true — локальный.
 */
export function isLocalProvider(provider, localProviders = CLOUD_BUDGET_DEFAULTS.local_providers) {
  const name = String(provider ?? '').trim().toLowerCase()
  if (name === '') return false
  const list = Array.isArray(localProviders) ? localProviders : []
  return list.some((item) => {
    const local = String(item ?? '').trim().toLowerCase()
    return local !== '' && (name === local || name.startsWith(`${local}-`))
  })
}

/**
 * Состояние облачного бюджета namespace за окно: сумма `cloud_calls` из
 * событий `economy` этого namespace (тенанта) в пределах `window_ms`.
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @param {{ namespace?: string, now?: number, max_calls?: number, window_ms?: number }} [options] — параметры.
 * @returns {{ enabled: boolean, used: number, limit: number, remaining: number, exhausted: boolean, reset_at: number }} статус.
 */
export function cloudBudgetStatus(store, { namespace = store?.namespace, now = Date.now(), max_calls: maxCalls = CLOUD_BUDGET_DEFAULTS.max_calls, window_ms: windowMs = CLOUD_BUDGET_DEFAULTS.window_ms } = {}) {
  const limit = Number.isSafeInteger(maxCalls) && maxCalls >= 0 ? maxCalls : CLOUD_BUDGET_DEFAULTS.max_calls
  const window = Number.isSafeInteger(windowMs) && windowMs > 0 ? windowMs : CLOUD_BUDGET_DEFAULTS.window_ms
  const since = now - window
  let used = 0
  let oldest = null
  try {
    for (const row of store.listMetrics({ event: 'economy' })) {
      if (row.ts < since) continue
      const payload = row.payload ?? {}
      if (String(payload.namespace ?? '') !== String(namespace ?? '')) continue
      const calls = Number(payload.cloud_calls)
      if (!Number.isFinite(calls) || calls <= 0) continue
      used += calls
      if (oldest === null || row.ts < oldest) oldest = row.ts
    }
  } catch {
    // Метрики недоступны — считаем, что бюджет не израсходован: ход не ломаем.
    used = 0
  }
  return {
    enabled: true,
    used,
    limit,
    remaining: Math.max(0, limit - used),
    exhausted: used >= limit,
    reset_at: oldest === null ? now + window : oldest + window,
  }
}

/**
 * Записать событие `economy` (расход облака и экономия хода). Ошибка метрики
 * не должна ломать ход.
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @param {Record<string, unknown>} payload — поля события.
 * @returns {boolean} удалось ли записать.
 */
export function recordEconomyMetric(store, payload) {
  try {
    if (!store || typeof store.recordMetric !== 'function') return false
    store.recordMetric('economy', payload)
    return true
  } catch {
    return false
  }
}

/**
 * Сводка экономии по событиям `economy` namespace. Доли — по числу ходов,
 * `cost_per_query` — средняя оценка стоимости облака на ход (по ценам из
 * события; цены задаются конфигом `cloud_budget.price_*_per_1k`).
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @param {{ namespace?: string }} [options] — namespace (тенант).
 * @returns {{ turns: number, cloud_calls: number, cloud_calls_avoided: number, local_l2_share: number, l1_answer_share: number, local_l2_turns: number, l1_answer_turns: number, cloud_tokens_in: number, cloud_tokens_out: number, cloud_tokens: number, cost_usd: number, cost_per_query: number, budget_exhausted: number, budget_degraded: number }} сводка.
 */
export function economySummary(store, { namespace = store?.namespace } = {}) {
  const summary = {
    turns: 0,
    cloud_calls: 0,
    cloud_calls_avoided: 0,
    local_l2_share: 0,
    l1_answer_share: 0,
    local_l2_turns: 0,
    l1_answer_turns: 0,
    cloud_tokens_in: 0,
    cloud_tokens_out: 0,
    cloud_tokens: 0,
    cost_usd: 0,
    cost_per_query: 0,
    budget_exhausted: 0,
    budget_degraded: 0,
  }
  let events = []
  try {
    events = store.listMetrics({ event: 'economy' }).filter((row) => String(row.payload?.namespace ?? '') === String(namespace ?? ''))
  } catch {
    events = []
  }
  for (const row of events) {
    const payload = row.payload ?? {}
    summary.turns += 1
    const calls = Number(payload.cloud_calls)
    if (Number.isFinite(calls) && calls > 0) summary.cloud_calls += calls
    if (payload.cloud_calls_avoided === true || Number(payload.cloud_calls_avoided) >= 1) summary.cloud_calls_avoided += 1
    if (payload.local_l2 === true) summary.local_l2_turns += 1
    if (payload.l1_answer === true) summary.l1_answer_turns += 1
    const tokensIn = Number(payload.cloud_tokens_in)
    const tokensOut = Number(payload.cloud_tokens_out)
    if (Number.isFinite(tokensIn) && tokensIn > 0) summary.cloud_tokens_in += tokensIn
    if (Number.isFinite(tokensOut) && tokensOut > 0) summary.cloud_tokens_out += tokensOut
    const cost = Number(payload.cost_usd)
    if (Number.isFinite(cost) && cost > 0) summary.cost_usd += cost
    if (payload.budget_exhausted === true) summary.budget_exhausted += 1
    if (payload.budget_degraded === true) summary.budget_degraded += 1
  }
  summary.cloud_tokens = summary.cloud_tokens_in + summary.cloud_tokens_out
  summary.local_l2_share = summary.turns === 0 ? 0 : round(summary.local_l2_turns / summary.turns)
  summary.l1_answer_share = summary.turns === 0 ? 0 : round(summary.l1_answer_turns / summary.turns)
  summary.cost_per_query = summary.turns === 0 ? 0 : round(summary.cost_usd / summary.turns)
  summary.cost_usd = round(summary.cost_usd)
  return summary
}

/** Округление до 4 знаков. */
function round(value) {
  return Math.round(value * 10_000) / 10_000
}
