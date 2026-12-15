/**
 * Конфигурация плагина `dsh-memory`: схема с дефолтами, переменные окружения и
 * правило `namespace: auto`.
 *
 * Источник дефолтов — блок `dsh-memory` из README (и §9 спецификации):
 * namespace, db_path, inject, search, index, embeddings, verify. Значения из
 * ряда Loader-конфига накладываются поверх дефолтов послойно (секция целиком,
 * поле целиком; массивы заменяются), затем — переменные окружения
 * `DSH_MEMORY_DB`, `DSH_MEMORY_INJECT`, `DSH_MEMORY_TOP_K`.
 *
 * Невалидный конфиг не роняет плагин (риск из PLAN.md: «плагин ломает ход при
 * ошибке»): кривое поле заменяется дефолтом, а причина попадает в массив
 * `warnings`. Вызывающий решает, что с ним делать; `apply` пишет их в лог.
 *
 * `namespace: auto` — не «имя сейчас», а правило: оно разрешается в имя
 * каталога воркспейса в момент, когда воркспейс известен. `resolveConfig`
 * разрешает его сразу, если передан `workspace`; иначе конфиг остаётся с
 * `auto`, а `resolveNamespace`/`memory.namespaceFor(cwd)` разрешают позже —
 * у каждой сессии DSH свой рабочий каталог.
 *
 * @module dsh-memory/config
 */

import { basename, resolve } from 'node:path'

import { CLOUD_BUDGET_DEFAULTS } from './cloud-budget.js'
import { RANKING_CLASS_PRIORITY, RANKING_RECENCY_DAYS, normalizeClassPriority } from './ranking.js'

/** Значение namespace, означающее «взять имя каталога воркспейса». */
export const AUTO_NAMESPACE = 'auto'

/** Жёсткий потолок `inject.top_k` (спека 056): больше 10 записей не выдаём. */
export const MAX_INJECT_TOP_K = 10

/** Жёсткий потолок `inject.token_budget` (спека 056): не больше 600 токенов. */
export const MAX_INJECT_TOKEN_BUDGET = 600

/**
 * Полный конфиг по умолчанию — повторяет блок `dsh-memory` из README.
 * Заморожен: дефолты не должны меняться никем, `resolveConfig` возвращает копию.
 *
 * @type {Readonly<MemoryConfig>}
 */
export const DEFAULT_CONFIG = deepFreeze({
  namespace: AUTO_NAMESPACE,
  db_path: '~/.dsh/memory',
  inject: {
    enabled: true,
    top_k: 3,
    token_budget: 600,
    budget_ms: 500,
  },
  search: {
    default_status: 'verified',
    snippet_chars: 300,
    synonyms: true,
    recency_days: RANKING_RECENCY_DAYS,
    class_priority: { ...RANKING_CLASS_PRIORITY },
  },
  workspaces: {},
  index: {
    include: ['**/*.md'],
    exclude: ['.git/**', 'node_modules/**', 'target/**', 'worktrees/**', 'dist/**', 'build/**', 'tmp/**', '.cache/**'],
    max_chunk_tokens: 800,
    max_files: 5000,
    max_bytes: 64 * 1024 * 1024,
    refresh_ttl_ms: 10 * 60 * 1_000,
    probe_ttl_ms: 5_000,
    autoindex: true,
  },
  embeddings: {
    enabled: false,
    model: '',
  },
  verify: {
    require_source_for_verified: true,
  },
  consolidation: {
    enabled: true,
    explicit_remember: true,
    source_backed: true,
    consensus: true,
    // 089: trust-режим — L3/L2 ответы автоматически verified без кнопок
    // (включая high-risk). Safe default: выключено; включается профилем
    // владельца (consolidation.trust_l3: true / trust_l2: true).
    trust_l3: false,
    trust_l2: false,
  },
  retention: {
    cards_days: 21,
    draft_age_days: 7,
    autowrite_per_turn: 3,
  },
  dedupe: {
    threshold: 0.9,
  },
  shared: {
    enabled: false,
    namespace: 'shared',
    db_path: '',
    kinds: ['fact', 'decision'],
    require_verified: true,
    inject: true,
    promote_on_verify: true,
  },
  cascade: {
    enabled: false,
    preset: 'triage',
    model: '',
    max_tokens: 800,
    timeout_ms: 15_000,
    semantic_threshold: 0.8,
    semantic_answers: false,
    semantic_guard: '',
    write_back: true,
  },
  router: {
    enabled: false,
    confidence_threshold: 0.6,
    timeout_ms: 5_000,
  },
  cloud_budget: {
    enabled: false,
    max_calls: CLOUD_BUDGET_DEFAULTS.max_calls,
    window_ms: CLOUD_BUDGET_DEFAULTS.window_ms,
    local_providers: [...CLOUD_BUDGET_DEFAULTS.local_providers],
    l3_cloud: true,
    price_in_per_1k: 0,
    price_out_per_1k: 0,
    exhausted_message: CLOUD_BUDGET_DEFAULTS.exhausted_message,
  },
  metrics_export: {
    enabled: false,
    path: '',
    interval_ms: 60 * 1_000,
    max_age_days: 7,
  },
  dispatcher: {
    enabled: false,
    strategy: 'priority',
    timeout_ms: 5_000,
    plan_timeout_ms: 5_000,
    max_subtasks: 8,
    default_role: '',
    shared_namespace: false,
    roles: [],
  },
})

/** Допустимые значения `search.default_status`. */
const SEARCH_STATUSES = ['verified', 'all']

/** Переменные окружения, перекрывающие конфиг. */
const ENV_KEYS = Object.freeze({
  db: 'DSH_MEMORY_DB',
  inject: 'DSH_MEMORY_INJECT',
  topK: 'DSH_MEMORY_TOP_K',
})

/**
 * Полный конфиг плагина после слияния дефолтов, ряда и окружения.
 *
 * @typedef {object} MemoryConfig
 * @property {string} namespace — namespace памяти; `auto` = имя каталога воркспейса.
 * @property {string} db_path — каталог с файлами БД (`~` раскрывается хранилищем).
 * @property {{ enabled: boolean, top_k: number, token_budget: number, budget_ms: number }} inject — инъекция top-k в ход.
 * @property {{ default_status: 'verified' | 'all', snippet_chars: number, synonyms: boolean, recency_days: number, class_priority: Record<string, number> }} search — параметры поиска и ранжирования.
 * @property {Record<string, { inject?: { top_k?: number, token_budget?: number }, search?: { recency_days?: number, class_priority?: Record<string, number> } }>} workspaces — per-namespace переопределения (056).
 * @property {{ include: string[], exclude: string[], max_chunk_tokens: number, max_files: number, max_bytes: number, refresh_ttl_ms: number, probe_ttl_ms: number, autoindex: boolean }} index — параметры индексатора.
 * @property {{ enabled: boolean, model: string }} embeddings — эмбеддинги (фаза 4).
 * @property {{ require_source_for_verified: boolean }} verify — правило верификации.
 * @property {{ cards_days: number, draft_age_days: number, autowrite_per_turn: number }} retention — TTL карточек, возраст draft и лимит автозаписей.
 * @property {{ threshold: number }} dedupe — порог near-duplicate.
 * @property {{ enabled: boolean, namespace: string, db_path: string, kinds: string[], require_verified: boolean, inject: boolean, promote_on_verify: boolean }} shared — общий слой facts/decisions.
 * @property {{ enabled: boolean, preset: string, model: string, max_tokens: number, timeout_ms: number, semantic_threshold: number, semantic_answers: boolean, semantic_guard: string, write_back: boolean }} cascade — мягкий каскад L1 → L2 (`triage`) → L3 и write-back; `semantic_threshold` — порог косинуса semantic-канала; `semantic_answers` — разрешить молчаливый semantic-L1-ответ (по умолчанию false: semantic-хит идёт кандидатом в L2; 082); `semantic_guard` — путь к обученной guard-модели (086, вне репозитория; пусто = без guard).
 * @property {{ enabled: boolean, confidence_threshold: number, timeout_ms: number }} router — жёсткий роутер L2→L3 (017), по умолчанию выключен.
 * @property {{ enabled: boolean, max_calls: number, window_ms: number, local_providers: string[], l3_cloud: boolean, price_in_per_1k: number, price_out_per_1k: number, exhausted_message: string }} cloud_budget — local-first бюджет облачных вызовов и цены для cost_per_query (084).
 * @property {{ enabled: boolean, explicit_remember: boolean, source_backed: boolean, consensus: boolean, trust_l3: boolean, trust_l2: boolean }} consolidation — авто-консолидация draft→verified (089): явное «запомни» (human), trusted-источник verified-вики, консенсус L2↔L3 в low-risk; `trust_l3`/`trust_l2` — trust-режим владельца: ответы L3/L2 автоматически verified (включая high-risk) без кнопок, по умолчанию false (safe default: unsourced/high-risk остаются draft).
 * @property {{ enabled: boolean, strategy: 'single'|'priority'|'concat'|'vote', timeout_ms: number, plan_timeout_ms: number, max_subtasks: number, default_role: string, shared_namespace: boolean, roles: object[] }} dispatcher — диспетчер ролей (025), по умолчанию выключен.
 * @property {{ enabled: boolean, path: string, interval_ms: number, max_age_days: number }} metrics_export — атомарный экспорт среза метрик в файл (071); `max_age_days: 0` — без ротации.
 */

/**
 * Собрать конфиг: дефолты → конфиг ряда → переменные окружения.
 *
 * @param {unknown} raw — `config` Loader-ряда (может быть `undefined`, `null`, не объектом).
 * @param {{ env?: Record<string, string | undefined>, workspace?: string }} [options] — окружение и каталог воркспейса для `namespace: auto`.
 * @returns {{ config: Readonly<MemoryConfig>, warnings: string[] }} готовый конфиг и предупреждения о невалидных значениях.
 */
export function resolveConfig(raw, { env = process.env, workspace } = {}) {
  /** @type {string[]} */
  const warnings = []
  const config = cloneDefaults()

  if (raw !== undefined && raw !== null) {
    if (isPlainObject(raw)) {
      applyUserConfig(config, raw, warnings)
    } else {
      warnings.push(`конфиг: ожидался объект, получено ${describe(raw)} — беру значения по умолчанию`)
    }
  }

  if (workspace !== undefined) {
    try {
      config.namespace = resolveNamespace(config.namespace, workspace)
    } catch (error) {
      warnings.push(`namespace: ${error instanceof Error ? error.message : String(error)} — оставляю "${AUTO_NAMESPACE}"`)
      config.namespace = AUTO_NAMESPACE
    }
  }

  applyEnv(config, env ?? {}, warnings)
  return { config: deepFreeze(config), warnings }
}

/**
 * Разрешить namespace в имя каталога воркспейса, если это `auto`.
 *
 * @param {string} namespace — значение из конфига (`auto` или явное имя).
 * @param {string} [workspace] — каталог воркспейса; без него `auto` остаётся поздним связыванием.
 * @returns {string} имя namespace.
 */
export function resolveNamespace(namespace, workspace) {
  const value = requireString(namespace, 'namespace').trim()
  if (value.toLowerCase() !== AUTO_NAMESPACE) return value
  if (workspace === undefined || workspace === null || String(workspace).trim() === '') return AUTO_NAMESPACE

  const name = basename(resolve(String(workspace)))
  if (name === '' || name === '.' || name === '..') {
    throw new TypeError(`из пути "${workspace}" не получается имя каталога`)
  }
  return name
}

/**
 * Наложить пользовательский конфиг на дефолты: секции и скалярные поля
 * заменяются целиком, неизвестные ключи игнорируются (совместимость вперёд).
 *
 * @param {MemoryConfig} config — изменяемая заготовка с дефолтами.
 * @param {Record<string, unknown>} raw — конфиг ряда.
 * @param {string[]} warnings — накопитель предупреждений.
 * @returns {void}
 */
function applyUserConfig(config, raw, warnings) {
  config.namespace = readString(raw.namespace, 'namespace', config.namespace, warnings)
  config.db_path = readString(raw.db_path, 'db_path', config.db_path, warnings)

  applySection(raw.inject, 'inject', warnings, (section) => {
    config.inject.enabled = readBoolean(section.enabled, 'inject.enabled', config.inject.enabled, warnings)
    config.inject.top_k = capInt(readPositiveInt(section.top_k, 'inject.top_k', config.inject.top_k, warnings), MAX_INJECT_TOP_K, 'inject.top_k', warnings)
    config.inject.token_budget = capInt(readPositiveInt(section.token_budget, 'inject.token_budget', config.inject.token_budget, warnings), MAX_INJECT_TOKEN_BUDGET, 'inject.token_budget', warnings)
    config.inject.budget_ms = readPositiveInt(section.budget_ms, 'inject.budget_ms', config.inject.budget_ms, warnings)
  })

  applySection(raw.search, 'search', warnings, (section) => {
    config.search.default_status = readEnum(section.default_status, 'search.default_status', SEARCH_STATUSES, config.search.default_status, warnings)
    config.search.snippet_chars = readPositiveInt(section.snippet_chars, 'search.snippet_chars', config.search.snippet_chars, warnings)
    config.search.synonyms = readBoolean(section.synonyms, 'search.synonyms', config.search.synonyms, warnings)
    config.search.recency_days = readNonNegativeNumber(section.recency_days, 'search.recency_days', config.search.recency_days, warnings)
    config.search.class_priority = readClassPriority(section.class_priority, config.search.class_priority, 'search.class_priority', warnings)
  })

  applyWorkspaces(raw.workspaces, config, warnings)

  applySection(raw.index, 'index', warnings, (section) => {
    config.index.include = readStringArray(section.include, 'index.include', config.index.include, warnings)
    config.index.exclude = readStringArray(section.exclude, 'index.exclude', config.index.exclude, warnings)
    config.index.max_chunk_tokens = readPositiveInt(section.max_chunk_tokens, 'index.max_chunk_tokens', config.index.max_chunk_tokens, warnings)
    config.index.max_files = readPositiveInt(section.max_files, 'index.max_files', config.index.max_files, warnings)
    config.index.max_bytes = readPositiveInt(section.max_bytes, 'index.max_bytes', config.index.max_bytes, warnings)
    config.index.refresh_ttl_ms = readPositiveInt(section.refresh_ttl_ms, 'index.refresh_ttl_ms', config.index.refresh_ttl_ms, warnings)
    config.index.probe_ttl_ms = readPositiveInt(section.probe_ttl_ms, 'index.probe_ttl_ms', config.index.probe_ttl_ms, warnings)
    config.index.autoindex = readBoolean(section.autoindex, 'index.autoindex', config.index.autoindex, warnings)
  })

  applySection(raw.embeddings, 'embeddings', warnings, (section) => {
    config.embeddings.enabled = readBoolean(section.enabled, 'embeddings.enabled', config.embeddings.enabled, warnings)
    config.embeddings.model = readString(section.model, 'embeddings.model', config.embeddings.model, warnings, { allowEmpty: true })
  })

  applySection(raw.verify, 'verify', warnings, (section) => {
    config.verify.require_source_for_verified = readBoolean(
      section.require_source_for_verified,
      'verify.require_source_for_verified',
      config.verify.require_source_for_verified,
      warnings,
    )
  })

  applySection(raw.consolidation, 'consolidation', warnings, (section) => {
    config.consolidation.enabled = readBoolean(section.enabled, 'consolidation.enabled', config.consolidation.enabled, warnings)
    config.consolidation.explicit_remember = readBoolean(section.explicit_remember, 'consolidation.explicit_remember', config.consolidation.explicit_remember, warnings)
    config.consolidation.source_backed = readBoolean(section.source_backed, 'consolidation.source_backed', config.consolidation.source_backed, warnings)
    config.consolidation.consensus = readBoolean(section.consensus, 'consolidation.consensus', config.consolidation.consensus, warnings)
    config.consolidation.trust_l3 = readBoolean(section.trust_l3, 'consolidation.trust_l3', config.consolidation.trust_l3, warnings)
    config.consolidation.trust_l2 = readBoolean(section.trust_l2, 'consolidation.trust_l2', config.consolidation.trust_l2, warnings)
  })

  applySection(raw.retention, 'retention', warnings, (section) => {
    const cards = readPositiveInt(section.cards_days, 'retention.cards_days', config.retention.cards_days, warnings)
    config.retention.cards_days = Math.min(30, Math.max(14, cards))
    config.retention.draft_age_days = readPositiveInt(section.draft_age_days, 'retention.draft_age_days', config.retention.draft_age_days, warnings)
    config.retention.autowrite_per_turn = readPositiveInt(section.autowrite_per_turn, 'retention.autowrite_per_turn', config.retention.autowrite_per_turn, warnings)
  })

  applySection(raw.shared, 'shared', warnings, (section) => {
    config.shared.enabled = readBoolean(section.enabled, 'shared.enabled', config.shared.enabled, warnings)
    config.shared.namespace = readString(section.namespace, 'shared.namespace', config.shared.namespace, warnings, { allowEmpty: false }) || config.shared.namespace
    config.shared.db_path = readString(section.db_path, 'shared.db_path', config.shared.db_path, warnings, { allowEmpty: true })
    config.shared.kinds = readStringArray(section.kinds, 'shared.kinds', config.shared.kinds, warnings)
    config.shared.require_verified = readBoolean(section.require_verified, 'shared.require_verified', config.shared.require_verified, warnings)
    config.shared.inject = readBoolean(section.inject, 'shared.inject', config.shared.inject, warnings)
    config.shared.promote_on_verify = readBoolean(section.promote_on_verify, 'shared.promote_on_verify', config.shared.promote_on_verify, warnings)
  })

  applySection(raw.dedupe, 'dedupe', warnings, (section) => {
    const threshold = Number(section.threshold)
    if (Number.isFinite(threshold) && threshold >= 0 && threshold <= 1) config.dedupe.threshold = threshold
    else if (section.threshold !== undefined) warnings.push('dedupe.threshold: ожидалось 0..1 — беру дефолт')
  })

  applySection(raw.cascade, 'cascade', warnings, (section) => {
    config.cascade.enabled = readBoolean(section.enabled, 'cascade.enabled', config.cascade.enabled, warnings)
    config.cascade.preset = readString(section.preset, 'cascade.preset', config.cascade.preset, warnings)
    config.cascade.model = readString(section.model, 'cascade.model', config.cascade.model, warnings, { allowEmpty: true })
    config.cascade.max_tokens = readPositiveInt(section.max_tokens, 'cascade.max_tokens', config.cascade.max_tokens, warnings)
    config.cascade.timeout_ms = readPositiveInt(section.timeout_ms, 'cascade.timeout_ms', config.cascade.timeout_ms, warnings)
    config.cascade.semantic_threshold = readRatio(section.semantic_threshold, 'cascade.semantic_threshold', config.cascade.semantic_threshold, warnings)
    config.cascade.semantic_answers = readBoolean(section.semantic_answers, 'cascade.semantic_answers', config.cascade.semantic_answers, warnings)
    config.cascade.semantic_guard = readString(section.semantic_guard, 'cascade.semantic_guard', config.cascade.semantic_guard, warnings, { allowEmpty: true })
    config.cascade.write_back = readBoolean(section.write_back, 'cascade.write_back', config.cascade.write_back, warnings)
  })

  applySection(raw.router, 'router', warnings, (section) => {
    config.router.enabled = readBoolean(section.enabled, 'router.enabled', config.router.enabled, warnings)
    config.router.confidence_threshold = readRatio(section.confidence_threshold, 'router.confidence_threshold', config.router.confidence_threshold, warnings)
    config.router.timeout_ms = readPositiveInt(section.timeout_ms, 'router.timeout_ms', config.router.timeout_ms, warnings)
  })

  applySection(raw.cloud_budget, 'cloud_budget', warnings, (section) => {
    config.cloud_budget.enabled = readBoolean(section.enabled, 'cloud_budget.enabled', config.cloud_budget.enabled, warnings)
    config.cloud_budget.max_calls = readNonNegativeInt(section.max_calls, 'cloud_budget.max_calls', config.cloud_budget.max_calls, warnings)
    config.cloud_budget.window_ms = readPositiveInt(section.window_ms, 'cloud_budget.window_ms', config.cloud_budget.window_ms, warnings)
    config.cloud_budget.local_providers = readStringArray(section.local_providers, 'cloud_budget.local_providers', config.cloud_budget.local_providers, warnings)
    config.cloud_budget.l3_cloud = readBoolean(section.l3_cloud, 'cloud_budget.l3_cloud', config.cloud_budget.l3_cloud, warnings)
    config.cloud_budget.price_in_per_1k = readNonNegativeNumber(section.price_in_per_1k, 'cloud_budget.price_in_per_1k', config.cloud_budget.price_in_per_1k, warnings)
    config.cloud_budget.price_out_per_1k = readNonNegativeNumber(section.price_out_per_1k, 'cloud_budget.price_out_per_1k', config.cloud_budget.price_out_per_1k, warnings)
    config.cloud_budget.exhausted_message = readString(section.exhausted_message, 'cloud_budget.exhausted_message', config.cloud_budget.exhausted_message, warnings)
  })

  applySection(raw.metrics_export, 'metrics_export', warnings, (section) => {
    config.metrics_export.enabled = readBoolean(section.enabled, 'metrics_export.enabled', config.metrics_export.enabled, warnings)
    config.metrics_export.path = readString(section.path, 'metrics_export.path', config.metrics_export.path, warnings, { allowEmpty: true })
    config.metrics_export.interval_ms = readPositiveInt(section.interval_ms, 'metrics_export.interval_ms', config.metrics_export.interval_ms, warnings)
    config.metrics_export.max_age_days = readNonNegativeInt(section.max_age_days, 'metrics_export.max_age_days', config.metrics_export.max_age_days, warnings)
  })

  applySection(raw.dispatcher, 'dispatcher', warnings, (section) => {
    config.dispatcher.enabled = readBoolean(section.enabled, 'dispatcher.enabled', config.dispatcher.enabled, warnings)
    config.dispatcher.strategy = readEnum(section.strategy, 'dispatcher.strategy', ['single', 'priority', 'concat', 'vote'], config.dispatcher.strategy, warnings)
    config.dispatcher.timeout_ms = readPositiveInt(section.timeout_ms, 'dispatcher.timeout_ms', config.dispatcher.timeout_ms, warnings)
    config.dispatcher.plan_timeout_ms = readPositiveInt(section.plan_timeout_ms, 'dispatcher.plan_timeout_ms', config.dispatcher.plan_timeout_ms, warnings)
    config.dispatcher.max_subtasks = readPositiveInt(section.max_subtasks, 'dispatcher.max_subtasks', config.dispatcher.max_subtasks, warnings)
    config.dispatcher.shared_namespace = readBoolean(section.shared_namespace, 'dispatcher.shared_namespace', config.dispatcher.shared_namespace, warnings)
    config.dispatcher.default_role = readString(section.default_role, 'dispatcher.default_role', config.dispatcher.default_role, warnings, { allowEmpty: true })
    config.dispatcher.roles = readRoles(section.roles, config.dispatcher.roles, warnings)
  })
}

/**
 * Прочитать массив ролей (валидируется в lib/roles.js при создании реестра).
 *
 * @param {unknown} value — значение.
 * @param {object[]} fallback — дефолт.
 * @param {string[]} warnings — накопитель.
 * @returns {object[]} роли.
 */
function readRoles(value, fallback, warnings) {
  if (value === undefined) return fallback
  if (!Array.isArray(value)) {
    warnings.push(`dispatcher.roles: ожидался массив, получено ${describe(value)} — оставляю пустой список`)
    return []
  }
  return value.map((role) => (role !== null && typeof role === 'object' && !Array.isArray(role) ? { ...role } : role))
}

/**
 * Применить переменные окружения поверх конфига. Пустое значение считается
 * незаданным; невалидное — предупреждение и прежнее значение.
 *
 * @param {MemoryConfig} config — изменяемый конфиг.
 * @param {Record<string, string | undefined>} env — окружение.
 * @param {string[]} warnings — накопитель предупреждений.
 * @returns {void}
 */
function applyEnv(config, env, warnings) {
  const db = env[ENV_KEYS.db]
  if (db !== undefined && db.trim() !== '') config.db_path = db.trim()

  const inject = env[ENV_KEYS.inject]
  if (inject !== undefined && inject.trim() !== '') {
    const enabled = parseBoolean(inject)
    if (enabled === undefined) {
      warnings.push(`${ENV_KEYS.inject}="${inject}": ожидалось on/off, true/false или 1/0 — оставляю ${config.inject.enabled}`)
    } else {
      config.inject.enabled = enabled
    }
  }

  const topK = env[ENV_KEYS.topK]
  if (topK !== undefined && topK.trim() !== '') {
    if (/^\d+$/.test(topK.trim()) && Number(topK.trim()) >= 1) {
      config.inject.top_k = capInt(Number(topK.trim()), MAX_INJECT_TOP_K, ENV_KEYS.topK, warnings)
    } else {
      warnings.push(`${ENV_KEYS.topK}="${topK}": ожидалось целое ≥ 1 — оставляю ${config.inject.top_k}`)
    }
  }
}

/**
 * Развернуть дефолты в новую изменяемую заготовку: массивы копируются, чтобы
 * замороженные дефолты не были общими для всех вызовов.
 *
 * @returns {MemoryConfig} копия дефолтов.
 */
function cloneDefaults() {
  return {
    namespace: DEFAULT_CONFIG.namespace,
    db_path: DEFAULT_CONFIG.db_path,
    inject: { ...DEFAULT_CONFIG.inject },
    search: { ...DEFAULT_CONFIG.search, class_priority: { ...DEFAULT_CONFIG.search.class_priority } },
    workspaces: {},
    index: { ...DEFAULT_CONFIG.index, include: [...DEFAULT_CONFIG.index.include], exclude: [...DEFAULT_CONFIG.index.exclude] },
    embeddings: { ...DEFAULT_CONFIG.embeddings },
    verify: { ...DEFAULT_CONFIG.verify },
    consolidation: { ...DEFAULT_CONFIG.consolidation },
    retention: { ...DEFAULT_CONFIG.retention },
    dedupe: { ...DEFAULT_CONFIG.dedupe },
    shared: { ...DEFAULT_CONFIG.shared, kinds: [...DEFAULT_CONFIG.shared.kinds] },
    cascade: { ...DEFAULT_CONFIG.cascade },
    router: { ...DEFAULT_CONFIG.router },
    cloud_budget: { ...DEFAULT_CONFIG.cloud_budget, local_providers: [...DEFAULT_CONFIG.cloud_budget.local_providers] },
    dispatcher: { ...DEFAULT_CONFIG.dispatcher, roles: [...DEFAULT_CONFIG.dispatcher.roles] },
    metrics_export: { ...DEFAULT_CONFIG.metrics_export },
  }
}

/**
 * Применить секцию пользовательского конфига, если она объект.
 *
 * @param {unknown} value — значение секции.
 * @param {string} name — имя секции для предупреждения.
 * @param {string[]} warnings — накопитель предупреждений.
 * @param {(section: Record<string, unknown>) => void} apply — применение полей секции.
 * @returns {void}
 */
function applySection(value, name, warnings, apply) {
  if (value === undefined) return
  if (!isPlainObject(value)) {
    warnings.push(`${name}: ожидался объект, получено ${describe(value)} — беру значения по умолчанию`)
    return
  }
  apply(value)
}

/**
 * Прочитать непустую строку.
 *
 * @param {unknown} value — значение поля.
 * @param {string} field — имя поля.
 * @param {string} fallback — значение по умолчанию.
 * @param {string[]} warnings — накопитель предупреждений.
 * @param {{ allowEmpty?: boolean }} [options] — разрешить пустую строку.
 * @returns {string} значение или fallback.
 */
function readString(value, field, fallback, warnings, { allowEmpty = false } = {}) {
  if (value === undefined) return fallback
  if (typeof value === 'string' && (allowEmpty || value.trim() !== '')) {
    return value.trim()
  }
  warnings.push(`${field}: ожидалась ${allowEmpty ? '' : 'непустая '}строка, получено ${describe(value)} — беру ${JSON.stringify(fallback)}`)
  return fallback
}

/**
 * Прочитать логическое значение.
 *
 * @param {unknown} value — значение поля.
 * @param {string} field — имя поля.
 * @param {boolean} fallback — значение по умолчанию.
 * @param {string[]} warnings — накопитель предупреждений.
 * @returns {boolean} значение или fallback.
 */
function readBoolean(value, field, fallback, warnings) {
  if (value === undefined) return fallback
  if (typeof value === 'boolean') return value
  warnings.push(`${field}: ожидалось true/false, получено ${describe(value)} — беру ${fallback}`)
  return fallback
}

/**
 * Прочитать целое число ≥ 1.
 *
 * @param {unknown} value — значение поля.
 * @param {string} field — имя поля.
 * @param {number} fallback — значение по умолчанию.
 * @param {string[]} warnings — накопитель предупреждений.
 * @returns {number} значение или fallback.
 */
function readPositiveInt(value, field, fallback, warnings) {
  if (value === undefined) return fallback
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value
  warnings.push(`${field}: ожидалось целое ≥ 1, получено ${describe(value)} — беру ${fallback}`)
  return fallback
}

/**
 * Прочитать целое число ≥ 0 (0 — валидное «выключено», например TTL ротации).
 *
 * @param {unknown} value — значение поля.
 * @param {string} field — имя поля.
 * @param {number} fallback — значение по умолчанию.
 * @param {string[]} warnings — накопитель предупреждений.
 * @returns {number} значение или fallback.
 */
function readNonNegativeInt(value, field, fallback, warnings) {
  if (value === undefined) return fallback
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  warnings.push(`${field}: ожидалось целое ≥ 0, получено ${describe(value)} — беру ${fallback}`)
  return fallback
}

/**
 * Прочитать неотрицательное конечное число (recency_days: 0 = декей выключен).
 *
 * @param {unknown} value — значение поля.
 * @param {string} field — имя поля.
 * @param {number} fallback — значение по умолчанию.
 * @param {string[]} warnings — накопитель предупреждений.
 * @returns {number} значение или fallback.
 */
function readNonNegativeNumber(value, field, fallback, warnings) {
  if (value === undefined) return fallback
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  warnings.push(`${field}: ожидалось число ≥ 0, получено ${describe(value)} — беру ${fallback}`)
  return fallback
}

/**
 * Применить жёсткий потолок к целому положительному значению с предупреждением.
 *
 * @param {number} value — значение.
 * @param {number} max — потолок.
 * @param {string} field — имя поля.
 * @param {string[]} warnings — накопитель.
 * @returns {number} значение не больше `max`.
 */
function capInt(value, max, field, warnings) {
  if (value > max) {
    warnings.push(`${field}: ${value} больше жёсткого потолка ${max} — использую ${max}`)
    return max
  }
  return value
}

/**
 * Прочитать карту приоритетов класса: база + валидные переопределения.
 *
 * @param {unknown} value — пользовательская карта.
 * @param {Record<string, number>} fallback — текущая карта (глобальная/дефолт).
 * @param {string} field — имя поля для предупреждений.
 * @param {string[]} warnings — накопитель.
 * @returns {Record<string, number>} новая карта.
 */
function readClassPriority(value, fallback, field, warnings) {
  const output = { ...fallback }
  if (value === undefined) return output
  if (!isPlainObject(value)) {
    warnings.push(`${field}: ожидался объект вида { decisions: 1.2, facts: 1.1, cards: 0.9 }, получено ${describe(value)} — беру ${JSON.stringify(fallback)}`)
    return output
  }
  for (const [rawKey, amount] of Object.entries(value)) {
    const key = rawKey.trim()
    if (key === '') {
      warnings.push(`${field}: пустой ключ класса — пропускаю`)
      continue
    }
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
      warnings.push(`${field}.${key}: ожидалось число > 0, получено ${describe(amount)} — оставляю ${output[key] ?? 'дефолт'}`)
      continue
    }
    output[key] = amount
  }
  return output
}

/**
 * Разобрать `workspaces.<namespace>`: per-workspace переопределения
 * `inject.top_k`/`inject.token_budget` и `search.recency_days`/
 * `search.class_priority`. Невалидное поле не роняет конфиг: оно
 * пропускается (остаётся глобальное значение) с предупреждением.
 *
 * @param {unknown} value — секция `workspaces`.
 * @param {MemoryConfig} config — конфиг с уже разобранными глобальными полями.
 * @param {string[]} warnings — накопитель.
 * @returns {void}
 */
function applyWorkspaces(value, config, warnings) {
  if (value === undefined) return
  if (!isPlainObject(value)) {
    warnings.push(`workspaces: ожидался объект { "<namespace>": { inject, search } }, получено ${describe(value)} — оставляю пустым`)
    return
  }
  const output = {}
  for (const [rawNamespace, rawOverride] of Object.entries(value)) {
    const namespace = rawNamespace.trim()
    if (namespace === '') {
      warnings.push('workspaces: пустой namespace — пропускаю')
      continue
    }
    if (!isPlainObject(rawOverride)) {
      warnings.push(`workspaces.${namespace}: ожидался объект, получено ${describe(rawOverride)} — беру глобальные значения`)
      continue
    }
    const override = {}
    if (rawOverride.inject !== undefined) {
      if (!isPlainObject(rawOverride.inject)) {
        warnings.push(`workspaces.${namespace}.inject: ожидался объект, получено ${describe(rawOverride.inject)} — беру глобальные значения`)
      } else {
        const inject = {}
        if (rawOverride.inject.top_k !== undefined) {
          inject.top_k = capInt(readPositiveInt(rawOverride.inject.top_k, `workspaces.${namespace}.inject.top_k`, config.inject.top_k, warnings), MAX_INJECT_TOP_K, `workspaces.${namespace}.inject.top_k`, warnings)
        }
        if (rawOverride.inject.token_budget !== undefined) {
          inject.token_budget = capInt(readPositiveInt(rawOverride.inject.token_budget, `workspaces.${namespace}.inject.token_budget`, config.inject.token_budget, warnings), MAX_INJECT_TOKEN_BUDGET, `workspaces.${namespace}.inject.token_budget`, warnings)
        }
        if (Object.keys(inject).length > 0) override.inject = inject
      }
    }
    if (rawOverride.search !== undefined) {
      if (!isPlainObject(rawOverride.search)) {
        warnings.push(`workspaces.${namespace}.search: ожидался объект, получено ${describe(rawOverride.search)} — беру глобальные значения`)
      } else {
        const search = {}
        if (rawOverride.search.recency_days !== undefined) {
          search.recency_days = readNonNegativeNumber(rawOverride.search.recency_days, `workspaces.${namespace}.search.recency_days`, config.search.recency_days, warnings)
        }
        if (rawOverride.search.class_priority !== undefined) {
          search.class_priority = readClassPriority(rawOverride.search.class_priority, config.search.class_priority, `workspaces.${namespace}.search.class_priority`, warnings)
        }
        if (Object.keys(search).length > 0) override.search = search
      }
    }
    output[namespace] = override
  }
  config.workspaces = output
}

/**
 * Итоговые параметры для конкретного namespace: глобальные значения, поверх —
 * `workspaces.<namespace>`, затем жёсткие потолки и валидация. Возвращает
 * замороженный снимок; мутации конфига и соседних namespace невозможны.
 *
 * @param {MemoryConfig | Record<string, unknown>} config — разрешённый конфиг.
 * @param {string} [namespace] — namespace воркспейса; без него — глобальные значения.
 * @returns {{ topK: number, tokenBudget: number, snippetChars: number, recencyDays: number, classPriority: Readonly<Record<string, number>> }} параметры.
 */
export function workspaceConfigFor(config = {}, namespace) {
  const inject = config?.inject ?? {}
  const search = config?.search ?? {}
  const globalTopK = clampPositiveInt(inject.top_k, MAX_INJECT_TOP_K, 3)
  const globalBudget = clampPositiveInt(inject.token_budget, MAX_INJECT_TOKEN_BUDGET, MAX_INJECT_TOKEN_BUDGET)
  const snippetChars = clampPositiveInt(search.snippet_chars, Number.POSITIVE_INFINITY, 300)
  const globalRecency = Number.isFinite(Number(search.recency_days)) && Number(search.recency_days) >= 0
    ? Number(search.recency_days)
    : RANKING_RECENCY_DAYS
  const globalClassPriority = normalizeClassPriority(search.class_priority, RANKING_CLASS_PRIORITY)

  const override = namespace !== undefined && namespace !== null && config?.workspaces !== null && typeof config?.workspaces === 'object'
    ? config.workspaces[String(namespace)]
    : undefined
  const overrideInject = override !== null && typeof override === 'object' ? override.inject ?? {} : {}
  const overrideSearch = override !== null && typeof override === 'object' ? override.search ?? {} : {}
  const topK = clampPositiveInt(overrideInject.top_k, MAX_INJECT_TOP_K, globalTopK)
  const tokenBudget = clampPositiveInt(overrideInject.token_budget, MAX_INJECT_TOKEN_BUDGET, globalBudget)
  const recencyDays = Number.isFinite(Number(overrideSearch.recency_days)) && Number(overrideSearch.recency_days) >= 0
    ? Number(overrideSearch.recency_days)
    : globalRecency
  const classPriority = overrideSearch.class_priority === undefined
    ? globalClassPriority
    : normalizeClassPriority(overrideSearch.class_priority, globalClassPriority)

  return Object.freeze({
    topK,
    tokenBudget,
    snippetChars,
    recencyDays,
    classPriority: Object.freeze({ ...classPriority }),
  })
}

/**
 * Положительное целое с потолком и дефолтом (для снимка настроек).
 *
 * @param {unknown} value — значение.
 * @param {number} max — потолок.
 * @param {number} fallback — дефолт.
 * @returns {number} целое 1..max.
 */
function clampPositiveInt(value, max, fallback) {
  const number = Number(value)
  const base = Number.isSafeInteger(number) && number >= 1 ? number : fallback
  return Math.min(base, max)
}


/**
 * Прочитать значение из закрытого списка.
 *
 * @param {unknown} value — значение поля.
 * @param {string} field — имя поля.
 * @param {readonly string[]} allowed — допустимые значения.
 * @param {string} fallback — значение по умолчанию.
 * @param {string[]} warnings — накопитель предупреждений.
 * @returns {string} значение или fallback.
 */
/**
 * Прочитать число 0..1 (порог уверенности).
 *
 * @param {unknown} value — значение.
 * @param {string} field — имя поля.
 * @param {number} fallback — дефолт.
 * @param {string[]} warnings — накопитель.
 * @returns {number} значение.
 */
function readRatio(value, field, fallback, warnings) {
  if (value === undefined) return fallback
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1) return value
  warnings.push(`${field}: ожидалось число 0..1, получено ${describe(value)} — оставляю ${fallback}`)
  return fallback
}

function readEnum(value, field, allowed, fallback, warnings) {
  if (value === undefined) return fallback
  if (typeof value === 'string' && allowed.includes(value)) return value
  warnings.push(`${field}: ожидалось ${allowed.join(' | ')}, получено ${describe(value)} — беру ${JSON.stringify(fallback)}`)
  return fallback
}

/**
 * Прочитать массив строк.
 *
 * @param {unknown} value — значение поля.
 * @param {string} field — имя поля.
 * @param {readonly string[]} fallback — массив по умолчанию.
 * @param {string[]} warnings — накопитель предупреждений.
 * @returns {string[]} копия значения или fallback.
 */
function readStringArray(value, field, fallback, warnings) {
  if (value === undefined) return [...fallback]
  if (Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim() !== '')) {
    return value.map((item) => item.trim())
  }
  warnings.push(`${field}: ожидался массив непустых строк, получено ${describe(value)} — беру значение по умолчанию`)
  return [...fallback]
}

/**
 * Разобрать булево значение из переменной окружения.
 *
 * @param {string} value — значение переменной.
 * @returns {boolean | undefined} `undefined`, если значение не распознано.
 */
function parseBoolean(value) {
  switch (value.trim().toLowerCase()) {
    case 'on':
    case 'true':
    case '1':
    case 'yes':
      return true
    case 'off':
    case 'false':
    case '0':
    case 'no':
      return false
    default:
      return undefined
  }
}

/**
 * Проверить, что значение — обычный объект (не массив и не `null`).
 *
 * @param {unknown} value — проверяемое значение.
 * @returns {boolean} true для plain-объекта.
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Короткое описание значения для предупреждения.
 *
 * @param {unknown} value — значение.
 * @returns {string} описание вида `строка`, `массив`, `null`, `42`.
 */
function describe(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'массив'
  if (typeof value === 'string') return `строка ${JSON.stringify(value)}`
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return typeof value
}

/**
 * Проверить, что значение — непустая строка, и вернуть её.
 *
 * @param {unknown} value — проверяемое значение.
 * @param {string} field — имя поля для сообщения.
 * @returns {string} исходная строка.
 */
function requireString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`поле "${field}" должно быть непустой строкой`)
  }
  return value
}

/**
 * Рекурсивно заморозить объект (и его массивы/вложенные объекты).
 *
 * @template T
 * @param {T} value — значение.
 * @returns {T} то же значение, замороженное.
 */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}
