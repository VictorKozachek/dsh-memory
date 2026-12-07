/**
 * Атомарный экспорт метрик памяти в файл (задача 071, P2).
 *
 * Зачем: `dsh-memory metrics --json` — ручной срез, а внешнему сборщику нужен
 * регулярный файл со стабильной схемой. Модуль:
 * - собирает срез по store через `memoryStats` (без текстов записей и
 *   запросов: только счётчики, пути-источники и хэши `top_misses`); local и
 *   опциональный shared лежат в `namespaces` раздельно (`scope`);
 * - пишет JSON атомарно: временный файл в том же каталоге → `fsync` → `rename`,
 *   права `0600`, каталог `0700`;
 * - по желанию ротирует старый файл в `<file>.1` по TTL;
 * - отдаёт ошибки значением `{ ok: false, error }`, а не исключением: экспорт
 *   не должен ломать ход агента.
 *
 * Формат файла совпадает по форме с `dsh-memory metrics --json`:
 * `{ schema: 1, generated_at, db_path, namespaces: [...], totals: {...} }`.
 * В `namespaces` — сырые срезы `memoryStats` (+ `scope`), в `totals` — их
 * одно-строчный агрегат.
 *
 * @module dsh-memory/metrics-export
 */

import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { memoryStats } from './metrics.js'

/** Версия схемы файла; меняется только при несовместимом изменении полей. */
export const METRICS_SCHEMA = 1

/** Минимальный/максимальный интервал таймера: защита от busy-loop и суток. */
const MIN_INTERVAL_MS = 10
const MAX_INTERVAL_MS = 24 * 60 * 60 * 1_000
const DEFAULT_INTERVAL_MS = 60 * 1_000
const DEFAULT_MAX_AGE_DAYS = 7
const DEFAULT_DEBOUNCE_MS = 500
/** Потолок tracked-воркспейсов: память процесса не растёт с числом сессий. */
export const MAX_TRACKED_WORKSPACES = 64

/** Раскрыть `~` в домашний каталог (как CLI/хранилище). */
export function expandHome(path) {
  const value = String(path ?? '')
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  return value
}

/**
 * Закрыть каталог экспорта до `0700`, если он наш. Чужой каталог не трогаем:
 * в него можно писать, но менять права — нет.
 *
 * @param {string} directory — каталог целевого файла.
 * @returns {void}
 */
function ensurePrivateDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  try {
    const stat = statSync(directory)
    const uid = typeof process.getuid === 'function' ? process.getuid() : null
    if (uid === null || stat.uid === uid) chmodSync(directory, 0o700)
  } catch {
    // Не удалось прочитать/изменить права — запись всё равно может пройти.
  }
}

/**
 * `fsync` каталога после `rename`, чтобы запись имени файла пережила сбой.
 * На платформах без поддержки (Windows) — best effort, не ломая экспорт.
 *
 * @param {string} directory — каталог.
 * @returns {void}
 */
function fsyncDirectory(directory) {
  let descriptor = null
  try {
    descriptor = openSync(directory, 'r')
    fsyncSync(descriptor)
  } catch {
    // Каталог нельзя открыть/синхронизировать — файл уже записан.
  } finally {
    if (descriptor !== null) {
      try {
        closeSync(descriptor)
      } catch {
        // дескриптор мог закрыться сам
      }
    }
  }
}

/**
 * Путь файла экспорта: явный `metrics_export.path` или `<db_path>/metrics.json`.
 *
 * @param {string | undefined} path — настроенный путь (может быть пустым).
 * @param {string} [dbPath] — каталог БД из конфига.
 * @returns {string} абсолютный путь.
 */
export function resolveMetricsFile(path, dbPath = '~/.dsh/memory') {
  const configured = typeof path === 'string' ? path.trim() : ''
  const target = configured !== '' ? configured : join(String(dbPath || '~/.dsh/memory'), 'metrics.json')
  return resolve(expandHome(target))
}

/**
 * Суммы по namespace — та же форма, что `totals` у `dsh-memory metrics --json`:
 * `namespaces`, `entries`, by_*, search/hit-rate, injected/saved/net и
 * `top_misses`. Квота в totals не суммируется: это per-store состояние
 * (`quota_limit`, `writes_24h`, `quota_remaining`, `quota_reset_at` в каждом
 * элементе `namespaces`). Процентили поиска не складываются: `avg_search_ms`
 * взвешен по числу поисков, `p50/p95` в totals отсутствуют (их нельзя честно
 * агрегировать без сырых замеров). Один namespace даёт totals, совпадающий со
 * `memoryStats` по числам.
 *
 * @param {Array<Record<string, any>>} databases — статистики namespace/ошибки.
 * @returns {Record<string, any>} агрегат.
 */
export function aggregateMetrics(databases) {
  const good = databases.filter((row) => row?.error === undefined)
  const byStatus = { draft: 0, verified: 0, stale: 0 }
  const byAuthor = {}
  const sum = (key) => good.reduce((total, row) => total + (Number(row[key]) || 0), 0)
  for (const row of good) {
    for (const key of ['draft', 'verified', 'stale']) byStatus[key] += Number(row.by_status?.[key]) || 0
    for (const [author, count] of Object.entries(row.by_author ?? {})) {
      byAuthor[author] = (byAuthor[author] ?? 0) + (Number(count) || 0)
    }
  }
  const byNamespace = {}
  const bySource = {}
  for (const row of good) {
    if (typeof row.namespace === 'string') {
      // by_namespace в memoryStats — active-only (draft+verified), не entries
      // со stale.
      const active = row.by_namespace?.[row.namespace] ?? Math.max(0, (Number(row.by_status?.draft) || 0) + (Number(row.by_status?.verified) || 0))
      byNamespace[row.namespace] = (byNamespace[row.namespace] ?? 0) + active
    }
    for (const [path, count] of Object.entries(row.by_source ?? {})) bySource[path] = (bySource[path] ?? 0) + (Number(count) || 0)
  }
  const searchCount = sum('search_count')
  const searchHits = sum('search_hits')
  const latencyWeighted = good.reduce((total, row) => total + (Number(row.avg_search_ms) || 0) * (Number(row.search_count) || 0), 0)
  const bySourceTokens = {}
  for (const row of good) {
    for (const [source, tokens] of Object.entries(row.by_source_tokens ?? {})) bySourceTokens[source] = (bySourceTokens[source] ?? 0) + (Number(tokens) || 0)
  }
  const savedRoute = sum('saved_route_tokens')
  const savedRetrieval = sum('saved_retrieval_tokens')
  // Промахи агрегируются по query_hash: один и тот же запрос в разных
  // namespace — одна строка, count складывается, last_ts — максимум.
  const misses = new Map()
  for (const row of good) {
    for (const miss of row.top_misses ?? []) {
      const hash = typeof miss?.query_hash === 'string' && miss.query_hash !== '' ? miss.query_hash : 'unknown'
      const current = misses.get(hash) ?? { query_hash: hash, count: 0, last_ts: 0 }
      current.count += Number(miss.count) || 0
      current.last_ts = Math.max(current.last_ts, Number(miss.last_ts) || 0)
      misses.set(hash, current)
    }
  }
  const topMisses = [...misses.values()]
    .sort((left, right) => right.count - left.count || right.last_ts - left.last_ts)
    .slice(0, 5)
  return {
    namespaces: good.length,
    entries: sum('entries'),
    by_status: byStatus,
    by_author: byAuthor,
    by_namespace: byNamespace,
    by_source: bySource,
    db_bytes: sum('db_bytes'),
    search_count: searchCount,
    search_hits: searchHits,
    hit_rate: searchCount === 0 ? 0 : Math.round((searchHits / searchCount) * 1_000) / 1_000,
    avg_search_ms: searchCount === 0 ? null : Math.round((latencyWeighted / searchCount) * 1_000) / 1_000,
    injected_tokens: sum('injected_tokens'),
    by_source_tokens: bySourceTokens,
    saved_route_tokens: savedRoute,
    saved_retrieval_tokens: savedRetrieval,
    saved_basis: savedRetrieval > 0 ? 'ab' : savedRoute > 0 ? 'route' : 'none',
    net_tokens: sum('net_tokens'),
    tokens_saved_estimate: savedRoute,
    top_misses: topMisses,
  }
}

/**
 * Ключ дедупликации локального среза: store (namespace) — один срез на
 * store/namespace. Два воркспейса с одинаковым `basename` открывают один store,
 * поэтому второй срез считал бы те же записи в totals дважды.
 *
 * @param {import('./store.js').MemoryStore} store — открытый store.
 * @returns {string | import('./store.js').MemoryStore} ключ.
 */
function localSliceKey(store) {
  return typeof store.namespace === 'string' && store.namespace !== '' ? `namespace:${store.namespace}` : store
}

/**
 * Собрать один снимок для нескольких local-воркспейсов и одного shared.
 * `namespaces` — по строке на store/namespace (`scope: 'local'`, `workspace`
 * для различения) плюс одна строка shared (`scope: 'shared'`); `totals` —
 * сумма по всем. Так один файл не затирает предыдущий воркспейс.
 *
 * Несколько tracked-воркспейсов могут делить один store (одинаковый namespace
 * `auto`/basename): такой store даёт одну local-строку, а все его воркспейсы
 * перечислены в `workspaces` (первый — в `workspace`). Иначе `totals.entries`,
 * `by_namespace` и `db_bytes` считали бы записи одного store дважды.
 *
 * @param {{
 *   locals?: Array<{
 *     store: import('./store.js').MemoryStore,
 *     workspace?: string,
 *     draftAgeDays?: number,
 *     quotaLimit?: number,
 *     quotaKey?: string,
 *   }>,
 *   sharedStore?: import('./store.js').MemoryStore | null,
 *   sharedQuotaLimit?: number,
 *   sharedQuotaKey?: string,
 *   draftAgeDays?: number,
 *   now?: number,
 *   dbPath?: string | null,
 * }} [options] — local-срезы и общий shared.
 * @returns {Record<string, any>} JSON-совместимый снимок.
 */
export function buildMultiMetricsExport({
  locals = [],
  sharedStore = null,
  sharedQuotaLimit = 200,
  sharedQuotaKey = sharedStore?.namespace,
  draftAgeDays = 7,
  now = Date.now(),
  dbPath = null,
} = {}) {
  const namespaces = []
  const localSlices = new Map()
  for (const local of locals) {
    const store = local?.store
    if (!store || typeof store.listMetrics !== 'function') continue
    const workspace = typeof local.workspace === 'string' && local.workspace !== '' ? local.workspace : null
    const key = localSliceKey(store)
    const existing = localSlices.get(key)
    if (existing !== undefined) {
      if (workspace !== null && !existing.workspaces.includes(workspace)) existing.workspaces.push(workspace)
      continue
    }
    const row = {
      ...memoryStats(store, {
        now,
        draftAgeDays: local.draftAgeDays ?? draftAgeDays,
        quotaLimit: local.quotaLimit ?? 200,
        quotaKey: local.quotaKey ?? local.workspace ?? store.namespace,
      }),
      scope: 'local',
    }
    if (workspace !== null) row.workspace = workspace
    localSlices.set(key, { row, workspaces: workspace === null ? [] : [workspace] })
    namespaces.push(row)
  }
  for (const { row, workspaces } of localSlices.values()) {
    if (row.workspace === undefined && workspaces.length > 0) row.workspace = workspaces[0]
    // Алиасы нужны, когда один store/namespace обслуживает несколько воркспейсов.
    if (workspaces.length > 1) row.workspaces = workspaces
  }
  if (sharedStore !== null && sharedStore !== undefined && typeof sharedStore.listMetrics === 'function') {
    namespaces.push({
      ...memoryStats(sharedStore, { now, draftAgeDays, quotaLimit: sharedQuotaLimit, quotaKey: sharedQuotaKey }),
      scope: 'shared',
    })
  }
  if (namespaces.length === 0) {
    throw new TypeError('dsh-memory: metrics export нужен хотя бы один открытый store')
  }
  return {
    schema: METRICS_SCHEMA,
    generated_at: new Date(now).toISOString(),
    db_path: dbPath,
    namespaces,
    totals: aggregateMetrics(namespaces),
  }
}

/**
 * Собрать снимок для одного local store (совместимый вход `exportMetrics`).
 * Для нескольких воркспейсов — {@link buildMultiMetricsExport}.
 *
 * @param {import('./store.js').MemoryStore} store — открытый local store.
 * @param {{
 *   now?: number,
 *   dbPath?: string | null,
 *   sharedStore?: import('./store.js').MemoryStore | null,
 *   workspace?: string | null,
 *   draftAgeDays?: number,
 *   quotaLimit?: number,
 *   quotaKey?: string,
 *   sharedQuotaLimit?: number,
 *   sharedQuotaKey?: string,
 * }} [options] — время, путь БД, shared store и параметры квоты (как `memory_stats`).
 * @returns {Record<string, any>} JSON-совместимый снимок.
 */
export function buildMetricsExport(store, {
  now = Date.now(),
  dbPath = null,
  sharedStore = null,
  workspace = null,
  draftAgeDays = 7,
  quotaLimit = 200,
  quotaKey = store?.namespace,
  sharedQuotaLimit = quotaLimit,
  sharedQuotaKey,
} = {}) {
  if (!store || typeof store.listMetrics !== 'function') {
    throw new TypeError('dsh-memory: metrics export нужен открытый store')
  }
  return buildMultiMetricsExport({
    locals: [{ store, workspace, draftAgeDays, quotaLimit, quotaKey }],
    sharedStore,
    sharedQuotaLimit,
    // Shared-запись quota-ключа — воркспейс (`quotaKey`), поэтому по
    // умолчанию берём его, а не имя shared-namespace.
    sharedQuotaKey: sharedQuotaKey ?? quotaKey ?? sharedStore?.namespace,
    draftAgeDays,
    now,
    dbPath,
  })
}

/**
 * Атомарно записать JSON в файл: `<file>.<pid>.<uuid>.tmp` → fsync → rename →
 * fsync каталога. Старый файл при `rotateOlderThanMs > 0` и просрочке уезжает в
 * `<file>.1`; `0` — без ротации.
 *
 * @param {string} file — целевой путь.
 * @param {unknown} payload — JSON-совместимое значение.
 * @param {{ rotateOlderThanMs?: number, now?: number }} [options] — TTL ротации и время.
 * @returns {{ file: string, bytes: number, rotated: string | null }} результат.
 */
export function writeMetricsFile(file, payload, { rotateOlderThanMs = 0, now = Date.now() } = {}) {
  const target = resolve(expandHome(file))
  const directory = dirname(target)
  ensurePrivateDirectory(directory)

  let rotated = null
  if (rotateOlderThanMs > 0 && existsSync(target)) {
    try {
      if (now - statSync(target).mtimeMs > rotateOlderThanMs) {
        const previous = `${target}.1`
        rmSync(previous, { force: true })
        renameSync(target, previous)
        rotated = previous
      }
    } catch {
      // Ротация — обслуживание, а не причина не писать свежий срез.
    }
  }

  const text = `${JSON.stringify(payload, null, 2)}\n`
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`
  try {
    const descriptor = openSync(temp, 'wx', 0o600)
    try {
      writeSync(descriptor, text, null, 'utf8')
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    chmodSync(temp, 0o600)
    renameSync(temp, target)
    fsyncDirectory(directory)
    chmodSync(target, 0o600)
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {
      // временный файл мог не создаться
    }
    throw error
  }
  return { file: target, bytes: Buffer.byteLength(text), rotated }
}

/**
 * Экспорт одного снимка в файл. Ошибка возвращается значением: вызывающий
 * (хук/таймер) не должен падать.
 *
 * @param {import('./store.js').MemoryStore} store — local store.
 * @param {{
 *   file: string,
 *   now?: number,
 *   rotateOlderThanMs?: number,
 *   dbPath?: string | null,
 *   sharedStore?: import('./store.js').MemoryStore | null,
 *   draftAgeDays?: number,
 *   quotaLimit?: number,
 *   quotaKey?: string,
 *   sharedQuotaLimit?: number,
 *   sharedQuotaKey?: string,
 * }} options — параметры, shared store и квота.
 * @returns {{ ok: true, file: string, bytes: number, rotated: string | null } | { ok: false, file: string, error: string }} результат.
 */
export function exportMetrics(store, {
  file,
  now = Date.now(),
  rotateOlderThanMs = 0,
  dbPath = null,
  sharedStore = null,
  draftAgeDays = 7,
  quotaLimit = 200,
  quotaKey = store?.namespace,
  sharedQuotaLimit = quotaLimit,
  sharedQuotaKey = quotaKey ?? sharedStore?.namespace,
}) {
  const target = resolve(expandHome(file))
  try {
    const payload = buildMetricsExport(store, {
      now,
      dbPath,
      sharedStore,
      draftAgeDays,
      quotaLimit,
      quotaKey,
      sharedQuotaLimit,
      sharedQuotaKey,
    })
    const written = writeMetricsFile(target, payload, { rotateOlderThanMs, now })
    return { ok: true, ...written }
  } catch (error) {
    return { ok: false, file: target, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Экспорт агрегата по нескольким local-воркспейсам и одному shared в один
 * файл. Ошибка возвращается значением, как у {@link exportMetrics}.
 *
 * @param {Array<{ store: import('./store.js').MemoryStore, workspace?: string, draftAgeDays?: number, quotaLimit?: number, quotaKey?: string }>} locals — local-срезы.
 * @param {{
 *   file: string,
 *   now?: number,
 *   rotateOlderThanMs?: number,
 *   dbPath?: string | null,
 *   sharedStore?: import('./store.js').MemoryStore | null,
 *   draftAgeDays?: number,
 *   sharedQuotaLimit?: number,
 *   sharedQuotaKey?: string,
 * }} options — параметры, shared store и квота.
 * @returns {{ ok: true, file: string, bytes: number, rotated: string | null } | { ok: false, file: string, error: string }} результат.
 */
export function exportMultiMetrics(locals, {
  file,
  now = Date.now(),
  rotateOlderThanMs = 0,
  dbPath = null,
  sharedStore = null,
  draftAgeDays = 7,
  sharedQuotaLimit = 200,
  sharedQuotaKey = sharedStore?.namespace,
}) {
  const target = resolve(expandHome(file))
  try {
    const payload = buildMultiMetricsExport({
      locals,
      sharedStore,
      sharedQuotaLimit,
      sharedQuotaKey,
      draftAgeDays,
      now,
      dbPath,
    })
    const written = writeMetricsFile(target, payload, { rotateOlderThanMs, now })
    return { ok: true, ...written }
  } catch (error) {
    return { ok: false, file: target, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Таймер/дебаунс-экспорт для плагина. Включён только при
 * `metrics_export.enabled: true`; ошибки пишутся в лог и не пробрасываются.
 *
 * Workspace приходит только от сессии (`storeFor(workspace)` в плагине,
 * `memory.exportMetrics(workspace)`): `process.cwd()` здесь не используется —
 * в одном процессе DSH живут сессии разных воркспейсов. Экспортёр запоминает
 * воркспейсы через `track` (LRU, не больше {@link MAX_TRACKED_WORKSPACES}) и
 * пишет один агрегат `namespaces` по всем tracked local + shared, поэтому
 * изменение одного воркспейса не затирает остальные. `schedule(null)` —
 * обновить агрегат после изменения shared; `stop` чистит tracked.
 *
 * @param {{
 *   config?: Record<string, any>,
 *   storeProvider?: (workspace: string) => import('./store.js').MemoryStore | null,
 *   sharedStoreProvider?: (workspace: string) => import('./store.js').MemoryStore | null,
 *   policyProvider?: (workspace: string) => ({ quota?: { writes_per_day?: number } } | null),
 *   log?: (level: 'debug' | 'info' | 'warn', message: string) => void,
 *   now?: () => number,
 *   debounceMs?: number,
 * }} [options] — зависимости.
 * @returns {{
 *   file: string,
 *   intervalMs: number,
 *   track: (workspace: string) => void,
 *   workspaces: () => string[],
 *   exportNow: (workspace: string) => Record<string, any>,
 *   schedule: (workspace?: string | null) => void,
 *   start: () => void,
 *   stop: () => void,
 * } | null} экспортёр или null, если выключен.
 */
export function createMetricsExporter({
  config = {},
  storeProvider = null,
  sharedStoreProvider = null,
  policyProvider = null,
  log = () => {},
  now = Date.now,
  debounceMs = DEFAULT_DEBOUNCE_MS,
} = {}) {
  const settings = config?.metrics_export ?? {}
  if (settings.enabled !== true) return null

  const dbPath = resolve(expandHome(String(config.db_path || '~/.dsh/memory')))
  const file = resolveMetricsFile(settings.path, dbPath)
  const intervalMs = Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, Number(settings.interval_ms) || DEFAULT_INTERVAL_MS))
  // 0 — валидное значение «без ротации»; `|| 7` превращал его в неделю.
  const maxAgeDaysRaw = Number(settings.max_age_days)
  const maxAgeDays = Number.isFinite(maxAgeDaysRaw) && maxAgeDaysRaw >= 0 ? maxAgeDaysRaw : DEFAULT_MAX_AGE_DAYS
  const rotateOlderThanMs = maxAgeDays * 24 * 60 * 60 * 1_000
  const draftAgeDays = Number(config?.retention?.draft_age_days) >= 1
    ? Number(config.retention.draft_age_days)
    : 7
  const tracked = new Map()
  let timer = null
  let pending = null

  /** Валидный workspace — непустая строка; cwd подставлять нельзя. */
  const validWorkspace = (workspace) => typeof workspace === 'string' && workspace.trim() !== ''

  /**
   * Запомнить воркспейс сессии. Порядок — LRU: при переполнении вытесняется
   * самый давно не виденный, чтобы tracked не рос бесконечно.
   */
  const track = (workspace) => {
    if (!validWorkspace(workspace)) return
    tracked.delete(workspace)
    tracked.set(workspace, now())
    while (tracked.size > MAX_TRACKED_WORKSPACES) {
      const oldest = tracked.keys().next().value
      if (oldest === undefined) break
      tracked.delete(oldest)
    }
  }

  /** Shared-срез отделён от local; его ошибка не отменяет экспорт local. */
  const sharedFor = (workspace) => {
    if (typeof sharedStoreProvider !== 'function') return null
    try {
      return sharedStoreProvider(workspace) ?? null
    } catch (error) {
      log('warn', `shared-метрики недоступны: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  /** Лимит квоты — из policy воркспейса, как в `memory_stats`. */
  const quotaLimitFor = (workspace) => {
    if (typeof policyProvider !== 'function') return 200
    try {
      const configured = Number(policyProvider(workspace)?.quota?.writes_per_day)
      return Number.isSafeInteger(configured) && configured >= 0 ? configured : 200
    } catch (error) {
      log('warn', `policy квоты недоступна: ${error instanceof Error ? error.message : String(error)}`)
      return 200
    }
  }

  /** Собрать local-срезы по всем tracked; один недоступный store не отменяет остальные. */
  const collectLocals = () => {
    const locals = []
    for (const workspace of [...tracked.keys()]) {
      let store = null
      try {
        store = typeof storeProvider === 'function' ? storeProvider(workspace) : null
      } catch (error) {
        log('warn', `local-метрики недоступны (${workspace}): ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      if (!store) {
        log('warn', `store не открыт для workspace ${workspace}`)
        continue
      }
      locals.push({ store, workspace, quotaLimit: quotaLimitFor(workspace), quotaKey: workspace })
    }
    return locals
  }

  /** Один агрегат по всем tracked local + shared; файл не затирает воркспейсы. */
  const runAll = () => {
    if (tracked.size === 0) return { ok: false, file, error: 'workspace не указан' }
    const locals = collectLocals()
    if (locals.length === 0) {
      log('warn', 'экспорт метрик не выполнен: ни один store не открыт')
      return { ok: false, file, error: 'store не открыт' }
    }
    // Shared-запись (`memory_write({scope:'shared'})`) кладёт квоту под policy
    // и quotaKey воркспейса сессии, как `memory_stats`; срез должен читать тот
    // же ключ, иначе в файле вечные 200/0. Берём первый tracked воркспейс —
    // он же передаётся в sharedStoreProvider.
    const sharedWorkspace = locals[0].workspace
    const sharedStore = sharedFor(sharedWorkspace)
    const result = exportMultiMetrics(locals, {
      file,
      now: now(),
      rotateOlderThanMs,
      dbPath,
      sharedStore,
      draftAgeDays,
      sharedQuotaLimit: locals[0].quotaLimit,
      sharedQuotaKey: sharedWorkspace,
    })
    if (result.ok !== true) log('warn', `экспорт метрик не выполнен: ${result.error}`)
    return result
  }

  return {
    file,
    intervalMs,
    /** Запомнить workspace сессии (вызывается из `storeFor`). */
    track,
    /** Текущий список воркспейсов — для диагностики/тестов. */
    workspaces: () => [...tracked.keys()],
    /** Экспорт по требованию (хук, `memory.exportMetrics`); workspace обязателен. */
    exportNow(workspace) {
      if (!validWorkspace(workspace)) return { ok: false, file, error: 'workspace не указан' }
      track(workspace)
      return runAll()
    },
    /**
     * Отложенная запись после изменения store: ошибки глотаются.
     * `null` — обновить агрегат по всем запомненным воркспейсам (shared).
     */
    schedule(workspace = null) {
      if (validWorkspace(workspace)) track(workspace)
      if (pending !== null) clearTimeout(pending)
      pending = setTimeout(() => {
        pending = null
        runAll()
      }, Math.max(MIN_INTERVAL_MS, Number(debounceMs) || DEFAULT_DEBOUNCE_MS))
      pending.unref?.()
    },
    /** Фоновый таймер: обновляет один агрегат по воркспейсам реальных сессий. */
    start() {
      if (timer !== null) return
      timer = setInterval(() => runAll(), intervalMs)
      timer.unref?.()
    },
    stop() {
      if (timer !== null) clearInterval(timer)
      timer = null
      if (pending !== null) clearTimeout(pending)
      pending = null
      tracked.clear()
    },
  }
}
