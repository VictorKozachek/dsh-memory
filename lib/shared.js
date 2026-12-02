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
 * @param {Array<Record<string, unknown>>} local — локальные.
 * @param {Array<Record<string, unknown>>} shared — общие.
 * @param {{ limit?: number }} [options] — предел.
 * @returns {Array<Record<string, unknown>>} merged.
 */
export function mergeSharedResults(local = [], shared = [], { limit = 10 } = {}) {
  const seen = new Map()
  for (const row of local) {
    if (row?.hash !== undefined) seen.set(row.hash, row)
  }
  for (const row of shared) {
    if (row?.hash !== undefined && seen.has(row.hash)) continue
    seen.set(row?.hash ?? Symbol('row'), row)
  }
  return [...seen.values()]
    .map((row) => ({ ...row, scope: row.scope ?? 'local' }))
    .sort((left, right) => Number(right.score ?? 0) - Number(left.score ?? 0))
    .slice(0, limit)
}
