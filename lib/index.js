/**
 * Host-половина плагина `dsh-memory`.
 *
 * Пакет ставится в профиль как обычный bundle: `package.json` объявляет
 * `dsh.bundle.patch`, а `cordis.patch.yml` вставляет Loader-ряд с именем
 * пакета. Cordis импортирует ESM-точку входа и вызывает `apply(ctx, config)` —
 * это единственный контракт, который плагин обязан держать.
 *
 * Конфиг (задача 008) приходит из ряда Loader-конфига и сливается с дефолтами
 * и `DSH_MEMORY_*` в `./config.js`; невалидное значение не роняет загрузку, а
 * попадает предупреждением в лог. Плагин ждёт сервис `agents`: на
 * `agent/pre-step` регистрируется инъекция top-k (010, `./hook.js`), которая
 * добавляет блок памяти в ход. Остальные части (`memory.search`/`write`/…) —
 * модули; единственная оставленная здесь точка входа для них — сервис
 * `ctx.memory`.
 *
 * Ошибка плагина не должна ломать загрузку профиля (риск из PLAN.md: «плагин
 * ломает ход при ошибке»): регистрация обёрнута в try/catch и только пишет
 * предупреждение в лог, если сервис занять не удалось.
 *
 * @module dsh-memory
 */

import { analyticsCommand } from './analytics.js'
import { resolveConfig, resolveNamespace, workspaceConfigFor } from './config.js'
import { registerMemoryInjection } from './hook.js'
import { createLiveDispatcher } from './live-dispatcher.js'
import { dedupeStore } from './dedupe.js'
import { memoryStats } from './metrics.js'
import { createMetricsExporter } from './metrics-export.js'
import { loadPolicy } from './policy.js'
import { SHARED_KINDS, mergeSharedResults } from './shared.js'
import { searchMemory, searchMemoryAsync } from './search.js'
import { entryHash, openStore } from './store.js'
import { registerMemoryTools } from './tools.js'
import { verifyMemory } from './verify.js'
import { writeMemory } from './write.js'

/** Имя плагина: cordis использует его в диагностике, оно же видно в логе. */
export const name = 'dsh-memory'

/** Сервисы профиля, без которых плагин не стартует: хук хода живёт на `agents`. */
export const inject = ['agents']

/** Имя сервиса в контексте cordis, через который части плагина видят состояние. */
export const serviceName = 'memory'

/** Состояние регистрации memory.* на контекст (снимается при выгрузке). */
const toolsStates = new WeakMap()

/**
 * Параметры плагина после слияния дефолтов, ряда и окружения — см.
 * {@link import('./config.js').MemoryConfig} и `DEFAULT_CONFIG` в `./config.js`.
 *
 * @typedef {import('./config.js').MemoryConfig} Config
 */

/**
 * Зарегистрировать плагин в контексте cordis.
 *
 * Сервис `memory` — точка, за которую дальше цепляются инструменты
 * `memory.*` (задачи 004–007), инъекция top-k (010) и метрики (011). Сейчас
 * сервис хранит конфиг и правило namespace: у каждой сессии свой воркспейс,
 * поэтому `namespace: auto` разрешается через `namespaceFor(cwd)`.
 *
 * @param {object | undefined} ctx — контекст cordis; мок без сервисов тоже допустим.
 * @param {Config | Partial<Config> | null | undefined} [config] — конфиг ряда; невалидный заменяется дефолтами.
 * @param {{ openStore?: Function }} [dependencies] — инъекция открытия store (тесты/счётчик соединений).
 */
export function apply(ctx, config = {}, { openStore: openStoreImpl = openStore } = {}) {
  const { config: options, warnings } = resolveConfig(config)
  for (const warning of warnings) log(ctx, 'warn', warning)

  /** @type {Array<{ name: string, weight?: number, search: Function }>} */
  const searchChannels = []
  /** @type {Map<string, import('./store.js').MemoryStore>} */
  const stores = new Map()
  /** @type {Map<string, import('./store.js').MemoryStore>} */
  const sharedStores = new Map()
  /** @type {Map<string, string>} namespace → последний известный workspace сессии */
  const workspaceByNamespace = new Map()
  /** @type {ReturnType<typeof createMetricsExporter> | null} */
  let metricsExporter = null
  const liveDispatcher = createLiveDispatcher({
    config: options,
    logger: (level, message) => log(ctx, level, message),
  })

  /** Открыть/взять хранилище по имени namespace (кэш на контекст). */
  const storeForNamespace = (namespace) => {
    let store = stores.get(namespace)
    if (store === undefined) {
      store = openStoreImpl({
        dbPath: options.db_path,
        namespace,
        onChange: (change) => {
          try {
            ctx?.emit?.('memory/entries-changed', change)
          } catch {
            // подписчик не должен ломать запись
          }
          try {
            metricsExporter?.schedule(workspaceByNamespace.get(namespace) ?? null)
          } catch {
            // экспорт метрик не должен ломать запись
          }
        },
      })
      stores.set(namespace, store)
    }
    return store
  }

  /** Открыть/взять хранилище для воркспейса (для опционального пакета эмбеддингов). */
  const storeFor = (workspace) => {
    const namespace = resolveNamespace(options.namespace, workspace)
    const store = storeForNamespace(namespace)
    if (typeof workspace === 'string' && workspace.trim() !== '') {
      workspaceByNamespace.set(namespace, workspace)
      metricsExporter?.track(workspace)
    }
    return store
  }

  /**
   * Общий store (shared.db) или null, если слой выключен/недоступен.
   * Ошибка shared не ломает ход: предупреждение и local-only.
   */
  const sharedStoreFor = (workspace) => {
    if (typeof workspace === 'string' && workspace.trim() !== '') metricsExporter?.track(workspace)
    if (options.shared?.enabled !== true) return null
    const namespace = options.shared.namespace || 'shared'
    let store = sharedStores.get(namespace)
    if (store !== undefined) return store
    try {
      store = openStoreImpl({
        dbPath: options.shared.db_path || options.db_path,
        namespace,
        shared: true,
        onChange: (change) => {
          try { ctx?.emit?.('memory/entries-changed', change) } catch { /* подписчик не должен ломать запись */ }
          // Shared не принадлежит одному воркспейсу: обновляем все известные,
          // сохраняя в их снимках scope "shared" (а не выдавая shared за local).
          try { metricsExporter?.schedule(null) } catch { /* экспорт метрик не должен ломать запись */ }
        },
      })
      sharedStores.set(namespace, store)
      return store
    } catch (error) {
      log(ctx, 'warn', `shared-память недоступна, работаю local-only: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  /** Policy воркспейса; ошибка чтения уже превращается в warn внутри loadPolicy. */
  const policyForWorkspace = (workspace) => {
    const loaded = loadPolicy(workspace, { warn: (message) => log(ctx, 'warn', message) })
    return loaded.configured ? loaded.policy : null
  }

  /**
   * Параметры ранжирования (056) для воркспейса: `search.recency_days` и
   * `search.class_priority` с учётом `workspaces.<namespace>`. Namespace
   * разрешается как у store, поэтому override одного воркспейса не виден
   * другому; явные опции вызова перекрывают конфиг.
   */
  const rankingOptionsFor = (workspace) => {
    const resolved = workspaceConfigFor(options, resolveNamespace(options.namespace, workspace))
    return { recencyDays: resolved.recencyDays, classPriority: resolved.classPriority }
  }

  // Регулярный экспорт метрик в файл (071): таймер + дебаунс после изменения
  // store. Local и shared пишутся в один снимок раздельно (`scope`), ошибка
  // настройки/записи не должна ломать загрузку и ход. Workspace берётся только
  // у сессии (storeFor/exportMetrics), process.cwd здесь не подставляется.
  try {
    metricsExporter = createMetricsExporter({
      config: options,
      storeProvider: (workspace) => storeFor(workspace),
      sharedStoreProvider: (workspace) => sharedStoreFor(workspace),
      policyProvider: (workspace) => policyForWorkspace(workspace),
      log: (level, message) => log(ctx, level, message),
    })
    if (metricsExporter !== null) {
      metricsExporter.start()
      log(ctx, 'debug', `экспорт метрик включён: ${metricsExporter.file} каждые ${metricsExporter.intervalMs} мс`)
    }
  } catch (error) {
    metricsExporter = null
    log(ctx, 'warn', `экспорт метрик не подключён: ${error instanceof Error ? error.message : String(error)}`)
  }

  /** Поиск в local + shared с дедупом по hash и scope. */
  const searchBoth = async (input, { workspace = process.cwd(), ...searchOptions } = {}) => {
    const ranking = rankingOptionsFor(workspace)
    const local = await searchMemoryAsync(storeFor(workspace), input, { ...ranking, ...searchOptions })
    const sharedStore = searchOptions.includeShared === false ? null : sharedStoreFor(workspace)
    if (sharedStore === null) {
      return local.map((row) => ({ ...row, scope: 'local' }))
    }
    const configuredKinds = Array.isArray(options.shared.kinds) ? options.shared.kinds : SHARED_KINDS
    const wanted = Array.isArray(input?.kinds) ? input.kinds.filter((kind) => configuredKinds.includes(kind)) : configuredKinds
    if (wanted.length === 0) return local.map((row) => ({ ...row, scope: 'local' }))
    let shared = []
    try {
      shared = await searchMemoryAsync(sharedStore, {
        ...input,
        kinds: wanted,
        status: options.shared.require_verified === false ? (input?.status ?? 'all') : 'verified',
      }, { ...ranking, ...searchOptions })
    } catch (error) {
      log(ctx, 'warn', `shared-поиск не выполнен: ${error instanceof Error ? error.message : String(error)}`)
    }
    const limit = Number.isSafeInteger(input?.k) && input.k > 0 ? input.k : 10
    return mergeSharedResults(local, shared.map((row) => ({ ...row, scope: 'shared' })), { limit })
  }

  /** Namespace роли: собственный или общий проектный (029). */
  const roleNamespace = (role, workspace = process.cwd()) => {
    if (role === null || typeof role !== 'object' || typeof role.name !== 'string' || role.name.trim() === '') {
      throw new TypeError('dsh-memory: роль должна иметь непустое name')
    }
    if (options.dispatcher.shared_namespace === true) return resolveNamespace(options.namespace, workspace)
    if (typeof role.namespace !== 'string' || role.namespace.trim() === '') {
      throw new TypeError(`dsh-memory: у роли "${role.name}" должен быть namespace`)
    }
    return role.namespace.trim()
  }

  /** Хранилище роли (свой namespace или общий по конфигу). */
  const storeForRole = (role, workspace) => {
    const namespace = roleNamespace(role, workspace)
    const store = storeForNamespace(namespace)
    if (typeof workspace === 'string' && workspace.trim() !== '') {
      workspaceByNamespace.set(namespace, workspace)
      metricsExporter?.track(workspace)
    }
    return store
  }

  const memory = Object.freeze({
    name,
    config: options,
    /**
     * Разрешить namespace конфига в имя каталога воркспейса (`auto`).
     *
     * @param {string} [workspace] — рабочий каталог сессии/воркспейса.
     * @returns {string} namespace для хранилища.
     */
    namespaceFor: (workspace) => resolveNamespace(options.namespace, workspace),
    /**
     * Хранилище для воркспейса: опциональный пакет эмбеддингов не открывает
     * файл БД сам и не дублирует миграции.
     *
     * @param {string} [workspace] — рабочий каталог.
     * @returns {import('./store.js').MemoryStore} хранилище.
     */
    storeFor,
    sharedStoreFor,
    policyFor: (workspace = process.cwd()) => policyForWorkspace(workspace),
    get sharedEnabled() { return options.shared?.enabled === true },
    sharedStats: (workspace = process.cwd()) => {
      const sharedStore = sharedStoreFor(workspace)
      return sharedStore === null ? null : memoryStats(sharedStore, { draftAgeDays: options.retention?.draft_age_days ?? 7 })
    },
    /**
     * Экспорт метрик в файл `metrics_export.path` (071). Выключенный экспорт
     * возвращает `{ ok: false, error: 'disabled' }`, а не бросает. Workspace
     * обязателен: он добавляется в tracked, а файл содержит агрегат по всем
     * известным воркспейсам (local) + shared; фон не угадывает воркспейс по cwd.
     *
     * @param {string} workspace — воркспейс сессии (namespace `auto`).
     * @returns {{ ok: boolean, file?: string, bytes?: number, error?: string }} результат.
     */
    exportMetrics: (workspace) => metricsExporter === null
      ? { ok: false, error: 'disabled' }
      : metricsExporter.exportNow(workspace),
    /**
     * Near-duplicate dedupe с порогом из `config.dedupe.threshold`.
     *
     * @param {object} [input] — `{ dryRun, threshold?, kind?, limit? }`.
     * @param {{ workspace?: string }} [options] — воркспейс.
     * @returns {object} отчёт dedupe.
     */
    dedupe: (input = {}, { workspace = process.cwd() } = {}) => dedupeStore(storeFor(workspace), {
      ...input,
      threshold: input.threshold ?? config.dedupe?.threshold ?? 0.9,
    }),
    /**
     * Namespace роли: собственный `role.namespace` или общий проектный
     * (`dispatcher.shared_namespace: true`, 029).
     *
     * @param {object} role — роль с `name`/`namespace`.
     * @param {string} [workspace] — воркспейс для общего namespace.
     * @returns {string} namespace.
     */
    roleNamespace,
    /**
     * Хранилище роли; каждая роль по умолчанию пишет/читает только свой
     * namespace (029).
     *
     * @param {object} role — роль.
     * @param {string} [workspace] — воркспейс.
     * @returns {import('./store.js').MemoryStore} хранилище.
     */
    storeForRole,
    /**
     * Write-back роли: всегда `draft`, `author: role:<name>`, confidence ≤ 0.6
     * (writeMemory применяет потолок к авторам `role:`); verified — только
     * через `verifyRole`/`memory.verify`.
     *
     * @param {object} role — роль.
     * @param {object} input — запись.
     * @param {{ workspace?: string, now?: () => number }} [writeOptions] — параметры.
     * @returns {{ id: number, deduped: boolean, status: string, namespace: string }} результат.
     */
    writeRole(role, input, { workspace = process.cwd(), now } = {}) {
      const store = storeForRole(role, workspace)
      // Дедупликация не должна превращать write-back в подтверждение чужой
      // verified/human-записи. Роль может дописывать только свой draft ≤ 0.6;
      // всё остальное — явный конфликт, а не тихий возврат status.
      if (input !== null && typeof input === 'object') {
        const existing = findExistingRoleWrite(store, input)
        if (existing !== null) {
          const author = typeof existing.author === 'string' ? existing.author : ''
          const ownedByRole = author === `role:${role.name}`
          if (existing.status !== 'draft' || !ownedByRole || Number(existing.confidence) > 0.6) {
            throw new Error(`dsh-memory: write-back роли "${role.name}" конфликтует с существующей записью ${existing.id} (status=${existing.status}, author=${author || 'none'}, confidence=${existing.confidence}); нужна отдельная запись/ручное решение`)
          }
        }
      }
      const result = writeMemory(store, { ...input, status: 'draft', author: `role:${role.name}` }, now === undefined ? {} : { now })
      return { ...result, status: 'draft', namespace: store.namespace }
    },
    /**
     * Поиск роли строго в её namespace (не видит общую память и чужие роли).
     *
     * @param {object} role — роль.
     * @param {object} input — запрос.
     * @param {{ workspace?: string }} [searchOptions] — параметры.
     * @returns {Array<Record<string, unknown>>} результаты.
     */
    searchRole(role, input, { workspace = process.cwd(), ...searchOptions } = {}) {
      // Роль пишет draft, а дефолтный поиск отдаёт только verified: для
      // собственного namespace роли показываем и черновики (можно переопределить).
      const store = storeForRole(role, workspace)
      // Ранжирование (056) — как и в остальных путях поиска: глобальные
      // `search.recency_days`/`class_priority` и override
      // `workspaces.<namespace роли>`. Явные опции вызова важнее конфига.
      const ranking = workspaceConfigFor(options, store.namespace)
      return searchMemory(store, { status: 'all', ...input }, { recencyDays: ranking.recencyDays, classPriority: ranking.classPriority, ...searchOptions })
    },
    /**
     * Verify в namespace роли с теми же правилами 006: `verified_by` —
     * ревью/тест/человек, провенанс обязателен.
     *
     * @param {object} role — роль.
     * @param {object} input — `{ id, verified_by }`.
     * @param {{ workspace?: string, requireSource?: boolean, now?: () => number }} [verifyOptions] — параметры.
     * @returns {{ id: number, status: string }} результат.
     */
    verifyRole(role, input, { workspace = process.cwd(), ...verifyOptions } = {}) {
      return verifyMemory(storeForRole(role, workspace), input, verifyOptions)
    },
    /**
     * Поиск по памяти для инструмента `memory.search` (016). Асинхронный:
     * каналы эмбеддингов (API/Ollama) должны успеть посчитать embedding запроса.
     * Синхронные каналы тоже работают. Без каналов результат совпадает с FTS5.
     *
     * @param {object} input — запрос `{ query, k?, kinds?, status? }`.
     * @param {{ workspace?: string, snippetChars?: number, engine?: 'lexical'|'unicode61', synonyms?: boolean, now?: () => number }} [options] — параметры.
     * @returns {Promise<Array<Record<string, unknown>>>} результаты.
     */
    search: async (input, { workspace = process.cwd(), ...searchOptions } = {}) => searchBoth(input, {
      ...searchOptions,
      workspace,
      cardsDays: config.retention?.cards_days ?? 21,
      channels: [...searchChannels],
    }),
    /**
     * Синхронный вариант `memory.search` для CLI/бенчмарка и кода, который не
     * может ждать сетевой канал. Async-каналы здесь пропускаются.
     *
     * @param {object} input — запрос.
     * @param {{ workspace?: string }} [options] — воркспейс.
     * @returns {Array<Record<string, unknown>>} результаты FTS + sync-каналов.
     */
    searchSync: (input, { workspace = process.cwd(), ...searchOptions } = {}) => {
      const ranking = rankingOptionsFor(workspace)
      const local = searchMemory(storeFor(workspace), input, { ...ranking, ...searchOptions, cardsDays: config.retention?.cards_days ?? 21, channels: [...searchChannels] })
      const sharedStore = searchOptions.includeShared === false ? null : sharedStoreFor(workspace)
      if (sharedStore === null) return local.map((row) => ({ ...row, scope: 'local' }))
      const configuredKinds = Array.isArray(options.shared.kinds) ? options.shared.kinds : SHARED_KINDS
      const wanted = Array.isArray(input?.kinds) ? input.kinds.filter((kind) => configuredKinds.includes(kind)) : configuredKinds
      if (wanted.length === 0) return local.map((row) => ({ ...row, scope: 'local' }))
      let shared = []
      try {
        shared = searchMemory(sharedStore, { ...input, kinds: wanted, status: options.shared.require_verified === false ? (input?.status ?? 'all') : 'verified' }, { ...ranking, ...searchOptions, cardsDays: config.retention?.cards_days ?? 21, channels: [...searchChannels] })
      } catch (error) {
        log(ctx, 'warn', `shared-поиск не выполнен: ${error instanceof Error ? error.message : String(error)}`)
      }
      return mergeSharedResults(local, shared.map((row) => ({ ...row, scope: 'shared' })), { limit: input?.k ?? 10 })
    },
    /**
     * Зарегистрировать синхронный канал поиска (016). Основной пакет не знает
     * провайдеров: канал приходит из опционального бандла. Без каналов
     * `memory.search` работает как чистый FTS5.
     *
     * @param {{ name: string, weight?: number, search: Function }} channel — канал.
     * @returns {() => void} снятие канала.
     */
    registerSearchChannel(channel) {
      if (channel === null || typeof channel !== 'object' || typeof channel.name !== 'string' || typeof channel.search !== 'function') {
        throw new TypeError('dsh-memory: канал поиска должен иметь name и search')
      }
      const frozen = Object.freeze({ ...channel })
      searchChannels.push(frozen)
      return () => {
        const index = searchChannels.indexOf(frozen)
        if (index >= 0) searchChannels.splice(index, 1)
      }
    },
    /** Снимок зарегистрированных каналов (для диагностики/тестов). */
    get searchChannels() {
      return [...searchChannels]
    },
    /**
     * Зарегистрировать провайдера роли диспетчера (025). Адаптер DSH-моделей
     * приходит снаружи; без провайдера диспетчер уходит в fallback L3.
     *
     * @param {string} role — имя роли.
     * @param {Function} provider — `({role, subtopic, signal}) => {answer, confidence}`.
     * @returns {() => void} снятие провайдера.
     */
    registerRoleProvider(role, provider) {
      return liveDispatcher.registerProvider(role, provider)
    },
    /**
     * Зарегистрировать planner подтем диспетчера (025/026).
     *
     * @param {Function} planner — `({task, registry}) => subtopics`.
     * @returns {() => void} снятие planner.
     */
    registerDispatcherPlanner(planner) {
      return liveDispatcher.registerPlanner(planner)
    },
    /** Включён ли диспетчер (флаг + валидный реестр ролей). */
    get dispatcherEnabled() {
      return liveDispatcher.enabled
    },
    /** Реестр ролей диспетчера (или null). */
    get dispatcherRoles() {
      return liveDispatcher.registry
    },
  })

  try {
    ctx?.provide?.(serviceName, memory)
    log(ctx, 'debug', `плагин загружен (namespace: ${options.namespace})`)
  } catch (error) {
    log(ctx, 'warn', `не удалось зарегистрировать сервис "${serviceName}": ${error?.message ?? error}`)
  }

  // Инструменты `memory.*` для модели (031/035). Сервис `tools` может
  // появиться позже apply (профиль desktop), поэтому ждём его через
  // ctx.inject; в тестах/моках без inject регистрируем сразу, если tools есть.
  // Состояние живёт до cleanup контекста: повторный apply активного контекста
  // не дублирует, а apply после выгрузки снова регистрирует.
  const stateKey = ctx !== null && typeof ctx === 'object' ? ctx : null
  const previousState = stateKey === null ? null : toolsStates.get(stateKey)
  const state = previousState !== null && previousState !== undefined && previousState.disposed !== true
    ? previousState
    : { disposed: false, scheduled: false, registered: false, commandsRegistered: false, commandsScheduled: false, disposers: [], offInject: null, offCommandInject: null }
  if (stateKey !== null) toolsStates.set(stateKey, state)

  const registerToolsWith = (toolsService) => {
    if (state.disposed || state.registered || toolsService === null || toolsService === undefined) return
    if (typeof toolsService.register !== 'function') return
    try {
      const registered = registerMemoryTools({
        tools: toolsService,
        memory,
        log: (level, message) => log(ctx, level, message),
      })
      if (registered.length > 0) {
        state.registered = true
        state.disposers.push(...registered)
      } else {
        log(ctx, 'debug', 'инструменты memory.* не зарегистрированы')
      }
    } catch (error) {
      log(ctx, 'warn', `инструменты memory.* не подключены: ${error?.message ?? error}`)
    }
  }

  if (state.registered) log(ctx, 'debug', 'memory.* уже зарегистрированы в этом контексте')
  let directTools = null
  try {
    directTools = ctx?.tools ?? (typeof ctx?.get === 'function' ? ctx.get('tools', false) : null)
  } catch {
    directTools = null
  }
  registerToolsWith(directTools)

  if (!state.registered && !state.scheduled && typeof ctx?.inject === 'function') {
    try {
      state.scheduled = true
      state.offInject = ctx.inject(['tools'], (toolsCtx) => {
        if (state.disposed) return
        let service = null
        try {
          service = toolsCtx?.tools ?? (typeof toolsCtx?.get === 'function' ? toolsCtx.get('tools', false) : null)
        } catch {
          service = null
        }
        registerToolsWith(service)
      })
    } catch (error) {
      state.scheduled = false
      log(ctx, 'debug', `ожидание сервиса tools не подключено: ${error?.message ?? error}`)
    }
  } else if (!state.registered && !state.scheduled) {
    log(ctx, 'debug', 'сервис tools недоступен: memory.* не регистрируются')
  }

  // Слэш-команда /analytics (046): регистрируется только если сервис команд
  // доступен; без него плагин загружается как раньше.
  const registerAnalyticsWith = (commandsService) => {
    if (state.disposed || state.commandsRegistered || commandsService === null || commandsService === undefined) return
    if (typeof commandsService.register !== 'function') return
    try {
      const dispose = commandsService.register({
        name: 'analytics',
        description: 'Расход токенов и использование памяти по текущей сессии за период',
        handler: (input, rawInput) => {
          // DSH-команда может звать handler(invocation) или handler(rawInput, invocation);
          // поддерживаем обе формы, чтобы /analytics не зависел от версии API.
          const payload = typeof input === 'string'
            ? { rawInput: input, invocation: rawInput }
            : { ...input, rawInput: input?.rawInput ?? (typeof rawInput === 'string' ? rawInput : '') }
          return analyticsCommand(payload, {
            storeFor,
            log: (level, message) => log(ctx, level, message),
          }).then((text) => ({ kind: 'success', text }))
        },
      })
      state.commandsRegistered = true
      if (typeof dispose === 'function') state.disposers.push(dispose)
    } catch (error) {
      log(ctx, 'warn', `команда /analytics не подключена: ${error?.message ?? error}`)
    }
  }
  let directCommands = null
  try {
    directCommands = ctx?.commands ?? (typeof ctx?.get === 'function' ? ctx.get('commands', false) : null)
  } catch {
    directCommands = null
  }
  registerAnalyticsWith(directCommands)
  if (!state.commandsRegistered && !state.commandsScheduled && typeof ctx?.inject === 'function') {
    try {
      state.commandsScheduled = true
      state.offCommandInject = ctx.inject(['commands'], (commandsCtx) => {
        if (state.disposed) return
        let service = null
        try {
          service = commandsCtx?.commands ?? (typeof commandsCtx?.get === 'function' ? commandsCtx.get('commands', false) : null)
        } catch {
          service = null
        }
        registerAnalyticsWith(service)
      })
    } catch (error) {
      state.commandsScheduled = false
      log(ctx, 'debug', `ожидание сервиса commands не подключено: ${error?.message ?? error}`)
    }
  }

  // Инъекция top-k на каждом ходе: `agent/pre-step` → блок памяти в сообщениях.
  // Ошибка регистрации/открытия БД не должна ронять загрузку профиля.
  try {
    const hook = registerMemoryInjection(ctx, {
      config: options,
      env: process.env,
      channels: searchChannels,
      dispatcher: liveDispatcher,
      storeFor,
      sharedStoreFor,
      log: (level, message) => log(ctx, level, message),
    })
    if (hook === null) log(ctx, 'debug', 'хук инъекции не зарегистрирован: контекст без agent/pre-step')
  } catch (error) {
    log(ctx, 'warn', `инъекция памяти не подключена: ${error?.message ?? error}`)
  }

  if (typeof ctx?.effect === 'function') {
    try {
      ctx.effect(() => () => {
        for (const store of stores.values()) {
          try {
            store.close()
          } catch {
            // Выгрузка плагина не должна падать.
          }
        }
        metricsExporter?.stop()
        stores.clear()
        searchChannels.length = 0
        state.disposed = true
        for (const dispose of state.disposers) {
          try {
            dispose()
          } catch {
            // выгрузка не должна падать
          }
        }
        state.disposers.length = 0
        state.commandsRegistered = false
        state.commandsScheduled = false
        if (typeof state.offInject === 'function') {
          try {
            state.offInject()
          } catch {
            // выгрузка не должна падать
          }
        }
        if (typeof state.offCommandInject === 'function') {
          try {
            state.offCommandInject()
          } catch {
            // выгрузка не должна падать
          }
        }
        if (stateKey !== null && toolsStates.get(stateKey) === state) toolsStates.delete(stateKey)
      })
    } catch {
      // Контекст без fiber-эффектов (моки в тестах) — очистка не обязательна.
    }
  }
}


/** Найти существующую запись по hash для проверки конфликта writeRole. */
function findExistingRoleWrite(store, input) {
  if (typeof input.kind !== 'string' || typeof input.title !== 'string' || typeof input.text !== 'string') return null
  try {
    return store.findEntryByHash(entryHash(input.kind, input.title, input.text))
  } catch {
    return null
  }
}

/**
 * Записать сообщение в лог cordis, если он есть. Лог — не причина падать:
 * при любой ошибке плагин молчит.
 *
 * @param {object | undefined} ctx — контекст cordis (у мок-контекста логера может не быть).
 * @param {'debug' | 'info' | 'warn'} level — уровень сообщения.
 * @param {string} message — текст без префикса.
 */
function log(ctx, level, message) {
  try {
    const logger = ctx?.logger
    const write = logger?.[level] ?? logger?.info
    if (typeof write === 'function') write.call(logger, `[${name}] ${message}`)
  } catch {
    // Диагностика не может уронить загрузку профиля.
  }
}
