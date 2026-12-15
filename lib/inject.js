/**
 * Инъекция top-k в контекст хода (задача 010).
 *
 * На каждом ходе плагин ищет по первым 200 символам последнего сообщения и
 * подмешивает в контекст не более `top_k` (3) записей суммарным бюджетом
 * ≤ 600 токенов. Формат строки: `[memory] title — snippet (source, status)`.
 * Нет попаданий — блока нет и 0 токенов; `DSH_MEMORY_INJECT=off` отключает
 * инъекцию; ошибка поиска не ломает ход (блок просто не добавляется).
 *
 * Модуль синхронный и принимает уже открытый `MemoryStore`: сам он не решает,
 * какой namespace у воркспейса (это делает вызывающий слой — `apply`/хук хода).
 * Добавка к первому токену — `latencyMs` в результате: поиск и сборка строки
 * измеряются вместе, на маленьком индексе это единицы миллисекунд (планка
 * MVP — ≤ 50 мс).
 *
 * @module dsh-memory/inject
 */

import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'

import { MAX_INJECT_TOKEN_BUDGET, MAX_INJECT_TOP_K } from './config.js'
import { estimateTokens } from './indexer.js'
import { recordSearchMetric } from './metrics.js'
import { RANKING_CLASS_PRIORITY, RANKING_RECENCY_DAYS } from './ranking.js'
import { numberSet, sameArithmetic } from './numbers.js'
import { searchMemory, searchMemoryAsync } from './search.js'
import { SHARED_KINDS, mergeSharedResults } from './shared.js'
import { isExpired } from './ttl.js'

/** Сколько символов последнего сообщения идёт в запрос. */
export const INJECT_MESSAGE_CHARS = 200

/** Сколько записей максимум попадает в блок. */
export const INJECT_TOP_K = 3

/** Бюджет блока в «токенах» (оценка, см. `estimateTokens`). */
export const INJECT_TOKEN_BUDGET = 600

/** Префикс каждой строки блока. */
export const INJECT_LINE_PREFIX = '[memory]'

/** Предел сниппета в символах (как `search.snippet_chars`). */
export const INJECT_SNIPPET_CHARS = 300

/** Бюджет времени инъекции (мс): висящий канал/провайдер не держит ход. */
export const INJECT_BUDGET_MS = 500

/** Сколько последних сообщений сессии смотреть для дедупликации блока. */
export const INJECT_DEDUPE_WINDOW = 20

/** Адаптивные пределы: повтор вопроса/высокий hit-rate уменьшают блок. */
export const INJECT_REPEAT_TOP_K = 2
export const INJECT_REPEAT_SNIPPET_CHARS = 150
export const INJECT_HIGH_HIT_RATE = 0.8

/**
 * Включена ли инъекция. `DSH_MEMORY_INJECT=off|false|0|no` выключает её;
 * пустое/неизвестное значение оставляет дефолт (включено). `configured=false` —
 * это `inject.enabled: false` из конфига (008).
 *
 * @param {Record<string, string | undefined>} [env] — окружение.
 * @param {boolean} [configured] — включено ли инъекция в конфиге.
 * @returns {boolean} true, если инъекция разрешена.
 */
export function injectionEnabled(env = process.env, configured = true) {
  if (!configured) return false
  const raw = env?.DSH_MEMORY_INJECT
  if (raw === undefined || String(raw).trim() === '') return true
  return !['off', 'false', '0', 'no'].includes(String(raw).trim().toLowerCase())
}

/**
 * Собрать блок памяти для хода.
 *
 * @param {import('./store.js').MemoryStore} store — открытое хранилище namespace.
 * @param {string} message — последнее сообщение пользователя/агента.
 * @param {object} [options] — параметры инъекции.
 * @param {number} [options.topK] — сколько записей максимум (дефолт 3).
 * @param {number} [options.tokenBudget] — бюджет блока в токенах (дефолт 600).
 * @param {number} [options.snippetChars] — предел сниппета (дефолт 300).
 * @param {'verified' | 'all'} [options.status] — какие статусы брать (по умолчанию только verified).
 * @param {Record<string, string | undefined>} [options.env] — окружение для `DSH_MEMORY_INJECT`.
 * @param {boolean} [options.configEnabled] — `inject.enabled` из конфига.
 * @param {boolean} [options.enabled] — явное переопределение (для тестов/хука).
 * @param {'lexical' | 'unicode61'} [options.engine] — движок поиска (задача 020; по умолчанию lexical).
 * @param {boolean} [options.synonyms] — расширять запрос синонимами (по умолчанию да).
 * @param {Array<{ name: string, weight?: number, search: Function }>} [options.channels] — каналы гибридного поиска (016).
 * @param {boolean} [options.ranking] — применять ранжирование 056 (по умолчанию да); `false` — нейтральный порядок по базовой релевантности (073).
 * @param {AbortSignal} [options.signal] — сигнал хода.
 * @param {number} [options.budgetMs] — бюджет времени асинхронной инъекции (дефолт 500).
 * @param {boolean} [options.repeat] — запрос повторяется в сессии.
 * @param {number} [options.hitRate] — hit-rate последних инъекций (0..1).
 * @returns {{ block: string | null, query: string, hits: number, included: number, tokens: number, latencyMs: number, error: string | null }} результат инъекции.
 */
export function buildMemoryBlock(store, message, options = {}) {
  const {
    topK = INJECT_TOP_K,
    tokenBudget = INJECT_TOKEN_BUDGET,
    snippetChars = INJECT_SNIPPET_CHARS,
    status = 'verified',
    env = process.env,
    configEnabled = true,
    enabled = injectionEnabled(env, configEnabled),
    engine = 'lexical',
    synonyms = true,
    channels = [],
    signal,
    budgetMs = INJECT_BUDGET_MS,
    repeat = false,
    hitRate = 0,
    cardsDays = 21,
    recencyDays = RANKING_RECENCY_DAYS,
    classPriority = RANKING_CLASS_PRIORITY,
    ranking = true,
    sharedStore = null,
    sharedKinds = SHARED_KINDS,
    sharedRequireVerified = true,
  } = options

  const startedAt = performance.now()
  const query = firstChars(message, INJECT_MESSAGE_CHARS)
  const result = { block: null, query, hits: 0, included: 0, tokens: 0, latencyMs: 0, error: null, deduped: false, blockHash: null, adaptive: null }

  if (!enabled || query.trim() === '') {
    result.latencyMs = elapsed(startedAt)
    return result
  }

  const limit = Math.min(readPositiveInt(topK, INJECT_TOP_K), MAX_INJECT_TOP_K)
  // Жёсткий потолок спеки: не больше 600 токенов на ход, даже если передали больше.
  const budget = Math.min(readPositiveInt(tokenBudget, INJECT_TOKEN_BUDGET), MAX_INJECT_TOKEN_BUDGET)
  const adaptive = adaptiveLimits({ limit, snippetChars, repeat, hitRate })
  result.adaptive = adaptive
  // Пул шире top-k: если карточка не влезает в бюджет, на её место должен
  // попасть более низкий по рангу факт/решение, а не пустота.
  const poolLimit = injectionPoolLimit(adaptive.topK)

  let found
  try {
    // `any`: в обычном сообщении почти всегда есть слова, которых нет в памяти,
    // строгий AND давал бы пустую выдачу. Метрику пишем сами — нам важен флаг
    // `injected` (попал ли блок в ход) и реальный размер блока.
    found = searchMemory(store, { query, k: poolLimit, status }, {
      snippetChars: adaptive.snippetChars,
      matchMode: 'any',
      recordMetric: false,
      engine,
      synonyms,
      channels,
      cardsDays,
      recencyDays,
      classPriority,
      ranking,
    })
  } catch (error) {
    // Ошибка памяти не должна ломать ход: блока просто нет.
    result.error = error instanceof Error ? error.message : String(error)
    result.latencyMs = elapsed(startedAt)
    return result
  }
  if (sharedStore !== null) {
    try {
      const shared = searchMemory(sharedStore, { query, k: poolLimit, status: sharedRequireVerified ? 'verified' : 'all', kinds: sharedKinds }, { snippetChars: adaptive.snippetChars, matchMode: 'any', recordMetric: false, engine, synonyms, recencyDays, classPriority, ranking })
      found = mergeSharedResults(found, shared.map((row) => ({ ...row, scope: 'shared' })), { limit: poolLimit })
    } catch {
      // shared недоступен — остаёмся local-only
    }
  }

  found = prioritizeNumberedAnswers(store, found, query, { cardsDays })
  return finalizeBlock(store, result, found, { limit: adaptive.topK, budget, poolLimit, startedAt })
}

/**
 * Асинхронный вариант `buildMemoryBlock` для async-каналов (API/Ollama,
 * задача 016). Контракт результата совпадает.
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @param {string} message — последнее сообщение.
 * @param {object} [options] — те же опции, что у `buildMemoryBlock`.
 * @returns {Promise<{ block: string | null, query: string, hits: number, included: number, tokens: number, latencyMs: number, error: string | null }>} результат.
 */
export async function buildMemoryBlockAsync(store, message, options = {}) {
  const {
    topK = INJECT_TOP_K,
    tokenBudget = INJECT_TOKEN_BUDGET,
    snippetChars = INJECT_SNIPPET_CHARS,
    status = 'verified',
    env = process.env,
    configEnabled = true,
    enabled = injectionEnabled(env, configEnabled),
    engine = 'lexical',
    synonyms = true,
    channels = [],
    signal,
    budgetMs = INJECT_BUDGET_MS,
    repeat = false,
    hitRate = 0,
    cardsDays = 21,
    recencyDays = RANKING_RECENCY_DAYS,
    classPriority = RANKING_CLASS_PRIORITY,
    ranking = true,
    sharedStore = null,
    sharedKinds = SHARED_KINDS,
    sharedRequireVerified = true,
  } = options

  const startedAt = performance.now()
  const query = firstChars(message, INJECT_MESSAGE_CHARS)
  const result = { block: null, query, hits: 0, included: 0, tokens: 0, latencyMs: 0, error: null, deduped: false, blockHash: null, adaptive: null }

  if (!enabled || query.trim() === '') {
    result.latencyMs = elapsed(startedAt)
    return result
  }

  const limit = Math.min(readPositiveInt(topK, INJECT_TOP_K), MAX_INJECT_TOP_K)
  const budget = Math.min(readPositiveInt(tokenBudget, INJECT_TOKEN_BUDGET), MAX_INJECT_TOKEN_BUDGET)
  const adaptive = adaptiveLimits({ limit, snippetChars, repeat, hitRate })
  result.adaptive = adaptive
  const poolLimit = injectionPoolLimit(adaptive.topK)
  if (signal?.aborted) {
    result.error = 'aborted'
    result.latencyMs = elapsed(startedAt)
    return result
  }
  let found
  // Внутренний контроллер: бюджет/внешняя отмена должны прервать и сам
  // поиск/канал, а не только ожидание хода.
  const controller = new AbortController()
  const forwardAbort = () => controller.abort()
  if (signal?.aborted) controller.abort()
  else signal?.addEventListener?.('abort', forwardAbort, { once: true })
  try {
    found = await withinBudget(
      searchMemoryAsync(store, { query, k: poolLimit, status }, {
        snippetChars: adaptive.snippetChars,
        matchMode: 'any',
        recordMetric: false,
        engine,
        synonyms,
        channels,
        recencyDays,
        classPriority,
        ranking,
        signal: controller.signal,
      }),
      {
        signal: controller.signal,
        budgetMs: readPositiveInt(budgetMs, INJECT_BUDGET_MS),
        onFinish: () => controller.abort(),
      },
    )
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error)
    result.latencyMs = elapsed(startedAt)
    return result
  } finally {
    signal?.removeEventListener?.('abort', forwardAbort)
    controller.abort()
  }
  if (sharedStore !== null) {
    try {
      const shared = await withinBudget(
        searchMemoryAsync(sharedStore, { query, k: poolLimit, status: sharedRequireVerified ? 'verified' : 'all', kinds: sharedKinds }, { snippetChars: adaptive.snippetChars, matchMode: 'any', recordMetric: false, engine, synonyms, recencyDays, classPriority, ranking, signal }),
        { signal, budgetMs: readPositiveInt(budgetMs, INJECT_BUDGET_MS) },
      )
      found = mergeSharedResults(found, shared.map((row) => ({ ...row, scope: 'shared' })), { limit: poolLimit })
    } catch {
      // shared недоступен — остаёмся local-only
    }
  }
  found = prioritizeNumberedAnswers(store, found, query, { cardsDays })
  return finalizeBlock(store, result, found, { limit: adaptive.topK, budget, poolLimit, startedAt })
}

/**
 * Ограничить ожидание каналов бюджетом и сигналом хода. Возвращает reject с
 * `AbortError`/`TimeoutError`; фоновый promise остаётся с обработчиком, чтобы
 * не было unhandled rejection.
 *
 * @param {Promise<unknown>} promise — поиск/канал.
 * @param {{ signal?: AbortSignal, budgetMs: number, onFinish?: Function }} options — сигнал, бюджет, abort underlying.
 * @returns {Promise<unknown>} результат или reject.
 */
function withinBudget(promise, { signal, budgetMs, onFinish }) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer
    const abortError = () => Object.assign(new Error('инъекция памяти прервана'), { name: 'AbortError' })
    const timeoutError = () => Object.assign(new Error(`инъекция памяти не уложилась в ${budgetMs} мс`), { name: 'TimeoutError' })
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      try {
        onFinish?.()
      } catch {
        // abort underlying не должен ломать результат
      }
      if (error === null) resolve(value)
      else reject(error)
    }
    const onAbort = () => finish(abortError())
    if (signal?.aborted) {
      finish(abortError())
      return
    }
    timer = setTimeout(() => finish(timeoutError()), budgetMs)
    signal?.addEventListener?.('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (value) => finish(null, value),
      (error) => finish(error instanceof Error ? error : new Error(String(error))),
    )
  })
}

/**
 * Адаптивные top-k/сниппет: повтор запроса или высокий hit-rate уменьшают блок.
 *
 * @param {{ limit: number, snippetChars: number, repeat: boolean, hitRate: number }} input — параметры.
 * @returns {{ topK: number, snippetChars: number, reason: string | null }} пределы.
 */
function adaptiveLimits({ limit, snippetChars, repeat, hitRate }) {
  if (repeat) {
    return { topK: Math.min(limit, INJECT_REPEAT_TOP_K), snippetChars: Math.min(snippetChars, INJECT_REPEAT_SNIPPET_CHARS), reason: 'repeat' }
  }
  if (Number(hitRate) >= INJECT_HIGH_HIT_RATE) {
    return { topK: Math.max(1, Math.min(limit, limit - 1)), snippetChars: Math.min(snippetChars, 200), reason: 'high_hit_rate' }
  }
  return { topK: limit, snippetChars, reason: null }
}

/** Нормализовать блок для hash/сравнения. */
export function normalizeBlock(block) {
  return String(block ?? '').split('\n').map((line) => line.trim()).filter(Boolean).join('\n')
}

/**
 * Пул кандидатов шире top-k: бюджет может вытеснить карточки, и на их место
 * должны прийти более низкие по рангу facts/decisions. Пул ограничен, чтобы
 * инъекция не читала весь индекс.
 *
 * @param {number} topK — сколько записей максимум попадёт в блок.
 * @returns {number} сколько кандидатов просить у поиска.
 */
function injectionPoolLimit(topK) {
  return Math.min(Math.max(topK * 3, 6), 30)
}

/**
 * Класс записи для вытеснения по бюджету. У результатов поиска класс/вид —
 * служебные не-enumerable поля; если их нет (shared-merge/старый канал) —
 * дешёвый `getEntry`. Shared-слой хранит только facts/decisions, поэтому его
 * строки карточками не считаются.
 *
 * @param {Record<string, unknown>} entry — результат поиска.
 * @param {import('./store.js').MemoryStore} store — локальное хранилище.
 * @returns {string | null} `cards` | `facts` | `decisions` | null.
 */
function entryClassOf(entry, store) {
  if (entry?.scope === 'shared') return typeof entry.rankClass === 'string' ? entry.rankClass : 'facts'
  if (typeof entry?.rankClass === 'string' && entry.rankClass !== '') return entry.rankClass
  if (entry?.rankKind === 'answer') return 'cards'
  const id = Number(entry?.id)
  if (!Number.isSafeInteger(id) || id < 1) return null
  try {
    const row = typeof store?.getEntry === 'function' ? store.getEntry(id) : null
    if (row === null || row === undefined) return null
    return typeof row.class === 'string' ? row.class : row.kind === 'answer' ? 'cards' : null
  } catch {
    return null
  }
}

/**
 * Числовой вопрос: verified-ответ с теми же числами — главный кандидат, а
 * answer с другими числами в контекст не подмешиваем (задача 081): на
 * «произведение 47 и 19» L1 должен дать answer 1624 («47 × 19» → 893), а не
 * 1542 (Python-скрипт) / 1473 («1234 × 5678»); на «46 × 19» — ни 893, ни 1624.
 *
 * @param {import('./store.js').MemoryStore} store — локальное хранилище.
 * @param {Array<Record<string, unknown>>} found — результаты поиска.
 * @param {string} query — запрос хода.
 * @param {{ cardsDays?: number, now?: number }} [options] — TTL и часы.
 * @returns {Array<Record<string, unknown>>} кандидаты (verified-ответы — первыми).
 */
function prioritizeNumberedAnswers(store, found, query, { cardsDays = 21, now = Date.now() } = {}) {
  const numbers = [...numberSet(query)]
  if (numbers.length === 0) return found
  let answers = []
  if (typeof store?.listVerifiedAnswers === 'function') {
    try {
      answers = store.listVerifiedAnswers({ limit: 20 })
        .filter((entry) => !isExpired(entry, now, cardsDays))
        // Числа могут быть в заголовке (вопрос: «47 × 19») или в самом
        // ответе (значение: «7006652» — поиск по ответу должен его находить).
        // 088: числа + оператор (47+19 ≠ 47×19, 19−47 ≠ 47−19), а не только
        // множество чисел; иначе «сумма 47 и 19» получала контекст 893.
        .filter((entry) => sameArithmetic(query, entry.title) || sameArithmetic(query, entry.text))
    } catch {
      answers = []
    }
  }
  // Все answer-строки из обычного поиска убираем: подходящие вернутся первыми
  // (сверху), неподходящие (чужие числа) в числовой контекст не попадают.
  const rows = found.filter((row) => (row?.rankKind ?? row?.kind ?? null) !== 'answer')
  const front = answers.map((entry) => ({ ...entry, snippet: String(entry.text ?? ''), score: -1e9 }))
  return [...front, ...rows]
}

/** Дособрать блок, записать метрику инъекции. */
function finalizeBlock(store, result, found, { limit, budget, poolLimit, startedAt }) {
  result.hits = found.length
  // Порядок задаём явно: локальный поиск уже отсортирован по score, но
  // `mergeSharedResults` пересортировывает local+shared в обратном порядке.
  // Инъекция всегда идёт от лучшего кандидата, поэтому сортируем здесь.
  // 079: shared-строки пришли с rankScore (ранг в своём корпусе) — сортируем
  // по нему, иначе сырой bm25 снова утопит shared под локальными документами.
  const ranked = [...found].sort((left, right) => Number(left?.rankScore ?? left?.score ?? 0) - Number(right?.rankScore ?? right?.score ?? 0))
  // Пул шире top-k: если карточка не влезает в бюджет, её место должен занять
  // более низкий по рангу факт/решение, а не пустота (056).
  const candidates = ranked.slice(0, Math.max(limit, poolLimit))
  const classes = new Map(candidates.map((entry) => [entry, entryClassOf(entry, store)]))
  const linesByEntry = new Map(candidates.map((entry) => [entry, formatMemoryLine(entry)]))
  const tokensOf = (entries) => estimateTokens(entries.map((entry) => linesByEntry.get(entry)).join('\n'))
  const selected = []
  for (const entry of candidates) {
    if (selected.length >= limit) break
    if (tokensOf([...selected, entry]) <= budget) {
      selected.push(entry)
      continue
    }
    // Строка не влезает. Карточку просто пропускаем: на её место должен
    // прийти следующий по рангу факт/решение (если он есть в пуле).
    if (classes.get(entry) === 'cards') continue
    // Факт/решение важнее карточек: чтобы он влез, вытесняем самые низкие
    // карточки. Если и без них не влезает — дальше по рангу не поможет.
    const withoutCards = selected.filter((row) => classes.get(row) !== 'cards')
    if (tokensOf([...withoutCards, entry]) > budget) break
    selected.splice(0, selected.length, ...withoutCards, entry)
  }
  const lines = selected.map((entry) => linesByEntry.get(entry))
  const included = selected

  if (lines.length > 0) {
    result.block = lines.join('\n')
    result.included = lines.length
    result.tokens = estimateTokens(result.block)
    result.blockHash = createHash('sha256').update(normalizeBlock(result.block)).digest('hex')
    let remaining = result.tokens
    result.sources = included.map((entry) => {
      const line = formatMemoryLine(entry)
      const tokens = Math.min(remaining, Math.max(0, estimateTokens(line)))
      remaining -= tokens
      return {
        source: String(entry?.source_path || entry?.source_ref || entry?.kind || '(none)'),
        tokens,
        entry_id: Number.isSafeInteger(entry?.id) ? entry.id : null,
        hash: typeof entry?.hash === 'string' ? entry.hash : null,
        source_path: typeof entry?.source_path === 'string' ? entry.source_path : null,
        source_ref: typeof entry?.source_ref === 'string' ? entry.source_ref : null,
        kind: typeof entry?.kind === 'string' ? entry.kind : null,
        // 089: shared-строки не должны выдаваться за локальный провенанс
        // (entry_id в shared и local может совпасть).
        scope: entry?.scope === 'shared' ? 'shared' : 'local',
      }
    })
  } else {
    result.sources = []
  }
  result.latencyMs = elapsed(startedAt)

  try {
    recordSearchMetric(store, {
      query: result.query,
      hits: result.hits,
      tokensSaved: result.tokens,
      latencyMs: result.latencyMs,
      injected: result.block !== null,
      sources: result.sources,
    })
  } catch {
    // см. риск «плагин молчит при ошибке» в PLAN.md
  }
  return result
}

/**
 * Одна строка блока: `[memory] title — snippet (source, status)`.
 *
 * @param {{ title?: string, snippet?: string, source_path?: string | null, source_ref?: string | null, status?: string }} entry — результат поиска.
 * @returns {string} строка блока.
 */
export function formatMemoryLine(entry) {
  const source = entry?.source_path ?? entry?.source_ref ?? 'memory'
  const title = String(entry?.title ?? '').trim()
  const snippet = String(entry?.snippet ?? '').trim()
  const status = entry?.status ?? 'unknown'
  return `${INJECT_LINE_PREFIX} ${title} — ${snippet} (${source}, ${status})`
}

/**
 * Первые `limit` символов строки (по код-поинтам, без разрыва суррогатных пар).
 *
 * @param {unknown} value — исходное значение.
 * @param {number} limit — сколько символов оставить.
 * @returns {string} префикс.
 */
function firstChars(value, limit) {
  return [...String(value ?? '')].slice(0, limit).join('')
}

/**
 * Положительное целое или дефолт.
 *
 * @param {unknown} value — значение.
 * @param {number} fallback — дефолт.
 * @returns {number} целое ≥ 1.
 */
function readPositiveInt(value, fallback) {
  return Number.isSafeInteger(value) && value >= 1 ? value : fallback
}

/**
 * Миллисекунды с начала замера, округлённые до сотых.
 *
 * @param {number} startedAt — `performance.now()` до работы.
 * @returns {number} прошедшие мс.
 */
function elapsed(startedAt) {
  return Math.round((performance.now() - startedAt) * 100) / 100
}
