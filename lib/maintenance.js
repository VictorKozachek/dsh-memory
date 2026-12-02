/**
 * Обслуживание памяти (задачи 043/053): retention-архив вместо DELETE и VACUUM.
 *
 * `stale` старше 30 дней, `cards` старше class-TTL и брошенные `draft` старше
 * N дней переносятся в таблицу `archive` с причиной; ручные `verified` facts и
 * `decisions` не архивируются. VACUUM выполняется после архивации по порогу.
 *
 * @module dsh-memory/maintenance
 */

import { statSync } from 'node:fs'

/** Сколько stale-записей хранить (30 дней). */
export const STALE_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000

/** После какого размера БД имеет смысл VACUUM. */
export const VACUUM_THRESHOLD_BYTES = 50 * 1024 * 1024

/**
 * Архивировать просроченное и при необходимости сделать VACUUM.
 *
 * @param {import('./store.js').MemoryStore} store — открытое хранилище.
 * @param {object} [options] — параметры.
 * @param {() => number} [options.now] — часы.
 * @param {number} [options.staleRetentionMs] — TTL stale.
 * @param {number} [options.cardsTtlMs] — TTL карточек.
 * @param {number} [options.draftRetentionMs] — TTL брошенных draft.
 * @param {number} [options.vacuumThresholdBytes] — порог VACUUM.
 * @returns {{ archived: number, pruned: number, before: number, after: number, vacuumed: boolean, by_reason: Record<string, number> }} результат.
 */
export function maintainStore(store, {
  now = () => Date.now(),
  staleRetentionMs = STALE_RETENTION_MS,
  cardsTtlMs = 21 * 24 * 60 * 60 * 1_000,
  draftRetentionMs = 7 * 24 * 60 * 60 * 1_000,
  vacuumThresholdBytes = VACUUM_THRESHOLD_BYTES,
} = {}) {
  if (!store || typeof store.archiveWhere !== 'function' || typeof store.file !== 'string') {
    throw new TypeError('dsh-memory: maintainStore нужен открытый store')
  }
  const before = sizeOf(store.file)
  const at = now()
  const byReason = {}
  const archive = (reason, where, params) => {
    const count = store.archiveWhere(where, params, reason, at)
    byReason[reason] = count
    if (count > 0) {
      try { store.recordMetric('archive', { reason, count }) } catch { /* метрика не ломает ход */ }
    }
    return count
  }
  const stale = archive('stale-retention', "status = 'stale' AND updated_at < ?", [at - staleRetentionMs])
  const cards = archive('card-ttl', "class = 'cards' AND created_at < ?", [at - cardsTtlMs])
  const drafts = archive('draft-abandoned', "status = 'draft' AND created_at < ?", [at - draftRetentionMs])
  const archived = stale + cards + drafts
  let after = sizeOf(store.file)
  let vacuumed = false
  if (after > vacuumThresholdBytes && archived > 0 && typeof store.vacuum === 'function') {
    if (typeof store.optimizeFts === 'function') store.optimizeFts()
    store.vacuum()
    if (typeof store.checkpointTruncate === 'function') store.checkpointTruncate()
    vacuumed = true
    after = sizeOf(store.file)
  }
  return { archived, pruned: archived, before, after, vacuumed, by_reason: byReason }
}

/**
 * Размер файла или 0, если файла нет.
 *
 * @param {string} file — путь.
 * @returns {number} байты.
 */
export function sizeOf(file) {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}
