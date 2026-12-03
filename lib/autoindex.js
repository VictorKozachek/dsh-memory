/**
 * Автоиндексация при первом ходе (задача 036, spec 004).
 *
 * Плагин не должен индексировать воркспейс синхронно на старте: это замедлило
 * бы первый ход. Если индекс пуст, планировщик запускает `indexWorkspace` в
 * worker-потоке (event loop хода свободен) и сразу возвращает управление.
 * После успешного прогона действует refresh TTL (`index.refresh_ttl_ms`), но
 * перед ним выполняется дешёвая path/mtime-проба (не чаще index.probe_ttl_ms):
 * новый или изменённый файл попадает в индекс на ближайшем ходе, не дожидаясь
 * TTL; сама проба не читает содержимое и не стеммит. Известные skip-пути
 * (secrets/ошибки/за max_files) кэшируются и не вызывают refresh каждый ход. Ошибка логируется, ход не падает.
 *
 * @module dsh-memory/autoindex
 */

import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Worker } from 'node:worker_threads'

import { indexWorkspace, walkMarkdown } from './indexer.js'
import { loadPolicy } from './policy.js'

/** Переменная окружения для отключения автоиндексации. */
export const AUTOINDEX_ENV = 'DSH_MEMORY_AUTOINDEX'

const OFF_VALUES = new Set(['off', 'false', '0', 'no', 'disabled'])

/**
 * Включена ли автоиндексация.
 *
 * @param {Record<string, string | undefined>} [env] — окружение.
 * @param {object} [config] — конфиг плагина.
 * @returns {boolean} true, если нужно индексировать.
 */
export function autoindexEnabled(env = process.env, config = {}) {
  const raw = env?.[AUTOINDEX_ENV]
  if (raw !== undefined && OFF_VALUES.has(String(raw).trim().toLowerCase())) return false
  return config?.index?.autoindex !== false
}

/**
 * Запустить `indexWorkspace` в worker-потоке, чтобы не держать event loop хода.
 *
 * @param {{ store: object, workspace: string, include?: string[], exclude?: string[], maxChunkTokens?: number }} input — параметры.
 * @returns {Promise<object>} summary индексатора.
 */
export function indexInWorker({
  store,
  workspace,
  include,
  exclude,
  maxChunkTokens,
  maxFiles,
  maxBytes,
  retention,
  shared = false,
  policy = null,
  timeoutMs = 120_000,
  workerFactory,
} = {}) {
  if (!store || typeof store.file !== 'string') {
    return Promise.reject(new Error('автоиндексация: у store нет file для worker'))
  }
  return new Promise((resolve, reject) => {
    const factory = workerFactory ?? ((url, options) => new Worker(url, options))
    const worker = factory(new URL('./index-worker.js', import.meta.url), {
      workerData: {
        dbPath: dirname(store.file),
        namespace: store.namespace,
        workspace,
        include,
        exclude,
        maxChunkTokens,
        maxFiles,
        maxBytes,
        retention,
        shared,
        policy,
      },
    })
    let settled = false
    let timer
    const finish = (error, summary) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        worker.terminate()?.catch(() => {})
      } catch {
        // terminate не должен ломать фон
      }
      if (error !== null) reject(error)
      else resolve(summary)
    }
    worker.on('message', (message) => {
      if (message?.ok === true) finish(null, message.summary)
      else finish(new Error(message?.error ?? 'worker не вернул summary'))
    })
    worker.on('error', (error) => finish(error))
    worker.on('messageerror', (error) => finish(error))
    worker.on('exit', (code) => finish(new Error(`worker индексации завершился без summary (код ${code})`)))
    timer = setTimeout(() => finish(new Error(`worker индексации не ответил за ${timeoutMs} мс`)), timeoutMs)
    timer.unref?.()
    worker.unref?.()
  })
}

/**
 * Дешёвая проба свежести: есть ли новый файл или mtime файла новее
 * сохранённого sources.mtime. Содержимое не читается и не стеммится.
 *
 * @param {object} store — хранилище.
 * @param {string} workspace — корень воркспейса.
 * @param {object} config — конфиг (include/exclude).
 * @returns {boolean} true, если нужен refresh.
 */
function workspaceHasChangedFiles(store, workspace, config = {}, { skipPaths = new Set(), limitedPaths = new Set() } = {}) {
  if (typeof store.listSources !== 'function') return false
  const sources = new Map((typeof store.listSources === 'function' ? store.listSources({ workspace }) : []).map((source) => [source.path, source]))
  const files = walkMarkdown(workspace, {
    include: config.index?.include,
    exclude: config.index?.exclude,
  })
  const present = new Set(files)
  for (const path of files) {
    if (skipPaths.has(path)) continue
    const source = sources.get(path)
    if (source === undefined) {
      if (limitedPaths.has(path)) continue
      return true
    }
    if (limitedPaths.has(path)) continue
    // source мог появиться из memory_write до индексации: чанков нет — файл
    // фактически новый для индексатора.
    if (typeof store.countIndexedChunks === 'function' && store.countIndexedChunks(path) === 0) return true
    const savedMtime = Number(source.mtime)
    if (!Number.isFinite(savedMtime)) return true
    let mtime
    try {
      mtime = Math.floor(statSync(join(workspace, path)).mtimeMs)
    } catch {
      return true
    }
    if (mtime > savedMtime) return true
  }
  // Удалённый/переименованный source: до TTL-фолбэка ловим на пробе.
  for (const path of sources.keys()) {
    if (skipPaths.has(path) || limitedPaths.has(path) || present.has(path)) continue
    // source от memory_write без чанков (в т.ч. вне include) не считаем удалённым.
    if (typeof store.countIndexedChunks === 'function' && store.countIndexedChunks(path) === 0) continue
    return true
  }
  return false
}

/**
 * Создать планировщик автоиндексации на контекст хука.
 *
 * @param {object} [options] — параметры.
 * @param {Function} [options.indexer] — функция индексации (для тестов; по умолчанию worker).
 * @param {(level: 'debug'|'info'|'warn', message: string) => void} [options.logger] — лог.
 * @param {(callback: () => void) => unknown} [options.schedule] — очередь (по умолчанию setTimeout 0).
 * @param {() => number} [options.now] — часы индексатора.
 * @returns {{ maybeSchedule: (input: { store: object, workspace: string, config?: object, env?: object }) => boolean }} планировщик.
 */
export function createAutoindexScheduler({
  indexer = indexInWorker,
  logger = () => {},
  schedule = (callback) => setTimeout(callback, 0),
  now,
  policy = null,
} = {}) {
  const states = new WeakMap()
  const logSafe = (level, message) => {
    try {
      logger(level, message)
    } catch {
      // логгер не должен ломать фон/ход
    }
  }

  const maybeSchedule = ({ store, workspace, config = {}, env = process.env, workerTimeoutMs = 120_000 } = {}) => {
    if (!autoindexEnabled(env, config)) return false
    if (!store || typeof store.countEntries !== 'function' || typeof workspace !== 'string' || workspace.trim() === '') return false
    let entries
    try {
      entries = store.countEntries()
    } catch (error) {
      logSafe('warn', `автоиндексация: не удалось проверить индекс: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
    const clock = typeof now === 'function' ? now : () => Date.now()
    const ttl = Number.isSafeInteger(config.index?.refresh_ttl_ms) && config.index.refresh_ttl_ms > 0
      ? config.index.refresh_ttl_ms
      : 10 * 60 * 1_000
    let workspaceStates = states.get(store)
    if (workspaceStates === undefined) {
      workspaceStates = new Map()
      states.set(store, workspaceStates)
    }
    if (config.shared?.enabled === true && store.namespace === (config.shared.namespace ?? 'shared')) {
      logSafe('debug', 'автоиндексация: shared namespace не индексирует документы')
      return false
    }
    const previous = workspaceStates.get(workspace)
    if (previous !== undefined && (previous.scheduled || previous.running)) return false
    let latest = previous?.lastRunAt ?? null
    if (latest === null && typeof store.latestSourceIndexedAt === 'function') {
      try {
        latest = store.latestSourceIndexedAt()
      } catch (error) {
        logSafe('warn', `автоиндексация: не удалось проверить свежесть: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const probeTtl = Number.isSafeInteger(config.index?.probe_ttl_ms) && config.index.probe_ttl_ms > 0
      ? config.index.probe_ttl_ms
      : 5_000
    // Состояние живёт и тогда, когда refresh не планируется: в нём negative
    // cache skip-путей и throttle mtime-пробы.
    let state = previous
    if (state === undefined) {
      state = {
        scheduled: false,
        running: false,
        completed: false,
        failed: false,
        lastRunAt: latest,
        lastProbeAt: null,
        skipPaths: new Set(),
        limitedPaths: new Set(),
      }
      workspaceStates.set(workspace, state)
    }
    const fresh = latest !== null && clock() - latest < ttl
    if (fresh && state.failed !== true) {
      // TTL не должен скрывать новый/изменённый файл, но и не должен делать
      // walk+stat на каждом ходе: пробуем не чаще probe_ttl_ms.
      const now = clock()
      if (state.lastProbeAt !== null && now - state.lastProbeAt < probeTtl) return false
      state.lastProbeAt = now
      let changed = false
      try {
        changed = workspaceHasChangedFiles(store, workspace, config, { skipPaths: state.skipPaths, limitedPaths: state.limitedPaths })
      } catch (error) {
        logSafe('warn', `автоиндексация: mtime-проба не удалась: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!changed) return false
      logSafe('debug', 'автоиндексация: TTL свежий, но найдены новые/изменённые файлы')
    }
    // После ошибки индекс мог остаться частичным (entries > 0), но повтор
    // всё равно нужен: state.failed переживает проверку непустого индекса.
    state = {
      scheduled: true,
      running: false,
      completed: previous?.completed === true,
      failed: previous?.failed === true,
      lastRunAt: previous?.lastRunAt ?? null,
      lastProbeAt: state.lastProbeAt,
      skipPaths: state.skipPaths,
      limitedPaths: state.limitedPaths,
    }
    workspaceStates.set(workspace, state)
    schedule(() => {
      state.scheduled = false
      state.running = true
      const succeed = (summary) => {
        try {
          const indexed = summary?.indexed ?? 0
          const unchanged = summary?.unchanged ?? 0
          const files = summary?.files ?? 0
          logSafe('info', `автоиндексация: проиндексировано ${indexed}, без изменений ${unchanged}, файлов ${files}`)
          if (summary?.limited !== null && summary?.limited !== undefined) {
            logSafe('warn', `автоиндексация ограничена: ${summary.limited.reason}; файлов ${summary.limited.files} из ${summary.limited.candidates}`)
          }
          state.failed = false
          state.completed = true
          state.running = false
          state.lastRunAt = clock()
          state.lastProbeAt = clock()
          const skipped = [
            ...(Array.isArray(summary?.secrets) ? summary.secrets : []),
            ...(Array.isArray(summary?.failed) ? summary.failed.map((item) => item?.path).filter((path) => typeof path === 'string') : []),
          ]
          state.skipPaths = new Set(skipped)
          state.limitedPaths = new Set(Array.isArray(summary?.limitedPaths) ? summary.limitedPaths : [])
        } catch (error) {
          // сбой форматирования/логгера не должен оставлять state.running
          state.failed = true
          state.completed = false
          state.running = false
          logSafe('warn', `автоиндексация: сбой обработки summary: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      const fail = (error) => {
        state.failed = true
        state.completed = false
        state.running = false
        logSafe('warn', `автоиндексация не выполнена: ${error instanceof Error ? error.message : String(error)}; повтор на следующем ходе`)
      }
      try {
        const loaded = loadPolicy(workspace, { warn: (message) => logSafe('warn', message) })
        const loadedPolicy = policy ?? (loaded.configured ? loaded.policy : null)
        logSafe('info', entries === 0
          ? `автоиндексация: индекс пуст, индексирую ${workspace}`
          : `автоиндексация: обновляю индекс (TTL ${ttl} мс), ${workspace}`)
        const result = indexer({
          workspace,
          store,
          include: config.index?.include,
          exclude: config.index?.exclude,
          maxChunkTokens: config.index?.max_chunk_tokens,
          maxFiles: config.index?.max_files,
          maxBytes: config.index?.max_bytes,
          sharedNamespace: config.shared?.namespace,
          shared: store.isShared === true,
          policy: loadedPolicy,
          retention: config.retention,
          log: (level, message) => logger(level, message),
          ...(now === undefined ? {} : { now }),
          ...(workerTimeoutMs === undefined ? {} : { timeoutMs: workerTimeoutMs }),
        })
        if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
          result.then(succeed).catch(fail)
        } else {
          succeed(result)
        }
      } catch (error) {
        fail(error)
      }
    })
    return true
  }

  return { maybeSchedule }
}
