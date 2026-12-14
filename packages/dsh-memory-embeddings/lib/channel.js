/**
 * Каналы гибридного поиска (задача 016): brute-force косинус по векторам в
 * SQLite BLOB. Канал всегда работает с `store`, который передал основной
 * `memory.search`, а не с замыканием, иначе id из чужого namespace могли бы
 * резолвиться в текущий.
 *
 * - {@link createLocalChannel} — синхронный канал для локального провайдера;
 * - {@link createAsyncChannel} — канал для API/Ollama: перед поиском досчитывает
 *   векторы и эмбеддинг запроса (используется `searchMemoryAsync`/hook).
 *
 * @module dsh-memory-embeddings/channel
 */

import { backfillEmbeddings } from './backfill.js'

/**
 * Косинус двух векторов.
 *
 * @param {Float32Array} left — вектор.
 * @param {Float32Array} right — вектор.
 * @returns {number} косинус (-1..1); 0 при нулевом векторе.
 */
export function cosineSimilarity(left, right) {
  if (!left || !right || left.length !== right.length) return 0
  let dot = 0
  let leftNorm = 0
  let rightNorm = 0
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index] * right[index]
    leftNorm += left[index] * left[index]
    rightNorm += right[index] * right[index]
  }
  if (leftNorm === 0 || rightNorm === 0) return 0
  return dot / Math.sqrt(leftNorm * rightNorm)
}

/**
 * Создать синхронный канал для локального провайдера.
 *
 * @param {object} options — параметры.
 * @param {{ embedOne: (text: string) => Float32Array, model: string }} options.provider — локальный провайдер.
 * @param {string} [options.model] — id модели.
 * @param {number} [options.weight] — вес канала в RRF.
 * @returns {{ name: string, weight: number, search: Function }} канал.
 */
export function createLocalChannel({ provider, model = provider.model, weight = 0.5 } = {}) {
  return {
    name: 'embeddings',
    weight,
    // Локальный провайдер — хэшированные слова/триграммы (лексика, не смысл):
    // L1-ответу по парафразу (082) он доверять нельзя, иначе sort/sum снова
    // получит чужой скрипт (078).
    semantic: false,
    /**
     * @param {{ store: import('@vkozachek/dsh-memory').MemoryStore, query: string, limit?: number }} input — запрос и хранилище.
     * @returns {Array<{ id: number, score: number }>} кандидаты по убыванию.
     */
    search({ store, query, limit = 20, kinds, status } = {}) {
      if (!store || typeof store.listEmbeddings !== 'function' || typeof query !== 'string' || query.trim() === '') return []
      // Локальный провайдер синхронный: досчитываем отсутствующие векторы прямо
      // перед поиском, чтобы канал работал для любого воркспейса/сессии.
      for (const row of store.listEntriesWithoutEmbedding(model)) {
        store.upsertEmbedding({
          entryId: row.id,
          model,
          vector: provider.embedOne(`${row.title}\n${row.text}`),
        })
      }
      return nearestByCosine(store, provider.embedOne(query), model, limit, { kinds, status })
    },
  }
}

/**
 * Создать асинхронный канал для API/Ollama: векторы досчитываются батчами,
 * эмбеддинг запроса считается через провайдер. Основной пакет вызывает его
 * через `searchMemoryAsync`/`buildMemoryBlockAsync`.
 *
 * @param {object} options — параметры.
 * @param {{ embed: (texts: string[]) => Promise<{ vectors: Float32Array[] }>, model: string }} options.provider — async-провайдер.
 * @param {string} [options.model] — id модели.
 * @param {number} [options.weight] — вес в RRF.
 * @param {number} [options.batch_size] — размер батча бэкфилла.
 * @param {boolean} [options.backfill] — досчитывать векторы перед поиском (по умолчанию да).
 * @param {(level: string, message: string) => void} [options.log] — лог.
 * @returns {{ name: string, weight: number, search: Function }} асинхронный канал.
 */
export function createAsyncChannel({
  provider,
  model = provider.model,
  weight = 0.5,
  batch_size = 32,
  backfill = true,
  log = () => {},
} = {}) {
  const prepared = new WeakSet()
  const known = new Set()
  return {
    name: 'embeddings',
    weight,
    // API/Ollama/ONNX-провайдеры дают семантический косинус — им можно доверять
    // L1-ответ на смысловом парафразе (082, порог cascade.semantic_threshold).
    semantic: true,
    /** Закрыть worker провайдера при выгрузке/тесте. */
    close() {
      provider.close?.()
    },
    /**
     * Событие `memory/entries-changed`: помечаем известные store как грязные,
     * чтобы следующий поиск досчитал только новые/изменённые записи.
     *
     * @returns {void}
     */
    entriesChanged() {
      for (const store of known) prepared.delete(store)
    },
    async search({ store, query, limit = 20, signal, kinds, status } = {}) {
      if (!store || typeof store.listEmbeddings !== 'function' || typeof query !== 'string' || query.trim() === '') return []
      const aborted = () => Object.assign(new Error('поиск эмбеддингов прерван'), { name: 'AbortError' })
      if (signal?.aborted) throw aborted()
      known.add(store)
      // Первый поиск/событие entries-changed — досчитываем отсутствующие
      // векторы; обычный поиск не сканирует таблицу на каждом ходе.
      if (backfill && !prepared.has(store)) {
        const summary = await backfillEmbeddings({ store, provider, model, batch_size, log })
        if (signal?.aborted) throw aborted()
        // Если часть батчей не посчитана, не кэшируем успех: следующий поиск
        // повторит досчёт; entries-changed тоже сбрасывает prepared.
        if (summary.failed === 0) prepared.add(store)
      }
      if (signal?.aborted) throw aborted()
      const { vectors } = await provider.embed([query])
      const queryVector = vectors?.[0]
      if (!(queryVector instanceof Float32Array) || queryVector.length === 0) return []
      return nearestByCosine(store, queryVector, model, limit, { kinds, status })
    },
  }
}

/**
 * Brute-force косинус по векторам выбранной модели в переданном store.
 *
 * 083: канал уважает `kinds`/`status` до обрезки по `limit`. Раньше он отдавал
 * top-N по всем записям, а фильтр применялся уже в searchMemory — на большом
 * корпусе verified-answer мог не попасть в top-N (recall семантического
 * L1-кандидата). Фильтр по kind/status дешёвый: getEntry вызывается только для
 * кандидатов в порядке убывания косинуса, пока не наберётся limit.
 *
 * @param {object} store — хранилище.
 * @param {Float32Array} queryVector — вектор запроса.
 * @param {string} model — id модели.
 * @param {number} limit — сколько вернуть.
 * @param {{ kinds?: string[], status?: 'verified' | 'all' }} [filters] — фильтры.
 * @returns {Array<{ id: number, score: number }>} кандидаты.
 */
function nearestByCosine(store, queryVector, model, limit, { kinds, status } = {}) {
  const wantedKinds = Array.isArray(kinds) && kinds.length > 0 ? new Set(kinds) : null
  const verifiedOnly = status === 'verified'
  const candidates = store.listEmbeddings(model)
    .map((row) => ({ id: row.entryId, score: cosineSimilarity(queryVector, row.vector) }))
    .filter((row) => row.score > 0)
    .sort((left, right) => right.score - left.score)
  if (wantedKinds === null && !verifiedOnly) return candidates.slice(0, limit)
  const hits = []
  for (const row of candidates) {
    let entry
    try {
      entry = store.getEntry(row.id)
    } catch {
      entry = null
    }
    if (entry === null || entry === undefined) continue
    if (verifiedOnly && entry.status !== 'verified') continue
    if (wantedKinds !== null && !wantedKinds.has(entry.kind)) continue
    hits.push(row)
    if (hits.length >= limit) break
  }
  return hits
}
