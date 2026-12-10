/**
 * Ранжирование выдачи памяти (задача 056).
 *
 * Порядок результата — это `базовая релевантность × recency × класс × статус`.
 * Базовая релевантность приходит из хранилища/каналов: у FTS5 это `bm25`
 * (≤ 0, меньше — лучше), у гибрида — RRF-score (`mergeSearchChannels`), у
 * Q&A/trigram-фолбэка — синтетический score. Все множители положительные,
 * поэтому знак и монотонность базового порядка сохраняются: при нейтральных
 * весах результат совпадает с прежним bm25/RRF.
 *
 * `recency` — half-life: запись возраста `recency_days` дней получает 0.5.
 * Возраст считается от `updated_at` (переиндексация/правка обновляют знание),
 * при отсутствии — от `created_at`. Пол (0.2) не даёт старой документации
 * обнулиться и полностью уступить свежим карточкам. `recency_days: 0`
 * выключает декей.
 *
 * Класс (`entry.class`: decisions/facts/cards) и вид (`doc`/`code-note`)
 * берутся из конфига `search.class_priority`, статус — фиксированные веса
 * verified 1.1 / draft 0.9. Точное совпадение нормализованного заголовка с
 * запросом даёт `titleBoost` (1.5). `stale` и архив в выборку не попадают на
 * уровне SQL (`status != 'stale'`, `superseded_by IS NULL`) и `archive`
 * (физическое удаление из `entries`), здесь только документируем это.
 *
 * @module dsh-memory/ranking
 */

/** Миллисекунд в сутках. */
const DAY_MS = 24 * 60 * 60 * 1_000

/** Период recency-декея по умолчанию (half-life), дней. */
export const RANKING_RECENCY_DAYS = 60

/** Минимальный множитель recency: старые записи не обнуляются полностью. */
export const RANKING_RECENCY_FLOOR = 0.2

/** Буст за точное совпадение нормализованного заголовка с запросом. */
export const RANKING_TITLE_BOOST = 1.5

/** Приоритет класса/вида по умолчанию. */
export const RANKING_CLASS_PRIORITY = Object.freeze({
  decisions: 1.2,
  facts: 1.1,
  cards: 0.9,
  doc: 1.0,
  'code-note': 1.0,
})

/** Приоритет статуса записи. */
export const RANKING_STATUS_PRIORITY = Object.freeze({ verified: 1.1, draft: 0.9 })

/** Дефолты ранжирования одним объектом (для конфига и доков). */
export const RANKING_DEFAULTS = Object.freeze({
  recencyDays: RANKING_RECENCY_DAYS,
  recencyFloor: RANKING_RECENCY_FLOOR,
  titleBoost: RANKING_TITLE_BOOST,
  classPriority: RANKING_CLASS_PRIORITY,
  statusPriority: RANKING_STATUS_PRIORITY,
})

/**
 * Нормализовать заголовок/запрос для сравнения: нижний регистр, схлопнутые
 * пробелы, обрезка. Пунктуация сохраняется — «C++» и «C» не одно и то же.
 *
 * @param {unknown} value — строка.
 * @returns {string} нормализованная строка.
 */
export function normalizeTitle(value) {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/gu, ' ')
}

/**
 * Точное совпадение нормализованных заголовка и запроса.
 *
 * @param {unknown} query — запрос.
 * @param {unknown} title — заголовок записи.
 * @returns {boolean} true при точном совпадении.
 */
export function isExactTitleMatch(query, title) {
  const normalized = normalizeTitle(query)
  return normalized !== '' && normalized === normalizeTitle(title)
}

/**
 * Множитель recency: 0.5 в степени «возраст / период», но не ниже пола.
 *
 * @param {unknown} timestamp — `updated_at`/`created_at` записи, мс.
 * @param {number} now — текущее время, мс.
 * @param {number} [recencyDays] — период полураспада в днях; 0 выключает декей.
 * @returns {number} множитель 0.2..1.
 */
export function recencyFactor(timestamp, now, recencyDays = RANKING_RECENCY_DAYS) {
  const days = Number(recencyDays)
  if (!Number.isFinite(days) || days <= 0) return 1
  const time = Number(timestamp)
  if (!Number.isFinite(time)) return 1
  // Возраст в целых сутках: одинаковые данные дают одинаковый score в течение
  // дня (дееп-равенство повторов поиска не ломается миллисекундами).
  const ageDays = Math.floor(Math.max(0, (Number(now) - time) / DAY_MS))
  const factor = 0.5 ** (ageDays / days)
  return factor < RANKING_RECENCY_FLOOR ? RANKING_RECENCY_FLOOR : factor
}

/**
 * Приоритет записи по классу/виду. `doc`/`code-note` важнее класса `facts`
 * (индексатор пишет их с дефолтным class='facts'), поэтому вид проверяется
 * первым; затем `class`, затем `kind`.
 *
 * @param {{ class?: unknown, kind?: unknown }} entry — запись.
 * @param {Record<string, number>} [priorities] — карта приоритетов.
 * @returns {number} положительный множитель.
 */
export function classWeight(entry, priorities = RANKING_CLASS_PRIORITY) {
  const map = priorities !== null && typeof priorities === 'object' ? priorities : RANKING_CLASS_PRIORITY
  const kind = typeof entry?.kind === 'string' ? entry.kind : ''
  const entryClass = typeof entry?.class === 'string' ? entry.class : ''
  for (const key of [kind === 'doc' || kind === 'code-note' ? kind : '', entryClass, kind]) {
    if (key === '') continue
    const value = Number(map[key])
    if (Number.isFinite(value) && value > 0) return value
  }
  return 1
}

/**
 * Приоритет статуса: verified 1.1, draft 0.9, прочее — 1.
 *
 * @param {unknown} status — статус записи.
 * @returns {number} множитель.
 */
export function statusWeight(status) {
  return RANKING_STATUS_PRIORITY[status] ?? 1
}

/**
 * Скор одной записи: базовый score × recency × класс × статус × title-boost.
 *
 * @param {{ score?: unknown, title?: unknown, status?: unknown, class?: unknown, kind?: unknown, created_at?: unknown, updated_at?: unknown }} entry — строка выдачи.
 * @param {{ query?: string, now?: number, recencyDays?: number, classPriority?: Record<string, number> }} [options] — параметры.
 * @returns {number} скор ≤ 0 (базовый score неположительный).
 */
export function scoreEntry(entry, { query = '', now = Date.now(), recencyDays = RANKING_RECENCY_DAYS, classPriority = RANKING_CLASS_PRIORITY } = {}) {
  const base = Number(entry?.score)
  const normalizedBase = Number.isFinite(base) ? base : 0
  const timestamp = Number(entry?.updated_at ?? entry?.created_at)
  const recency = recencyFactor(timestamp, now, recencyDays)
  const titleBoost = isExactTitleMatch(query, entry?.title) ? RANKING_TITLE_BOOST : 1
  return normalizedBase * recency * classWeight(entry, classPriority) * statusWeight(entry?.status) * titleBoost
}

/**
 * Пересчитать score у набора строк, сохранив исходный порядок как основу.
 * Возвращает новые объекты (исходные строки не мутируются).
 *
 * @param {Array<Record<string, unknown>>} rows — строки с базовым score.
 * @param {{ query?: string, now?: number, recencyDays?: number, classPriority?: Record<string, number> }} [options] — параметры.
 * @returns {Array<Record<string, unknown>>} строки со скором ранжирования.
 */
export function scoreEntries(rows, options = {}) {
  if (!Array.isArray(rows)) return []
  return rows.map((row) => ({ ...row, score: scoreEntry(row, options) }))
}

/**
 * Нормализовать карту приоритетов класса: дефолты + валидные переопределения.
 * Невалидные значения пропускаются (их вызывает валидатор конфига с warn).
 *
 * @param {unknown} value — пользовательская карта.
 * @param {Record<string, number>} [fallback] — база (дефолты или глобальный конфиг).
 * @returns {Record<string, number>} новая карта.
 */
export function normalizeClassPriority(value, fallback = RANKING_CLASS_PRIORITY) {
  const output = { ...fallback }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return output
  for (const [key, amount] of Object.entries(value)) {
    if (typeof key !== 'string' || key.trim() === '') continue
    const number = Number(amount)
    if (Number.isFinite(number) && number > 0) output[key.trim()] = number
  }
  return output
}
