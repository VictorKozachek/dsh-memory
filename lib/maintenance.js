/**
 * Обслуживание следа памяти (задача 043): stale-TTL и VACUUM по порогу.
 *
 * Вызывается из фонового worker/CLI, а не на пути хода: VACUUM синхронный и
 * может быть дорогим. Порог — размер файла БД, по умолчанию 50 МБ.
 *
 * @module dsh-memory/maintenance
 */

import { statSync } from 'node:fs'

/** Сколько stale-записей хранить (30 дней). */
export const STALE_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000

/** После какого размера БД имеет смысл VACUUM. */
export const VACUUM_THRESHOLD_BYTES = 50 * 1024 * 1024

/**
 * Удалить просроченные stale-записи и при необходимости сделать VACUUM.
 *
 * @param {import('./store.js').MemoryStore} store — открытое хранилище.
 * @param {object} [options] — параметры.
 * @param {() => number} [options.now] — часы.
 * @param {number} [options.staleRetentionMs] — TTL stale.
 * @param {number} [options.vacuumThresholdBytes] — порог VACUUM.
 * @returns {{ pruned: number, before: number, after: number, vacuumed: boolean }} результат.
 */
export function maintainStore(store, {
  now = () => Date.now(),
  staleRetentionMs = STALE_RETENTION_MS,
  vacuumThresholdBytes = VACUUM_THRESHOLD_BYTES,
} = {}) {
  if (!store || typeof store.deleteStaleBefore !== 'function' || typeof store.file !== 'string') {
    throw new TypeError('dsh-memory: maintainStore нужен открытый store')
  }
  const before = sizeOf(store.file)
  const pruned = store.deleteStaleBefore(now() - staleRetentionMs)
  let after = sizeOf(store.file)
  let vacuumed = false
  if (after > vacuumThresholdBytes && typeof store.vacuum === 'function') {
    store.vacuum()
    vacuumed = true
    after = sizeOf(store.file)
  }
  return { pruned, before, after, vacuumed }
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
