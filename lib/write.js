/**
 * `memory.write` (задача 005): запись знания в память с дедупликацией и
 * провенансом.
 *
 * Контракт (спека §5.3): вход `{ text, title, kind, sources: [{ path?, ref? }],
 * confidence?, status?: "draft" }`, выход `{ id, deduped, status }`.
 *
 * Правила:
 * - запись всегда `draft`: `verified` ставится только `memory.verify` (006),
 *   поэтому `status: "verified"` здесь — ошибка, а не молчаливое понижение;
 * - `hash = sha256(kind|title|text)` (считает хранилище): повторная запись с тем
 *   же содержимым не создаёт дубль, а повышает `confidence` и объединяет
 *   провенанс (`deduped: true`). База для повышения — `max(текущая, входная)`,
 *   затем +0.1 за подтверждение: если дубль пришёл с более высокой уверенностью,
 *   шаг будет больше 0.1 — это задумано;
 * - без источника запись допустима только как `draft` с `confidence < 0.5`
 *   (дефолт 0.3); с источником дефолт 0.5. Потолок без источника — 0.49, и он
 *   действует в том числе на дубли: запись без `source_path`/`source_ref` и без
 *   `entry_sources` не выходит за 0.5, пока провенанс не появится. Верхняя
 *   граница draft `≤ 0.6` — правило задачи 013: запись от модели (автор
 *   `cascade:*`, `model*`, `triage*`) создаётся только как `draft` с
 *   `confidence ≤ 0.6`, включая дубли; человеческие записи этим потолком не
 *   ограничены. Контракт: write-back модели обязан передавать `author` с
 *   таким префиксом — иначе запись неотличима от человеческой и потолок к ней
 *   не применяется. Дубль от модели не повышает и не понижает уверенность
 *   человеческой записи (модель не подтверждает знание);
 * - провенанс: `entries.source_path`/`source_ref` — основной источник (первый
 *   из списка), полный список живёт в `entry_sources` (миграция 2 хранилища) и
 *   пополняется при каждом дубле;
 * - дедупликация идёт в рамках namespace хранилища: `memory.write` работает с
 *   уже открытым `MemoryStore` (namespace выбирает конфиг/воркспейс).
 *
 * @module dsh-memory/write
 */

import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { resolve as resolveFilePath } from 'node:path'
import { recordWriteMetric } from './metrics.js'
import { MemoryPolicyError, sourceNotCanonical } from './policy.js'
import { MemorySecretError, detectSecrets } from './secrets.js'
import { entryHash } from './store.js'
import { QUOTA_CODE, assertQuota } from './quota.js'

/** Допустимые `kind` записи (спека §5.1). */
export const ENTRY_KINDS = Object.freeze(['doc', 'decision', 'fact', 'answer', 'code-note'])

/** Единственный статус, который пишет `memory.write`. */
export const WRITE_STATUS = 'draft'

/** Нормализованный текст для identity (регистр/пробелы). */
export function normalizeIdentityText(text) {
  return String(text ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ')
}

/** Identity записи: normalized text + source.path + source.ref + class. */
export function entryIdentity({ text, path = null, ref = null, class: entryClass = 'facts' }) {
  const normPath = path === null || path === undefined ? '' : String(path).replace(/\\/g, '/').replace(/^\.\//u, '').trim()
  const normRef = ref === null || ref === undefined ? '' : String(ref).trim()
  return createHash('sha256')
    .update([normalizeIdentityText(text), normPath, normRef, entryClass ?? 'facts'].join('\u0000'), 'utf8')
    .digest('hex')
}

/** Дефолтная уверенность записи без источника — ниже порога 0.5. */
const CONFIDENCE_WITHOUT_SOURCE = 0.3

/** Потолок уверенности записи без провенанса: строго ниже 0.5 после округления. */
const MAX_CONFIDENCE_WITHOUT_SOURCE = 0.49

/** Дефолтная уверенность записи с источником. */
const CONFIDENCE_WITH_SOURCE = 0.5

/** Насколько подтверждение (дубль) поднимает уверенность. */
const CONFIRMATION_BOOST = 0.1

/**
 * Потолок `confidence` для записи от модели (правило 013): ответ модели —
 * черновик, а не проверенное знание.
 */
export const MAX_MODEL_CONFIDENCE = 0.6

/** Авторы, которых считаем моделью (write-back каскада/сабмодель). */
const MODEL_AUTHOR = /^(?:cascade|model|triage|role)(?:$|[:/_-])/iu

/**
 * Записать знание в память.
 *
 * @param {import('./store.js').MemoryStore} store — открытое хранилище namespace.
 * @param {object} input — что записать.
 * @param {string} input.text — полный текст знания.
 * @param {string} input.title — заголовок.
 * @param {string} input.kind — `doc` | `decision` | `fact` | `answer` | `code-note`.
 * @param {Array<{ path?: string, ref?: string }>} [input.sources] — провенанс: файл и/или коммит/задача/URL.
 * @param {number} [input.confidence] — уверенность 0..1; без источника обязана быть < 0.5 после округления.
 * @param {string} [input.status] — разрешён только `draft` (или отсутствие).
 * @param {string} [input.author] — автор записи (id сессии/логин).
 * @param {{ now?: () => number }} [options] — часы для `created_at`/`updated_at`.
 * @returns {{ id: number, deduped: boolean, status: string }} результат записи.
 */
export function writeMemory(store, input, { now = () => Date.now(), policy = null, workspace, quotaLimit = 200, quotaKey, skipQuota = false } = {}) {
  if (!store || typeof store.findEntryByHash !== 'function' || typeof store.insertEntry !== 'function' || typeof store.listEntrySources !== 'function') {
    throw new TypeError('dsh-memory: memory.write нужен открытый store (см. lib/store.js)')
  }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('dsh-memory: memory.write ждёт объект { text, title, kind, sources? }')
  }

  const kind = readKind(input.kind)
  if (input.class !== undefined && !['cards', 'facts', 'decisions'].includes(input.class)) {
    throw new TypeError('dsh-memory: class должен быть cards | facts | decisions')
  }
  const title = readRequiredString(input.title, 'title')
  const text = readRequiredString(input.text, 'text')
  const status = input.status ?? WRITE_STATUS
  if (status !== WRITE_STATUS) {
    throw new TypeError(`dsh-memory: memory.write пишет только "${WRITE_STATUS}"; "${status}" ставится другими инструментами`)
  }

  const sources = normalizeSources(input.sources)
  if (policy !== null) {
    for (const source of sources) {
      if (typeof source.path !== 'string') continue
      const reason = sourceNotCanonical(policy, source.path, { workspace })
      if (reason !== null) {
        try { store.recordMetric('write_blocked', { reason: 'source_not_canonical', path: source.path }) } catch { /* metric */ }
        throw new MemoryPolicyError(source.path, reason)
      }
    }
  }
  const secretCategories = detectSecrets(`${title}\n${text}`)
  if (secretCategories.length === 0) {
    const pathCategories = detectSecrets(sources.map((source) => source.path ?? '').join('\n'), { strictSources: true })
    const refCategories = detectSecrets(sources.map((source) => source.ref ?? '').join('\n'), { strictSources: true })
    const sourceCategories = [...pathCategories, ...refCategories]
    if (sourceCategories.length > 0) secretCategories.push(...sourceCategories)
  }
  if (secretCategories.length > 0) {
    try {
      store.recordMetric('write_blocked', { reason: 'secret', categories: secretCategories })
    } catch {
      // метрика не должна подменять отказ
    }
    throw new MemorySecretError(secretCategories)
  }
  const modelAuthored = isModelAuthor(input.author)
  const confidence = capModelConfidence(resolveConfidence(input.confidence, sources), modelAuthored)
  const hash = entryHash(kind, title, text)
  const timestamp = now()
  // В колонках entries — один основной файл и один основной ref: берём первые
  // заданные независимо, полный список остаётся в entry_sources.
  const primaryPath = sources.find((source) => source.path !== undefined)?.path ?? null
  const primaryRef = sources.find((source) => source.ref !== undefined)?.ref ?? null

  const entryClass = input.class ?? (kind === 'decision' ? 'decisions' : kind === 'answer' ? 'cards' : 'facts')
  const identity = entryIdentity({ text, path: primaryPath, ref: primaryRef, class: entryClass })
  const byIdentity = typeof store.findEntryByIdentity === 'function' ? store.findEntryByIdentity(identity) : null
  if (byIdentity === null && kind !== 'decision' && primaryPath !== null && typeof store.listEntriesBySource === 'function') {
    const draft = store.listEntriesBySource(primaryPath).find((entry) => entry.status === 'draft'
      && entry.author !== 'indexer'
      && (entry.class ?? 'facts') === entryClass
      && (entry.source_ref ?? null) === primaryRef)
    if (draft !== undefined) {
      store.updateEntry(draft.id, {
        title,
        text,
        hash,
        identity,
        confidence,
        sourcePath: primaryPath,
        sourceRef: primaryRef,
        class: entryClass,
        updatedAt: timestamp,
        version: Number(draft.version ?? 1) + 1,
      })
      store.addEntrySources(draft.id, sources)
      registerSourceFile(store, primaryPath, timestamp)
      recordWriteMetricSafely(store, { kind, status: 'draft', deduped: true, sourcesCount: sources.length })
      return { id: draft.id, deduped: true, status: 'draft' }
    }
  }
  const existing = byIdentity ?? store.findEntryByHash(hash)
  if (existing === null) {
    let version = 1
    let previousDecision = null
    if (kind === 'decision' && typeof store.findLatestDecision === 'function') {
      previousDecision = store.findLatestDecision(title)
      if (previousDecision !== null) version = Number(previousDecision.version ?? 1) + 1
    }
    const key = quotaKey ?? store.namespace
    let id
    const insert = () => store.insertEntry({
      kind,
      title,
      text,
      status: WRITE_STATUS,
      confidence,
      sourcePath: primaryPath,
      sourceRef: primaryRef,
      author: input.author ?? null,
      createdAt: timestamp,
      updatedAt: timestamp,
      class: entryClass,
      version,
      identity,
    }).id
    if (skipQuota) {
      id = insert()
    } else {
      try {
        store.transaction(() => {
          assertQuota(store, { limit: quotaLimit, key, now: timestamp })
          id = insert()
          store.recordQuotaWrite(key, timestamp)
        })
      } catch (error) {
        if (error?.code === QUOTA_CODE) {
          try { store.recordMetric('write_quota_exceeded', { limit: quotaLimit, key, remaining: error.remaining, reset_at: error.resetAt }) } catch { /* metric */ }
          throw error
        }
        // Гонка двух сессий на одной identity: UNIQUE(namespace,identity)
        // откатил вставку; вторая сессия должна обновить существующую.
        if (/UNIQUE constraint failed: entries\.(?:namespace, entries\.)?identity/u.test(String(error?.message ?? ''))) {
          const concurrent = store.findEntryByIdentity(identity)
          if (concurrent !== null) {
            store.updateEntry(concurrent.id, {
              confidence,
              updatedAt: timestamp,
              version: Number(concurrent.version ?? 1) + 1,
            })
            store.addEntrySources(concurrent.id, sources)
            return { id: concurrent.id, deduped: true, status: concurrent.status }
          }
        }
        throw error
      }
    }
    store.addEntrySources(id, sources)
    if (previousDecision !== null && typeof store.supersedeDecision === 'function') store.supersedeDecision(previousDecision.id, id)
    registerSourceFile(store, primaryPath, timestamp)
    recordWriteMetricSafely(store, { kind, status: WRITE_STATUS, deduped: false, sourcesCount: sources.length })
    return { id, deduped: false, status: WRITE_STATUS }
  }

  // Дубль: подтверждение повышает уверенность, провенанс объединяется.
  // Потолок зависит от фактического провенанса: у записи без источника он 0.49,
  // иначе — 1; запись от модели (текущая или входящая) не выходит за 0.6.
  const hasProvenance = sources.length > 0
    || Boolean(existing.source_path)
    || Boolean(existing.source_ref)
    || store.listEntrySources(existing.id).length > 0
  const existingHuman = typeof existing.author === 'string'
    && existing.author.trim() !== ''
    && !isModelAuthor(existing.author)
  const modelDraft = modelAuthored || isModelAuthor(existing.author)
  const provenanceCeiling = hasProvenance ? 1 : MAX_CONFIDENCE_WITHOUT_SOURCE
  let boosted
  if (modelAuthored && existingHuman) {
    // Модель не подтверждает человеческую запись и не понижает её уверенность:
    // ответ модели — черновик, а не проверка.
    boosted = roundConfidence(Number(existing.confidence) || 0)
  } else {
    const ceiling = modelDraft ? Math.min(provenanceCeiling, MAX_MODEL_CONFIDENCE) : provenanceCeiling
    boosted = roundConfidence(
      Math.min(ceiling, Math.max(Number(existing.confidence) || 0, confidence) + CONFIRMATION_BOOST),
    )
  }
  const patch = { confidence: boosted, updatedAt: timestamp, version: Number(existing.version ?? 1) + 1 , identity }
  if (!existing.source_path && primaryPath) patch.sourcePath = primaryPath
  if (!existing.source_ref && primaryRef) patch.sourceRef = primaryRef
  store.updateEntry(existing.id, patch)
  store.addEntrySources(existing.id, sources)
  registerSourceFile(store, primaryPath, timestamp)

  recordWriteMetricSafely(store, {
    kind,
    status: existing.status ?? WRITE_STATUS,
    deduped: true,
    sourcesCount: sources.length,
  })
  return { id: existing.id, deduped: true, status: existing.status ?? WRITE_STATUS }
}


/**
 * Зарегистрировать файл-источник в таблице sources: sha256 + mtime.
 *
 * Нужно для аудита draft→verified: у записи появляется проверяемый провенанс
 * (совпадает ли файл с тем, что был при записи). Ошибки не ломают запись знания.
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @param {string | null} primaryPath — путь к файлу-источнику.
 * @param {number} indexedAt — метка времени регистрации.
 * @returns {void}
 */
function registerSourceFile(store, primaryPath, indexedAt) {
  if (typeof primaryPath !== 'string' || primaryPath === '') return
  if (typeof store?.upsertSource !== 'function') return
  // Файл, который уже проиндексирован (включая stale-чанки после invalidate),
  // не перезаписываем: иначе memory_write замаскирует изменение A→B, и
  // индексатор навсегда оставит в памяти A.
  if (typeof store.countIndexedChunks === 'function' && store.countIndexedChunks(primaryPath) > 0) return
  try {
    const abs = resolveFilePath(primaryPath)
    const stat = statSync(abs)
    if (!stat.isFile()) return
    const sha256 = createHash('sha256').update(readFileSync(abs)).digest('hex')
    store.upsertSource({ path: primaryPath, sha256, mtime: stat.mtimeMs, indexedAt })
  } catch {
    // источник может быть относительным, сетевым или удалённым — запись не ломаем
  }
}

/**
 * Записать метрику `write`, не ломая запись знания при ошибке метрик.
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @param {{ kind: string, status: string, deduped: boolean, sourcesCount: number }} event — событие.
 * @returns {void}
 */
function recordWriteMetricSafely(store, event) {
  try {
    recordWriteMetric(store, event)
  } catch {
    // см. риск «плагин молчит при ошибке» в PLAN.md
  }
}

/**
 * Проверить и вернуть `kind` записи.
 *
 * @param {unknown} value — значение `kind`.
 * @returns {string} допустимый kind.
 */
function readKind(value) {
  const kind = readRequiredString(value, 'kind')
  if (!ENTRY_KINDS.includes(kind)) {
    throw new TypeError(`dsh-memory: kind должен быть одним из ${ENTRY_KINDS.join(', ')}; получено "${kind}"`)
  }
  return kind
}

/**
 * Проверить, что значение — непустая строка.
 *
 * @param {unknown} value — значение.
 * @param {string} field — имя поля для ошибки.
 * @returns {string} исходная строка.
 */
function readRequiredString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`dsh-memory: поле "${field}" должно быть непустой строкой`)
  }
  return value
}

/**
 * Нормализовать провенанс: массив `{ path?, ref? }`, в каждом элементе есть
 * хотя бы одно поле. Пустые строки приводятся к `undefined`.
 *
 * @param {unknown} value — `sources` из входа.
 * @returns {Array<{ path?: string, ref?: string }>} нормализованный список.
 */
function normalizeSources(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new TypeError('dsh-memory: sources должен быть массивом { path?, ref? }')

  return value.map((source, index) => {
    if (source === null || typeof source !== 'object' || Array.isArray(source)) {
      throw new TypeError(`dsh-memory: sources[${index}] должен быть объектом { path?, ref? }`)
    }
    const path = optionalString(source.path, `sources[${index}].path`)
    const ref = optionalString(source.ref, `sources[${index}].ref`)
    if (path === undefined && ref === undefined) {
      throw new TypeError(`dsh-memory: sources[${index}] должен содержать path или ref`)
    }
    return Object.freeze({ path, ref })
  })
}

/**
 * Прочитать необязательную непустую строку.
 *
 * @param {unknown} value — значение.
 * @param {string} field — имя поля для ошибки.
 * @returns {string | undefined} строка или undefined.
 */
function optionalString(value, field) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`dsh-memory: поле "${field}" должно быть непустой строкой`)
  }
  return value
}

/**
 * Определить уверенность записи и проверить правило «без источника — < 0.5».
 *
 * @param {unknown} value — `confidence` из входа (если задана).
 * @param {ReadonlyArray<unknown>} sources — нормализованный провенанс.
 * @returns {number} уверенность 0..1.
 */
function resolveConfidence(value, sources) {
  const hasSource = sources.length > 0
  const fallback = hasSource ? CONFIDENCE_WITH_SOURCE : CONFIDENCE_WITHOUT_SOURCE
  const confidence = value === undefined ? fallback : value

  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new TypeError('dsh-memory: confidence должна быть числом 0..1')
  }
  // Сверяем после округления: 0.495 без источника округлилось бы до 0.5 в БД,
  // а это уже нарушает «без источника — confidence < 0.5».
  const rounded = roundConfidence(confidence)
  if (!hasSource && rounded >= 0.5) {
    throw new RangeError('dsh-memory: запись без источника допустима только с confidence < 0.5')
  }
  return rounded
}

/**
 * Пришла ли запись от модели (write-back каскада/сабмодель).
 *
 * @param {unknown} author — автор записи.
 * @returns {boolean} true для `cascade:*`, `model*`, `triage*`.
 */
function isModelAuthor(author) {
  return typeof author === 'string' && MODEL_AUTHOR.test(author.trim())
}

/**
 * Ограничить уверенность записи от модели потолком 0.6 (правило 013).
 *
 * @param {number} confidence — уже округлённая уверенность.
 * @param {boolean} modelAuthored — запись от модели.
 * @returns {number} уверенность ≤ 0.6 для модели.
 */
function capModelConfidence(confidence, modelAuthored) {
  return modelAuthored ? roundConfidence(Math.min(confidence, MAX_MODEL_CONFIDENCE)) : confidence
}

/**
 * Округлить уверенность до сотых, чтобы 0.5 + 0.1 не превращалось в
 * 0.6000000000000001 в отчётах и тестах.
 *
 * @param {number} value — уверенность.
 * @returns {number} округлённая уверенность.
 */
function roundConfidence(value) {
  return Math.round(value * 100) / 100
}
