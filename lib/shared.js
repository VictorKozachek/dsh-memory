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
 * Порядок — по score по возрастанию: у bm25 меньшее значение лучше, публичный
 * `memory.search` ждёт лучшие сверху.
 *
 * @param {Array<Record<string, unknown>>} local — локальные.
 * @param {Array<Record<string, unknown>>} shared — общие.
 * @param {{ limit?: number }} [options] — предел.
 * @returns {Array<Record<string, unknown>>} merged.
 */
export function mergeSharedResults(local = [], shared = [], { limit = 10 } = {}) {
  const seen = new Map()
  const hashKey = (row) => (typeof row?.hash === 'string' && row.hash !== '' ? row.hash : null)
  for (const row of local) {
    const key = hashKey(row) ?? Symbol('local')
    if (!seen.has(key)) seen.set(key, row)
  }
  for (const row of shared) {
    const key = hashKey(row) ?? Symbol('shared')
    if (seen.has(key)) continue
    seen.set(key, row)
  }
  return [...seen.values()]
    .map((row) => ({ ...row, scope: row.scope ?? 'local' }))
    .sort((left, right) => Number(left.score ?? 0) - Number(right.score ?? 0))
    .slice(0, limit)
}
