/**
 * Гибрид local + shared (спека 006).
 *
 * Shared хранит только `fact`/`decision` (verified для поиска), local — всё
 * остальное. Результаты объединяются по score и дедуплицируются по hash;
 * каждый результат получает `scope: local|shared`.
 *
 * @module dsh-memory/shared
 */

/** Kind, допустимые в shared. */
export const SHARED_KINDS = Object.freeze(['fact', 'decision'])

/** Разрешён ли kind в shared. */
export function isSharedKind(kind, kinds = SHARED_KINDS) {
  return Array.isArray(kinds) && kinds.includes(kind)
}

/**
 * Слить результаты локального и общего поиска.
 *
 * Дедуп — только по `hash`: `searchMemory` отдаёт строки без hash, и раньше
 * они молча терялись, из-за чего при включённом shared пропадали все
 * локальные результаты (`memory.search`, `searchSync`, инъекция) — задача 076.
 *
 * Порядок — по РАНГУ внутри своего корпуса (задача 079): bm25 из разных БД
 * несравним (локальный корпус большой, shared маленький — у shared bm25 ≈ 0, и
 * при сортировке по сырому score shared-факт всегда тонул под локальными
 * документами). Оба списка сортируются по score (лучшие сверху), затем
 * чередуются по рангу: shared-ранг i идёт перед локальным рангом i. Сырой
 * `score` строки сохраняется как есть (bm25 своего корпуса), а не-enumerable
 * `rankScore` (= ранг) использует инъекция, чтобы не пересортировать обратно.
 *
 * @param {Array<Record<string, unknown>>} local — локальные.
 * @param {Array<Record<string, unknown>>} shared — общие.
 * @param {{ limit?: number }} [options] — предел.
 * @returns {Array<Record<string, unknown>>} merged.
 */
export function mergeSharedResults(local = [], shared = [], { limit = 10 } = {}) {
  const hashKey = (row) => (typeof row?.hash === 'string' && row.hash !== '' ? row.hash : null)
  const byScore = (rows) => [...rows].sort((left, right) => Number(left?.score ?? 0) - Number(right?.score ?? 0))
  const seen = new Set()
  for (const row of local) {
    const key = hashKey(row)
    if (key !== null) seen.add(key)
  }
  const localSorted = byScore(local)
  // Дубль по hash внутри local/shared и между ними отбрасываем: локальная
  // строка приоритетнее (она уже в seen), повтор в shared — тоже дубль.
  const sharedSorted = []
  for (const row of byScore(shared)) {
    const key = hashKey(row)
    if (key !== null && seen.has(key)) continue
    if (key !== null) seen.add(key)
    sharedSorted.push(row)
  }
  const merged = []
  const longest = Math.max(localSorted.length, sharedSorted.length)
  for (let rank = 0; rank < longest; rank += 1) {
    // shared-ранг i идёт раньше локального ранга i: общий verified-факт не
    // должен проигрывать локальному документу только из-за размера корпуса.
    if (rank < sharedSorted.length) merged.push({ row: sharedSorted[rank], rank, scope: 'shared' })
    if (rank < localSorted.length) merged.push({ row: localSorted[rank], rank, scope: 'local' })
  }
  return merged.slice(0, limit).map(({ row, rank, scope }) => {
    const result = { ...row, scope: row.scope ?? scope }
    Object.defineProperty(result, 'rankScore', { value: rank, enumerable: false })
    // rankKind/rankClass — не-enumerable служебные поля searchMemory; spread их
    // теряет, а инъекции они нужны и после merge (081: отсев answer по числам,
    // 056: вытеснение cards).
    if (row.rankKind !== undefined) Object.defineProperty(result, 'rankKind', { value: row.rankKind, enumerable: false })
    if (row.rankClass !== undefined) Object.defineProperty(result, 'rankClass', { value: row.rankClass, enumerable: false })
    return result
  })
}
