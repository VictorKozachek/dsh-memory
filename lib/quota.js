/**
 * Квота новых записей memory_write: N за скользящие 24 часа (ТЗ §5.1).
 *
 * Считаются только новые записи (dedup/update/verify не расходуют). Счётчик
 * хранится в `write_quota` и проверяется в той же SQLite-транзакции, что и
 * вставка, поэтому конкурентные сессии не теряют запись.
 *
 * @module dsh-memory/quota
 */

/** Окно квоты: 24 часа. */
export const QUOTA_WINDOW_MS = 24 * 60 * 60 * 1_000

/** Код ошибки квоты. */
export const QUOTA_CODE = 'memory/quota-exceeded'

/** Ошибка превышения квоты. */
export class MemoryQuotaError extends Error {
  constructor({ limit, remaining, resetAt }) {
    super(`memory/quota-exceeded: исчерпан лимит ${limit} новых записей за 24ч; осталось ${remaining}; сброс ${new Date(resetAt).toISOString()}`)
    this.name = 'MemoryQuotaError'
    this.code = QUOTA_CODE
    this.limit = limit
    this.remaining = remaining
    this.resetAt = resetAt
  }
}

/**
 * Посчитать квоту без вставки.
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @param {{ limit?: number, key?: string, now?: number }} [options] — параметры.
 * @returns {{ limit: number, writes_24h: number, remaining: number, reset_at: number }} срез.
 */
export function quotaStatus(store, { limit = 200, key = store?.namespace, now = Date.now() } = {}) {
  const cutoff = now - QUOTA_WINDOW_MS
  const writes = typeof store.countQuotaWrites === 'function' ? store.countQuotaWrites(cutoff, key) : 0
  const oldest = typeof store.oldestQuotaWrite === 'function' ? store.oldestQuotaWrite(cutoff, key) : null
  const resetAt = oldest === null ? now + QUOTA_WINDOW_MS : oldest + QUOTA_WINDOW_MS
  const max = Number.isSafeInteger(limit) && limit >= 0 ? limit : 200
  return { limit: max, writes_24h: writes, remaining: Math.max(0, max - writes), reset_at: resetAt }
}

/** Проверить, можно ли создать новую запись; бросить MemoryQuotaError. */
export function assertQuota(store, { limit = 200, key = store?.namespace, now = Date.now() } = {}) {
  const status = quotaStatus(store, { limit, key, now })
  if (status.remaining <= 0) throw new MemoryQuotaError({ limit: status.limit, remaining: 0, resetAt: status.reset_at })
  return status
}
