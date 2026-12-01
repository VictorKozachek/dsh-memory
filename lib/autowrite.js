/**
 * Rate-limit автозаписей L2/L3 (задача 055).
 *
 * Ключ — карточка (из `#123`/`.kanban/tasks/123.md`) и ход, иначе session id +
 * хэш запроса. Дубль по hash не считается новой записью: лимит расходуется
 * только после реальной вставки. При превышении автозапись тихо пропускается,
 * ход не падает, пишется метрика `write_rate_limited`.
 *
 * @module dsh-memory/autowrite
 */

import { createHash } from 'node:crypto'

/** Лимит автозаписей на карточку/ход по умолчанию. */
export const AUTOWRITE_LIMIT = 3

/**
 * Ключ автозаписи: карточка/ход, иначе session id + hash запроса.
 *
 * @param {{ query?: string, sessionId?: string, turn?: number }} input — контекст.
 * @returns {{ key: string, cardId: string | null }} ключ и карточка.
 */
export function autowriteKey({ query = '', sessionId = '', turn = 0 } = {}) {
  const text = String(query)
  const card = text.match(/(?:\.kanban\/tasks\/|#|карточк[а-яё]*\s*)(\d{1,4})\b/iu)
  const cardId = card === null ? null : card[1]
  const hash = createHash('sha256').update(text.trim().toLowerCase()).digest('hex').slice(0, 16)
  return {
    key: cardId === null ? `${sessionId || 'session'}:${hash}:${turn}` : `${cardId}:${turn}`,
    cardId,
  }
}

/**
 * Создать in-memory лимитер на карточку/ход.
 *
 * @param {{ limit?: number }} [options] — лимит.
 * @returns {{ canWrite: (key: string) => boolean, consume: (key: string) => void, count: (key: string) => number, limit: number }} лимитер.
 */
export function createAutowriteLimiter({ limit = AUTOWRITE_LIMIT } = {}) {
  const max = Number.isSafeInteger(limit) && limit > 0 ? limit : AUTOWRITE_LIMIT
  const used = new Map()
  return {
    limit: max,
    canWrite(key) {
      return (used.get(key) ?? 0) < max
    },
    consume(key) {
      used.set(key, (used.get(key) ?? 0) + 1)
    },
    count(key) {
      return used.get(key) ?? 0
    },
  }
}
