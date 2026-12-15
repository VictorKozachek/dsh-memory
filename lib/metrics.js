/**
 * `memory.stats` и события `metrics` (задача 007).
 *
 * Схема §5.1 хранит события строкой `metrics(ts, event, payload)`. Здесь —
 * контракт событий и сводка:
 * - `search` — `{ query_hash, hits, latency_ms, tokens_saved }`;
 * - `write` — `{ kind, status, deduped, sources_count }`;
 * - `verify` — `{ id, verified_by, days_since_created }`;
 * - `route` (задача 011) — `{ layer, reason, tokens_saved_estimate, injected_tokens }`;
 * - `dispatch` (задача 028) — `{ subtopics, roles, durations_ms, strategy, fallback, reason, latency_ms }`
 *   без текста запроса/ответов.
 *
 * Семантика экономии (решение диспетчера по 011): L1-инъекция — это **расход**
 * на контекст (`injected_tokens`), а не экономия, поэтому у L1
 * `tokens_saved_estimate = 0`. Экономия появляется только там, где ход
 * обслужен L2 вместо L3 (012/017) и подтверждена бенчмарком 015. `memory.stats`
 * отдаёт `hit_rate` (доля поисков с попаданиями), `injected_tokens` (расход на
 * инъекции, повторные снапшоты копятся) и `tokens_saved_estimate` (по L2/L3
 * route-событиям; в MVP — 0 до калибровки). Пустая база и отсутствие событий
 * дают нули, а не `NaN`/исключение. Запись метрик — вспомогательная: ошибка
 * записи не должна ронять сам инструмент (риск из PLAN.md «плагин молчит при
 * ошибке»), поэтому вызывающие оборачивают её в try/catch (см.
 * `search`/`write`/`verify`).
 *
 * @module dsh-memory/metrics
 */

import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'

import { economySummary } from './cloud-budget.js'
import { estimateTokens } from './indexer.js'
import { quotaStatus } from './quota.js'

/** Типы событий памяти (спека §10; `route` — 011, `dispatch` — 028). */
export const METRIC_EVENTS = Object.freeze(['search', 'write', 'verify', 'route', 'dispatch', 'ab', 'economy', 'write_rate_limited', 'archive', 'write_blocked', 'write_quota_exceeded', 'source_changed', 'source_gone'])

/** Слои каскада, которые пишутся в `route` (спека §10). */
export const ROUTE_LAYERS = Object.freeze(['L1', 'L2', 'L2-attempt', 'L3'])

/**
 * Хэш запроса для метрик: нормализованный текст (trim, нижний регистр,
 * схлопнутые пробелы) → sha256 hex. Сам текст запроса в metrics не пишется.
 *
 * @param {string} query — запрос.
 * @returns {string} hex-хэш.
 */
export function queryHash(query) {
  const normalized = String(query ?? '').trim().toLowerCase().replace(/\s+/gu, ' ')
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

/**
 * Оценить, сколько токенов сэкономил поиск: сумма оценок длины сниппетов,
 * которые получил вызывающий (полный текст в сниппет не попадает).
 *
 * @param {ReadonlyArray<{ snippet?: string }>} results — результаты поиска.
 * @returns {number} оценка токенов.
 */
export function estimateSavedTokens(results) {
  let saved = 0
  for (const result of results) saved += estimateTokens(result?.snippet ?? '')
  return saved
}

/**
 * Записать решение каскада (`route`) в `metrics`: слой, причина, оценка
 * сэкономленных токенов (спека §10) и — по решению диспетчера для 011 —
 * `injected_tokens`: сколько токенов инъекция памяти добавила в историю хода.
 * L1-инъекция — это расход, поэтому у L1 `tokens_saved_estimate = 0`, а
 * `injected_tokens` растёт. Экономия возможна только на L2 (ход обслужен
 * дешёвой сабмоделью вместо основной L3, 012/017), поэтому ненулевой savings у
 * L1/L3 — ошибка контракта: иначе ответ основной модели засчитался бы как
 * экономия. Решение принимает вызывающий слой; функция валидирует и пишет.
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @param {object} decision — решение каскада.
 * @param {'L1' | 'L2' | 'L2-attempt' | 'L3'} decision.layer — слой, который ответил (L2-attempt — попытка L2).
 * @param {string} decision.reason — почему выбран слой (короткая строка).
 * @param {number} decision.tokensSavedEstimate — экономия (≥ 0); у L1/L3 обязана быть 0.
 * @param {number} [decision.injectedTokens] — токены инъекции памяти в ход (≥ 0, по умолчанию 0).
 * @param {number} [decision.latencyMs] — длительность попытки L2 (только для L2-attempt).
 * @param {string} [decision.raw] — первые символы сырого ответа L2.
 * @param {string} [decision.parsedStatus] — ANSWER/NO_ANSWER/ERROR после разбора.
 * @returns {{ layer: 'L1' | 'L2' | 'L2-attempt' | 'L3', reason: string, tokens_saved_estimate: number, injected_tokens: number, latency_ms?: number, raw?: string, parsed_status?: string }} записанный payload.
 */
export function recordRouteMetric(store, { layer, reason, tokensSavedEstimate, injectedTokens = 0, latencyMs, raw, parsedStatus, sources } = {}) {
  if (!store || typeof store.recordMetric !== 'function') {
    throw new TypeError('dsh-memory: recordRouteMetric нужен открытый store')
  }
  if (!ROUTE_LAYERS.includes(layer)) {
    throw new TypeError(`dsh-memory: layer должен быть ${ROUTE_LAYERS.join(' | ')}; получено ${JSON.stringify(layer)}`)
  }
  if (typeof reason !== 'string' || reason.trim() === '') {
    throw new TypeError('dsh-memory: route.reason должен быть непустой строкой')
  }
  const saved = Number(tokensSavedEstimate)
  if (!Number.isFinite(saved) || saved < 0) {
    throw new TypeError('dsh-memory: tokens_saved_estimate должен быть числом ≥ 0')
  }
  if (layer !== 'L2' && layer !== 'L2-attempt' && Math.round(saved) > 0) {
    throw new TypeError('dsh-memory: экономия возможна только на L2 (L1 — расход, L3 — основная модель); savings у L1/L3 должен быть 0')
  }
  const injected = Number(injectedTokens)
  if (!Number.isFinite(injected) || injected < 0) {
    throw new TypeError('dsh-memory: injected_tokens должен быть числом ≥ 0')
  }

  const payload = {
    layer,
    reason: reason.trim(),
    tokens_saved_estimate: Math.round(saved),
    injected_tokens: Math.round(injected),
  }
  if (Number.isFinite(Number(latencyMs)) && Number(latencyMs) >= 0) payload.latency_ms = Math.round(Number(latencyMs))
  if (typeof raw === 'string') payload.raw = raw.slice(0, 200)
  if (typeof parsedStatus === 'string' && parsedStatus !== '') payload.parsed_status = parsedStatus
  if (Array.isArray(sources) && sources.length > 0) payload.sources = sources.slice(0, 20).map((source) => ({
    source: String(source?.source ?? '(none)').slice(0, 300),
    tokens: Math.max(0, Math.trunc(Number(source?.tokens) || 0)),
    entry_id: Number.isSafeInteger(source?.entry_id) ? source.entry_id : null,
    hash: typeof source?.hash === 'string' ? source.hash.slice(0, 64) : null,
    source_path: typeof source?.source_path === 'string' ? source.source_path.slice(0, 300) : null,
    source_ref: typeof source?.source_ref === 'string' ? source.source_ref.slice(0, 300) : null,
    kind: typeof source?.kind === 'string' ? source.kind.slice(0, 40) : null,
  }))
  store.recordMetric('route', payload)
  return payload
}

/**
 * Записать событие `dispatch` (028): сколько подтем, какие роли, сколько
 * заняла каждая роль, стратегия, fallback и причина. Текст запроса/ответов не
 * пишется — только имена ролей и числа.
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @param {object} event — данные диспетчера.
 * @param {number} event.subtopics — число подтем.
 * @param {string[]} [event.roles] — роли, участвовавшие в ходе.
 * @param {Record<string, number>} [event.durationsMs] — длительность по ролям.
 * @param {string} [event.strategy] — стратегия агрегации.
 * @param {boolean} [event.fallback] — ушёл ли ход на L3.
 * @param {string} [event.reason] — причина решения/fallback.
 * @param {number} [event.latencyMs] — общая длительность диспетчера.
 * @returns {object} записанный payload.
 */
export function recordDispatchMetric(store, {
  subtopics,
  roles = [],
  durationsMs = {},
  strategy = 'priority',
  fallback = false,
  reason = '',
  latencyMs = 0,
} = {}) {
  if (!store || typeof store.recordMetric !== 'function') {
    throw new TypeError('dsh-memory: recordDispatchMetric нужен открытый store')
  }
  const durations = {}
  for (const [role, value] of Object.entries(durationsMs ?? {})) {
    const number = Number(value)
    if (typeof role === 'string' && role.trim() !== '' && Number.isFinite(number) && number >= 0) {
      durations[role.trim()] = Math.round(number)
    }
  }
  const payload = {
    subtopics: Math.max(0, Math.trunc(Number(subtopics) || 0)),
    roles: [...new Set((Array.isArray(roles) ? roles : []).filter((role) => typeof role === 'string' && role.trim() !== '').map((role) => role.trim()))],
    durations_ms: durations,
    strategy: typeof strategy === 'string' && strategy.trim() !== '' ? strategy.trim() : 'priority',
    fallback: Boolean(fallback),
    reason: typeof reason === 'string' ? reason.trim().slice(0, 200) : '',
    latency_ms: Math.max(0, Math.round(Number(latencyMs) || 0)),
  }
  store.recordMetric('dispatch', payload)
  return payload
}

/**
 * Записать событие `search`.
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @param {object} event — данные события.
 * @param {string} event.query — исходный запрос (в метрику идёт только хэш).
 * @param {number} event.hits — сколько записей вернул поиск.
 * @param {number} event.latencyMs — длительность поиска, мс.
 * @param {number} [event.tokensSaved] — оценка сэкономленных токенов.
 * @param {boolean} [event.injected] — попал ли блок памяти в ход (спека §10).
 * @param {boolean} [event.deduped] — блок пропущен как дубликат (042).
 * @returns {void}
 */
export function recordSearchMetric(store, { query, hits, latencyMs, tokensSaved = 0, injected = false, deduped = false, sources = [] }) {
  store.recordMetric('search', {
    query_hash: queryHash(query),
    hits: Math.max(0, Math.trunc(Number(hits) || 0)),
    latency_ms: Math.max(0, Number(latencyMs) || 0),
    tokens_saved: Math.max(0, Math.trunc(Number(tokensSaved) || 0)),
    injected: Boolean(injected),
    deduped: Boolean(deduped),
    sources: Array.isArray(sources) ? sources.slice(0, 20).map((source) => ({
      source: String(source?.source ?? '(none)').slice(0, 300),
      tokens: Math.max(0, Math.trunc(Number(source?.tokens) || 0)),
      entry_id: Number.isSafeInteger(source?.entry_id) ? source.entry_id : null,
      hash: typeof source?.hash === 'string' ? source.hash.slice(0, 64) : null,
      source_path: typeof source?.source_path === 'string' ? source.source_path.slice(0, 300) : null,
      source_ref: typeof source?.source_ref === 'string' ? source.source_ref.slice(0, 300) : null,
      kind: typeof source?.kind === 'string' ? source.kind.slice(0, 40) : null,
    })) : [],
  })
}

/**
 * Записать событие `write`.
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @param {object} event — данные события.
 * @param {string} event.kind — тип записи.
 * @param {string} event.status — итоговый статус записи.
 * @param {boolean} event.deduped — был ли это дубль по hash.
 * @param {number} event.sourcesCount — сколько источников пришло.
 * @returns {void}
 */
export function recordWriteMetric(store, { kind, status, deduped, sourcesCount }) {
  store.recordMetric('write', {
    kind,
    status,
    deduped: Boolean(deduped),
    sources_count: Math.max(0, Math.trunc(Number(sourcesCount) || 0)),
  })
}

/**
 * Записать событие `verify`.
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @param {object} event — данные события.
 * @param {number} event.id — идентификатор записи.
 * @param {string} event.verifiedBy — кто подтвердил.
 * @param {number} event.daysSinceCreated — сколько дней прожила запись до подтверждения.
 * @returns {void}
 */
export function recordVerifyMetric(store, { id, verifiedBy, daysSinceCreated }) {
  store.recordMetric('verify', {
    id,
    verified_by: verifiedBy,
    days_since_created: Math.max(0, Math.trunc(Number(daysSinceCreated) || 0)),
  })
}

/**
 * Записать результат A/B-замера (задача 058) как подтверждённую экономию
 * **чтения/шагов**, а не как оценку длины сниппетов. Только это событие
 * формирует `saved_retrieval_tokens`; без него honest-статистика показывает 0.
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @param {object} result — результат замера.
 * @param {number} result.savedTokens — подтверждённая экономия (> 0), токены.
 * @param {number} [result.tasks] — сколько задач покрыто замером.
 * @param {string} [result.source] — ссылка на отчёт/карточку, ≤ 120 символов.
 * @returns {{ saved_tokens: number, tasks: number, source: string }} записанный payload.
 */
export function recordAbMetric(store, { savedTokens, tasks = 0, source = '' } = {}) {
  if (!store || typeof store.recordMetric !== 'function') {
    throw new TypeError('dsh-memory: recordAbMetric нужен открытый store')
  }
  const saved = Number(savedTokens)
  if (!Number.isFinite(saved) || saved < 0) {
    throw new TypeError('dsh-memory: ab.saved_tokens должен быть числом ≥ 0')
  }
  const payload = {
    saved_tokens: Math.round(saved),
    tasks: Math.max(0, Math.trunc(Number(tasks) || 0)),
    source: String(source ?? '').slice(0, 120),
  }
  store.recordMetric('ab', payload)
  return payload
}

/**
 * Сводка памяти: записи, статусы, честный учёт токенов и качество поиска.
 *
 * Экономия разделена на два независимых источника:
 * - `saved_route_tokens` — ход обслужен L2 вместо L3 (route-события);
 * - `saved_retrieval_tokens` — подтверждённое A/B-замером предотвращённое
 *   чтение/шаги (`ab`-события, см. {@link recordAbMetric}).
 *
 * `tokens_saved_estimate` оставлен как алиас `saved_route_tokens` для старых
 * клиентов. Сниппеты поиска экономией не считаются: это расход контекста.
 * `net_tokens = saved_route + saved_retrieval - injected_tokens` и может быть
 * отрицательным — так и должно быть, пока экономия не доказана.
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @returns {{
 *   entries: number,
 *   archived: number,
 *   by_status: { draft: number, verified: number, stale: number },
 *   by_author: Record<string, number>,
 *   class_counts: Record<string, number>,
 *   by_source: Record<string, number>,
 *   by_namespace: Record<string, number>,
 *   indexer_chunks: number,
 *   knowledge_entries: number,
 *   knowledge_verified: number,
 *   knowledge_draft: number,
 *   drafts_aged: number,
 *   writes_24h: number,
 *   quota_limit: number,
 *   quota_remaining: number,
 *   quota_reset_at: number,
 *   namespace: string,
 *   db_bytes: number,
 *   hit_rate: number,
 *   search_count: number,
 *   search_hits: number,
 *   avg_search_ms: number | null,
 *   p50_search_ms: number | null,
 *   p95_search_ms: number | null,
 *   top_misses: Array<{ query_hash: string, count: number, last_ts: number }>,
 *   injected_tokens: number,
 *   by_source_tokens: Record<string, number>,
 *   saved_route_tokens: number,
 *   saved_retrieval_tokens: number,
 *   saved_basis: 'route' | 'ab' | 'none',
 *   net_tokens: number,
 *   tokens_saved_estimate: number,
 *   dispatch: { count: number, fallback_rate: number, p50_ms: number | null, p95_ms: number | null, by_role: Record<string, { count: number, p50_ms: number | null, p95_ms: number | null }> },
 *   economy: { turns: number, cloud_calls: number, cloud_calls_avoided: number, local_l2_share: number, l1_answer_share: number, cloud_tokens: number, cost_per_query: number, budget_exhausted: number, budget_degraded: number },
 *   consolidation: { auto_verified: number, trusted: number, draft: number, rejected: number, demoted: number, by_rule: Record<string, number> }
 * }} сводка.
 */
export function memoryStats(store, { now = Date.now(), draftAgeDays = 7, quotaLimit = 200, quotaKey = store?.namespace } = {}) {
  if (!store || typeof store.countEntries !== 'function' || typeof store.listMetrics !== 'function') {
    throw new TypeError('dsh-memory: memory.stats нужен открытый store (см. lib/store.js)')
  }

  const byStatus = { draft: 0, verified: 0, stale: 0 }
  for (const row of store.countEntriesByStatus()) {
    if (Object.hasOwn(byStatus, row.status)) byStatus[row.status] = row.count
  }

  const byAuthor = {}
  if (typeof store.countEntriesByAuthor === 'function') {
    for (const row of store.countEntriesByAuthor()) byAuthor[row.author || '(none)'] = row.count
  }
  const classCounts = {}
  if (typeof store.countEntriesByClass === 'function') {
    for (const row of store.countEntriesByClass()) classCounts[row.class] = row.count
  }
  const bySource = {}
  if (typeof store.countEntriesBySource === 'function') {
    for (const row of store.countEntriesBySource()) bySource[String(row.path) || '(none)'] = Number(row.count) || 0
  }
  const byNamespace = { [store.namespace]: byStatus.draft + byStatus.verified }
  const knowledge = typeof store.countKnowledgeStats === 'function'
    ? store.countKnowledgeStats()
    : { indexer_chunks: 0, knowledge_entries: 0, knowledge_verified: 0, knowledge_draft: 0 }
  const draftCutoff = now - Math.max(1, Number(draftAgeDays) || 7) * 24 * 60 * 60 * 1_000
  const draftsAged = typeof store.countDraftsOlderThan === 'function' ? store.countDraftsOlderThan(draftCutoff) : 0
  const quota = typeof store.countQuotaWrites === 'function'
    ? quotaStatus(store, { limit: quotaLimit, key: quotaKey, now })
    : { limit: quotaLimit, writes_24h: 0, remaining: quotaLimit, reset_at: now + 24 * 60 * 60 * 1_000 }

  const searches = store.listMetrics({ event: 'search' })
  let hitSearches = 0
  const searchLatencies = []
  const misses = new Map()
  for (const metric of searches) {
    const payload = metric.payload ?? {}
    const hits = Number(payload.hits)
    if (Number.isFinite(hits) && hits > 0) hitSearches += 1
    const latency = Number(payload.latency_ms)
    if (Number.isFinite(latency) && latency >= 0) searchLatencies.push(latency)
    if (!(Number.isFinite(hits) && hits > 0)) {
      const hash = typeof payload.query_hash === 'string' && payload.query_hash !== ''
        ? payload.query_hash
        : 'unknown'
      const current = misses.get(hash) ?? { query_hash: hash, count: 0, last_ts: 0 }
      current.count += 1
      current.last_ts = Math.max(current.last_ts, Number(metric.ts) || 0)
      misses.set(hash, current)
    }
  }
  const topMisses = [...misses.values()]
    .sort((left, right) => right.count - left.count || right.last_ts - left.last_ts)
    .slice(0, 5)

  // L1-инъекция — расход, а не экономия. Сниппеты search тоже не экономия:
  // `saved_route_tokens` считается только по route-событиям L2/L3, а
  // `saved_retrieval_tokens` — только по явно подтверждённому A/B-замеру.
  const routes = store.listMetrics({ event: 'route' })
  let savedRoute = 0
  let injected = 0
  const bySourceTokens = {}
  for (const metric of routes) {
    const payload = metric.payload ?? {}
    const layer = payload.layer
    const saved = Number(payload.tokens_saved_estimate)
    if ((layer === 'L2' || layer === 'L3') && Number.isFinite(saved) && saved > 0) {
      savedRoute += saved
    }
    const injectedTokens = Number(payload.injected_tokens)
    if (Number.isFinite(injectedTokens) && injectedTokens > 0) injected += injectedTokens
    if (Array.isArray(payload.sources) && Number.isFinite(injectedTokens) && injectedTokens > 0) {
      let used = 0
      for (const source of payload.sources) {
        const tokens = Number(source?.tokens)
        if (!Number.isFinite(tokens) || tokens <= 0) continue
        const attributed = Math.min(tokens, Math.max(0, injectedTokens - used))
        if (attributed <= 0) continue
        const key = String(source?.source ?? '(none)')
        bySourceTokens[key] = (bySourceTokens[key] ?? 0) + attributed
        used += attributed
      }
    }
  }

  const abEvents = store.listMetrics({ event: 'ab' })
  let savedRetrieval = 0
  for (const metric of abEvents) {
    const saved = Number(metric.payload?.saved_tokens)
    if (Number.isFinite(saved) && saved > 0) savedRetrieval += saved
  }

  const dispatches = store.listMetrics({ event: 'dispatch' })
  let fallbackCount = 0
  const latencyValues = []
  const roleLatencies = new Map()
  for (const metric of dispatches) {
    const payload = metric.payload ?? {}
    if (payload.fallback === true) fallbackCount += 1
    const latency = Number(payload.latency_ms)
    if (Number.isFinite(latency) && latency >= 0) latencyValues.push(latency)
    const durations = payload.durations_ms
    if (durations !== null && typeof durations === 'object' && !Array.isArray(durations)) {
      for (const [role, value] of Object.entries(durations)) {
        const number = Number(value)
        if (!Number.isFinite(number) || number < 0) continue
        const list = roleLatencies.get(role) ?? []
        list.push(number)
        roleLatencies.set(role, list)
      }
    }
  }
  const byRole = {}
  for (const [role, values] of roleLatencies) {
    byRole[role] = {
      count: values.length,
      p50_ms: percentile(values, 0.5),
      p95_ms: percentile(values, 0.95),
    }
  }

  let dbBytes = 0
  try {
    dbBytes = statSync(store.file).size
  } catch {
    dbBytes = 0
  }

  const injectedTokens = Math.round(injected)
  const savedRouteTokens = Math.round(savedRoute)
  const savedRetrievalTokens = Math.round(savedRetrieval)
  const savedBasis = savedRetrievalTokens > 0 ? 'ab' : savedRouteTokens > 0 ? 'route' : 'none'

  return {
    entries: store.countEntries(),
    archived: typeof store.countArchived === 'function' ? store.countArchived() : 0,
    by_status: byStatus,
    by_author: byAuthor,
    class_counts: classCounts,
    by_source: bySource,
    by_namespace: byNamespace,
    indexer_chunks: Number(knowledge.indexer_chunks) || 0,
    knowledge_entries: Number(knowledge.knowledge_entries) || 0,
    knowledge_verified: Number(knowledge.knowledge_verified) || 0,
    knowledge_draft: Number(knowledge.knowledge_draft) || 0,
    drafts_aged: draftsAged,
    writes_24h: quota.writes_24h,
    quota_limit: quota.limit,
    quota_remaining: quota.remaining,
    quota_reset_at: quota.reset_at,
    namespace: typeof store.namespace === 'string' ? store.namespace : '',
    db_bytes: dbBytes,
    hit_rate: searches.length === 0 ? 0 : round(hitSearches / searches.length),
    search_count: searches.length,
    search_hits: hitSearches,
    avg_search_ms: searchLatencies.length === 0 ? null : round(searchLatencies.reduce((sum, value) => sum + value, 0) / searchLatencies.length),
    p50_search_ms: percentile(searchLatencies, 0.5),
    p95_search_ms: percentile(searchLatencies, 0.95),
    top_misses: topMisses,
    injected_tokens: injectedTokens,
    by_source_tokens: bySourceTokens,
    saved_route_tokens: savedRouteTokens,
    saved_retrieval_tokens: savedRetrievalTokens,
    saved_basis: savedBasis,
    net_tokens: savedRouteTokens + savedRetrievalTokens - injectedTokens,
    tokens_saved_estimate: savedRouteTokens,
    dispatch: {
      count: dispatches.length,
      fallback_rate: dispatches.length === 0 ? 0 : round(fallbackCount / dispatches.length),
      p50_ms: percentile(latencyValues, 0.5),
      p95_ms: percentile(latencyValues, 0.95),
      by_role: byRole,
    },
    // 084: экономика облака по namespace (тенанту) — L1/local-L2 share,
    // cloud_calls/avoided, оценка токенов и стоимость на ход.
    economy: economySummary(store, { namespace: store.namespace }),
    // 089: авто-консолидация — сколько draft повышено автоматически, сколько
    // осталось draft/отклонено (конфликт) и сколько понижено (откат).
    consolidation: consolidationSummary(store),
  }
}

/**
 * Сводка авто-консолидации (089) по событиям `consolidation`: auto_verified,
 * draft, rejected, demoted и распределение по правилам.
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @returns {{ auto_verified: number, trusted: number, draft: number, rejected: number, demoted: number, by_rule: Record<string, number> }} сводка.
 */
export function consolidationSummary(store) {
  const summary = { auto_verified: 0, trusted: 0, draft: 0, rejected: 0, demoted: 0, by_rule: {} }
  if (typeof store?.listMetrics !== 'function') return summary
  for (const row of store.listMetrics({ event: 'consolidation' })) {
    const payload = row.payload ?? {}
    if (payload.decision === 'verified') {
      summary.auto_verified += 1
      if (payload.rule === 'trust-l3' || payload.rule === 'trust-l2') summary.trusted += 1
    } else if (payload.decision === 'draft') summary.draft += 1
    else if (payload.decision === 'rejected') summary.rejected += 1
    else if (payload.decision === 'demoted') summary.demoted += 1
    const rule = typeof payload.rule === 'string' && payload.rule !== '' ? payload.rule : 'none'
    summary.by_rule[rule] = (summary.by_rule[rule] ?? 0) + 1
  }
  return summary
}

/**
 * Перцентиль (линейная интерполяция). Пустой список — `null`, чтобы stats не
 * выдавал 0 за «мгновенно».
 *
 * @param {number[]} values — значения.
 * @param {number} p — перцентиль 0..1.
 * @returns {number|null} значение.
 */
function percentile(values, p) {
  if (values.length === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  const position = (sorted.length - 1) * p
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return round(sorted[lower])
  return round(sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower))
}

/**
 * Округлить hit-rate до тысячных, чтобы 2/3 не выглядело как 0.6666666666666.
 *
 * @param {number} value — значение 0..1.
 * @returns {number} округлённое значение.
 */
function round(value) {
  return Math.round(value * 1_000) / 1_000
}
