/**
 * Регистрация `memory.*` в `ctx.tools` (задача 031).
 *
 * Модули памяти уже есть; здесь — model-facing инструменты DSH:
 * `memory_search`, `memory_write`, `memory_verify`, `memory_invalidate`,
 * `memory_stats`. Регистрация опциональна: если сервиса `tools` нет, плагин
 * работает как раньше. Схемы входа/выхода повторяют README §Инструменты;
 * namespace берётся из воркспейса хода (`exec.agent.session.header.cwd`).
 *
 * `defineTool` берётся из `@deepseek-ai/dsh-tools`, если пакет доступен; без
 * него используется компилирующий фолбэк: author-DSL → raw JSON Schema
 * (required:true → массив required), плюс валидация аргументов перед execute.
 * Так fallback-путь при установке через `link:` тоже даёт валидный
 * ToolDefinition. Ошибки execute не глотаются: registry DSH превращает их в
 * ошибку инструмента, не завершая ход.
 *
 * @module dsh-memory/tools
 */

import { containsSecret } from './indexer.js'
import { SHARED_KINDS } from './shared.js'
import { ENTRY_KINDS } from './write.js'
import { demoteMemory } from './consolidation.js'
import { invalidateMemory } from './invalidate.js'
import { memoryStats } from './metrics.js'
import { verifyMemory } from './verify.js'
import { writeMemory } from './write.js'

let officialDefineTool
try {
  const module = await import('@deepseek-ai/dsh-tools')
  officialDefineTool = module.defineTool
} catch {
  // Пакет DSH не установлен в тестах/standalone; ниже компилирующий фолбэк.
}

/**
 * Скомпилировать author-DSL в raw JSON Schema (как `defineTool` из DSH).
 * Нужен для fallback-пути: `ToolRuntime` принимает только raw-схемы, а
 * per-property `required:true` — синтаксис author-DSL.
 *
 * @param {object} spec — author-схема.
 * @returns {object} raw JSON Schema.
 */
export function compileValueSchema(spec) {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new TypeError('dsh-memory: схема инструмента должна быть объектом')
  }
  const output = {}
  for (const key of ['description', 'title', 'default', 'examples']) {
    if (Object.hasOwn(spec, key)) output[key] = spec[key]
  }
  if (Object.hasOwn(spec, 'oneOf')) {
    output.oneOf = spec.oneOf.map((branch) => compileValueSchema(branch))
    return output
  }
  const type = spec.type
  if (type === 'object') {
    output.type = 'object'
    output.additionalProperties = spec.additionalProperties ?? true
    if (Object.hasOwn(spec, 'properties')) {
      const compiled = compilePropertyMap(spec.properties)
      output.properties = compiled.properties
      if (compiled.required !== undefined) output.required = compiled.required
    }
    return output
  }
  if (type === 'array') {
    output.type = 'array'
    if (Object.hasOwn(spec, 'items')) output.items = compileValueSchema(spec.items)
    return output
  }
  if (type === 'json') return output
  if (!['string', 'number', 'integer', 'boolean', 'null'].includes(type)) {
    throw new TypeError(`dsh-memory: неподдерживаемый тип схемы ${JSON.stringify(type)}`)
  }
  output.type = type
  if (Object.hasOwn(spec, 'enum')) output.enum = [...spec.enum]
  if (Object.hasOwn(spec, 'const')) output.const = spec.const
  return output
}

/** Скомпилировать property-map параметров в raw object-схему. */
export function compileParameterSchema(parameters = {}) {
  const compiled = compilePropertyMap(parameters)
  return {
    type: 'object',
    properties: compiled.properties,
    ...(compiled.required === undefined ? {} : { required: compiled.required }),
  }
}

/** Скомпилировать author property-map: required:true → массив required. */
function compilePropertyMap(properties) {
  const compiled = {}
  const required = []
  for (const [key, spec] of Object.entries(properties)) {
    compiled[key] = compileValueSchema(spec)
    if (spec?.required === true) required.push(key)
  }
  return { properties: compiled, ...(required.length === 0 ? {} : { required }) }
}

/** Скомпилировать author-definition в registry-ready raw ToolDefinition. */
export function compileToolDefinition(definition) {
  return {
    ...definition,
    parameters: compileParameterSchema(definition.parameters),
    output: {
      ...definition.output,
      schema: compileValueSchema(definition.output.schema),
    },
  }
}

/**
 * Фолбэк, если официальный `defineTool` недоступен: компилирует DSL в raw
 * JSON Schema и валидирует аргументы перед execute (в fallback-режиме DSH
 * raw-инструмент не валидирует их сам).
 */
const fallbackDefineTool = (definition) => {
  const compiled = compileToolDefinition(definition)
  const validate = (args) => validateArguments(definition.parameters ?? {}, args)
  const execute = compiled.execute
  compiled.execute = async (args, exec) => {
    const violations = validate(args)
    if (violations.length > 0) throw new TypeError(`invalid arguments: ${violations.join('; ')}`)
    return execute(args, exec)
  }
  return compiled
}

/** Официальный defineTool или компилирующий фолбэк. */
export const defaultDefineTool = typeof officialDefineTool === 'function'
  ? officialDefineTool
  : fallbackDefineTool

/** Простая валидация аргументов для fallback-пути. */
function validateArguments(parameters, args) {
  const violations = []
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return ['arguments must be an object']
  for (const [key, spec] of Object.entries(parameters)) {
    const value = args[key]
    if (value === undefined) {
      if (spec?.required === true) violations.push(`${key} is required`)
      continue
    }
    validateValue(spec, value, key, violations)
  }
  return violations
}

/** Проверить значение по author-схеме. */
function validateValue(spec, value, path, violations) {
  if (spec === null || typeof spec !== 'object') return
  if (Object.hasOwn(spec, 'oneOf')) {
    const matched = spec.oneOf.some((branch) => {
      const nested = []
      validateValue(branch, value, path, nested)
      return nested.length === 0
    })
    if (!matched) violations.push(`${path} does not match oneOf`)
    return
  }
  const type = spec.type
  if (type === 'string' && typeof value !== 'string') violations.push(`${path} must be a string`)
  else if (type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) violations.push(`${path} must be a number`)
  else if (type === 'integer' && (typeof value !== 'number' || !Number.isInteger(value))) violations.push(`${path} must be an integer`)
  else if (type === 'boolean' && typeof value !== 'boolean') violations.push(`${path} must be a boolean`)
  else if (type === 'null' && value !== null) violations.push(`${path} must be null`)
  else if (type === 'array') {
    if (!Array.isArray(value)) violations.push(`${path} must be an array`)
    else if (spec.items !== undefined) value.forEach((item, index) => validateValue(spec.items, item, `${path}[${index}]`, violations))
  } else if (type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) violations.push(`${path} must be an object`)
    else if (spec.properties !== undefined) {
      for (const [key, child] of Object.entries(spec.properties)) {
        if (value[key] === undefined) {
          if (child.required === true) violations.push(`${path}.${key} is required`)
        } else validateValue(child, value[key], `${path}.${key}`, violations)
      }
    }
  }
  if (Array.isArray(spec.enum) && !spec.enum.includes(value)) violations.push(`${path} must be one of ${JSON.stringify(spec.enum)}`)
}

/** Рабочий каталог хода. */
function workspaceOf(exec) {
  return exec?.agent?.session?.header?.cwd ?? process.cwd()
}

/** Nullable-поле (source_path/source_ref/перцентили без данных). */
const nullable = (type) => ({ oneOf: [{ type }, { type: 'null' }] })

/** Схема одной записи поиска (контракт README). */
const SEARCH_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    id: { type: 'number', required: true },
    title: { type: 'string', required: true },
    snippet: { type: 'string', required: true, description: '≤ 300 chars' },
    source_path: nullable('string'),
    source_ref: nullable('string'),
    status: { type: 'string', required: true, enum: ['verified', 'draft'] },
    confidence: { type: 'number', required: true },
    score: { type: 'number', required: true },
    scope: { type: 'string', enum: ['local', 'shared'] },
  },
}

/** Схема памяти для stats (контракт README + dispatch из 028). */
const STATS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    entries: { type: 'number', required: true },
    archived: { type: 'number', required: true },
    namespace: { type: 'string', required: true },
    db_bytes: { type: 'number', required: true },
    by_status: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        draft: { type: 'number', required: true },
        verified: { type: 'number', required: true },
        stale: { type: 'number', required: true },
      },
    },
    hit_rate: { type: 'number', required: true },
    search_count: { type: 'number', required: true },
    search_hits: { type: 'number', required: true },
    avg_search_ms: nullable('number'),
    p50_search_ms: nullable('number'),
    p95_search_ms: nullable('number'),
    top_misses: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query_hash: { type: 'string', required: true },
          count: { type: 'number', required: true },
          last_ts: { type: 'number', required: true },
        },
      },
    },
    by_author: { type: 'object', additionalProperties: true, required: true },
    class_counts: { type: 'object', additionalProperties: true, required: true },
    by_source: { type: 'object', additionalProperties: true, required: true },
    by_namespace: { type: 'object', additionalProperties: true, required: true },
    indexer_chunks: { type: 'number', required: true },
    knowledge_entries: { type: 'number', required: true },
    knowledge_verified: { type: 'number', required: true },
    knowledge_draft: { type: 'number', required: true },
    drafts_aged: { type: 'number', required: true },
    writes_24h: { type: 'number', required: true },
    quota_limit: { type: 'number', required: true },
    quota_remaining: { type: 'number', required: true },
    quota_reset_at: { type: 'number', required: true },
    injected_tokens: { type: 'number', required: true },
    by_source_tokens: { type: 'object', additionalProperties: true, required: true },
    saved_route_tokens: { type: 'number', required: true },
    saved_retrieval_tokens: { type: 'number', required: true },
    saved_basis: { type: 'string', required: true, enum: ['route', 'ab', 'none'] },
    net_tokens: { type: 'number', required: true },
    tokens_saved_estimate: { type: 'number', required: true },
    shared: {
      type: 'object',
      additionalProperties: true,
      properties: {
        entries: { type: 'number', required: true },
        verified: { type: 'number', required: true },
        draft: { type: 'number', required: true },
        hit_rate: { type: 'number', required: true },
        injected_tokens: { type: 'number', required: true },
        by_namespace: { type: 'object', additionalProperties: true, required: true },
      },
    },
    dispatch: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        count: { type: 'number', required: true },
        fallback_rate: { type: 'number', required: true },
        p50_ms: nullable('number'),
        p95_ms: nullable('number'),
        by_role: { type: 'object', additionalProperties: true },
      },
    },
    // 089: авто-консолидация — auto_verified/draft/rejected/demoted и правила.
    consolidation: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        auto_verified: { type: 'number', required: true },
        trusted: { type: 'number', required: true },
        draft: { type: 'number', required: true },
        rejected: { type: 'number', required: true },
        demoted: { type: 'number', required: true },
        by_rule: { type: 'object', additionalProperties: true, required: true },
      },
    },
    // 084: экономика облака (local-first) — cloud_calls/avoided, доли L1/local L2,
    // токены и стоимость на ход.
    economy: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        turns: { type: 'number', required: true },
        cloud_calls: { type: 'number', required: true },
        cloud_calls_avoided: { type: 'number', required: true },
        local_l2_share: { type: 'number', required: true },
        l1_answer_share: { type: 'number', required: true },
        local_l2_turns: { type: 'number', required: true },
        l1_answer_turns: { type: 'number', required: true },
        cloud_tokens_in: { type: 'number', required: true },
        cloud_tokens_out: { type: 'number', required: true },
        cloud_tokens: { type: 'number', required: true },
        cost_usd: { type: 'number', required: true },
        cost_per_query: { type: 'number', required: true },
        budget_exhausted: { type: 'number', required: true },
        budget_degraded: { type: 'number', required: true },
      },
    },
  },
}

/**
 * Зарегистрировать шесть инструментов в `ctx.tools`.
 *
 * @param {object} options — параметры.
 * @param {{ register: Function }} options.tools — реестр инструментов DSH.
 * @param {object} options.memory — сервис `ctx.memory`.
 * @param {Function} [options.defineTool] — фабрика ToolDefinition (по умолчанию официальная/identity).
 * @param {(level: string, message: string) => void} [options.log] — лог.
 * @returns {Array<() => void>} функции снятия регистраций.
 */
export function registerMemoryTools({ tools, memory, defineTool = defaultDefineTool, log = () => {} } = {}) {
  if (!tools || typeof tools.register !== 'function') return []
  if (!memory || typeof memory.storeFor !== 'function' || typeof memory.search !== 'function') {
    throw new TypeError('dsh-memory: для memory.* нужен сервис memory')
  }
  const disposers = []
  const register = (definition) => {
    // Имя инструмента уходит в API модели: DeepSeek принимает только
    // [a-zA-Z0-9_-]. Точки (`memory.search`) валят весь запрос, поэтому
    // невалидное имя не регистрируем и честно пишем warn.
    if (!/^[a-zA-Z0-9_-]+$/.test(String(definition?.name ?? ''))) {
      log('warn', `инструмент ${definition?.name} не зарегистрирован: имя не соответствует ^[a-zA-Z0-9_-]+$`)
      return
    }
    try {
      const dispose = tools.register(defineTool(definition))
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      log('warn', `инструмент ${definition.name} не зарегистрирован: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  register({
    name: 'memory_search',
    description: 'Search project memory. By default returns verified entries only; snippets are at most 300 chars. Use status:"all" to include drafts.',
    parameters: {
      query: { type: 'string', required: true, description: 'What to search for.' },
      k: { type: 'number', description: 'Maximum results (default 10).' },
      kinds: { type: 'array', items: { type: 'string', enum: [...ENTRY_KINDS] }, description: 'Optional entry kinds.' },
      status: { type: 'string', enum: ['verified', 'all'], description: 'verified (default) or all (with drafts).' },
      namespace: { type: 'string', description: 'Optional namespace filter; defaults to the turn workspace.' },
    },
    output: {
      schema: { type: 'array', items: SEARCH_ITEM_SCHEMA },
      render: (_args, value) => [{ type: 'text', text: Array.isArray(value) && value.length > 0 ? value.map((item) => `[memory] ${item.title} — ${item.snippet}`).join('\n') : 'No memory results.' }],
    },
    async execute(args, exec) {
      return memory.search(args, { workspace: workspaceOf(exec) })
    },
  })

  register({
    name: 'memory_write',
    description: 'Write a draft knowledge entry to project memory. Always draft (never verified), model entries are capped at confidence 0.6; include a source.',
    parameters: {
      text: { type: 'string', required: true, description: 'Full text of the knowledge.' },
      title: { type: 'string', required: true, description: 'Short title.' },
      kind: { type: 'string', required: true, enum: [...ENTRY_KINDS], description: 'Entry kind.' },
      sources: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Provenance: [{ path? , ref? }].' },
      confidence: { type: 'number', description: '0..1; without a source must be <0.5, model entries cap at 0.6.' },
      status: { type: 'string', enum: ['draft'], description: 'Only draft; verified is set by memory_verify.' },
      scope: { type: 'string', enum: ['local', 'shared'], description: 'shared разрешён только для fact/decision.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'number', required: true },
          deduped: { type: 'boolean', required: true },
          status: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Memory ${value.deduped ? 'deduplicated' : 'written'}: id=${value.id}, status=${value.status}.` }],
    },
    async execute(args, exec) {
      const workspace = workspaceOf(exec)
      if (args.scope === 'shared') {
        const store = memory.sharedStoreFor?.(workspace) ?? null
        if (store === null) throw new Error('dsh-memory: shared-память выключена или недоступна')
        const kinds = Array.isArray(memory.config?.shared?.kinds) ? memory.config.shared.kinds : SHARED_KINDS
        if (!kinds.includes(args.kind)) throw new Error('dsh-memory: в shared разрешены только fact/decision')
        if (containsSecret(`${args.title}\n${args.text}`)) throw new Error('dsh-memory: shared-запись похожа на секрет и отклонена')
        const result = writeMemory(store, { ...args, scope: undefined, status: 'draft', author: 'model:memory_write', class: args.kind === 'decision' ? 'decisions' : 'facts' }, { policy: memory.policyFor?.(workspace) ?? null, workspace, quotaLimit: memory.policyFor?.(workspace)?.quota?.writes_per_day ?? 200, quotaKey: workspace })
        return { id: result.id, deduped: result.deduped, status: result.status }
      }
      const result = writeMemory(memory.storeFor(workspace), {
        ...args,
        scope: undefined,
        status: 'draft',
        author: 'model:memory_write',
        class: args.kind === 'decision' ? 'decisions' : args.kind === 'fact' ? 'facts' : undefined,
      }, { policy: memory.policyFor?.(workspace) ?? null, workspace, quotaLimit: memory.policyFor?.(workspace)?.quota?.writes_per_day ?? 200, quotaKey: workspace })
      return { id: result.id, deduped: result.deduped, status: result.status }
    },
  })

  register({
    name: 'memory_verify',
    description: 'Confirm a draft memory entry. Requires provenance by default; verified_by must be reviewer/verifier/tester or human.',
    parameters: {
      id: { type: 'number', required: true, description: 'Entry id.' },
      verified_by: { type: 'string', required: true, description: 'reviewer:…, verifier:…, tester:… or human.' },
      scope: { type: 'string', enum: ['local', 'shared'], description: 'Где верифицировать; по умолчанию local.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'number', required: true },
          status: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Memory entry ${value.id}: ${value.status}.` }],
    },
    async execute(args, exec) {
      const workspace = workspaceOf(exec)
      const shared = memory.sharedStoreFor?.(workspace) ?? null
      if (args.scope === 'shared') {
        if (shared === null) throw new Error('dsh-memory: shared-память выключена или недоступна')
        return verifyMemory(shared, { id: args.id, verified_by: args.verified_by })
      }
      const local = memory.storeFor(workspace)
      const result = verifyMemory(local, args)
      const entry = local.getEntry(args.id)
      if (entry !== null && SHARED_KINDS.includes(entry.kind) && memory.sharedEnabled === true && memory.config?.shared?.promote_on_verify !== false) {
        if (containsSecret(`${entry.title}\n${entry.text}`)) {
          log('warn', 'shared-promote пропущен: запись похожа на секрет')
          return result
        }
        try {
          if (shared !== null) {
            const existing = shared.findEntryByHash(entry.hash)
            if (existing === null) {
              const sources = local.listEntrySources(entry.id)
              const sharedWrite = writeMemory(shared, {
                kind: entry.kind,
                title: entry.title,
                text: entry.text,
                sources,
                confidence: entry.confidence,
                author: `shared:${entry.author ?? 'promote'}`,
                class: entry.kind === 'decision' ? 'decisions' : 'facts',
              }, { skipQuota: true })
              shared.updateEntry(sharedWrite.id, { status: 'verified' })
            } else {
              shared.addEntrySources(existing.id, local.listEntrySources(entry.id))
              shared.updateEntry(existing.id, { status: 'verified' })
            }
          }
        } catch (error) {
          log('warn', `shared-promote не выполнен: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return result
    },
  })

  register({
    name: 'memory_invalidate',
    description: 'Mark memory entries stale by source path or ref. Stale entries are never returned by search.',
    parameters: {
      path: { type: 'string', description: 'Workspace file path.' },
      ref: { type: 'string', description: 'Commit/task/URL reference.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { affected: { type: 'number', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: `Marked ${value.affected} memory entries stale.` }],
    },
    async execute(args, exec) {
      return invalidateMemory(memory.storeFor(workspaceOf(exec)), args)
    },
  })

  register({
    name: 'memory_demote',
    description: 'Demote a verified memory entry back to draft (rollback of auto/manual verification). Draft is never returned as L1; audit is recorded.',
    parameters: {
      id: { type: 'number', required: true, description: 'Entry id.' },
      reason: { type: 'string', description: 'Why the entry is demoted.' },
      by: { type: 'string', description: 'human, reviewer:…, verifier:… or tester:… (default human).' },
      scope: { type: 'string', enum: ['local', 'shared'], description: 'Где понизить; по умолчанию local.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'number', required: true },
          status: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Memory entry ${value.id}: ${value.status}.` }],
    },
    async execute(args, exec) {
      const workspace = workspaceOf(exec)
      const shared = memory.sharedStoreFor?.(workspace) ?? null
      if (args.scope === 'shared') {
        if (shared === null) throw new Error('dsh-memory: shared-память выключена или недоступна')
        return demoteMemory(shared, { id: args.id, reason: args.reason ?? '', by: args.by ?? 'human' })
      }
      return demoteMemory(memory.storeFor(workspace), { id: args.id, reason: args.reason ?? '', by: args.by ?? 'human' })
    },
  })

  register({
    name: 'memory_stats',
    description: 'Return memory statistics: entries, classes, indexer chunks vs knowledge, draft age, hit rate, injected/saved tokens and dispatcher metrics.',
    parameters: {},
    output: {
      schema: STATS_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: `Memory ${value.namespace}: ${value.entries} entries (+${value.archived ?? 0} archived) (verified ${value.by_status?.verified ?? 0}, draft ${value.by_status?.draft ?? 0}, stale ${value.by_status?.stale ?? 0}; indexer ${value.indexer_chunks ?? 0}, knowledge verified ${value.knowledge_verified ?? 0}, draft ${value.knowledge_draft ?? 0}, aged ${value.drafts_aged ?? 0}; by_source=${JSON.stringify(value.by_source ?? {})}; writes24h ${value.writes_24h ?? 0}/${value.quota_limit ?? 0}, remaining ${value.quota_remaining ?? 0}), ${value.db_bytes} bytes, hit_rate=${value.hit_rate}, search_avg=${value.avg_search_ms ?? 'n/a'}ms, injected=${value.injected_tokens}; by_source_tokens=${JSON.stringify(value.by_source_tokens ?? {})}, saved=${value.saved_route_tokens}+${value.saved_retrieval_tokens} (${value.saved_basis}), net=${value.net_tokens}${value.shared === undefined ? '' : `; shared entries=${value.shared.entries} verified=${value.shared.verified}`}${value.economy === undefined ? '' : `; economy turns=${value.economy.turns} cloud_calls=${value.economy.cloud_calls} avoided=${value.economy.cloud_calls_avoided} l1_share=${value.economy.l1_answer_share} local_l2_share=${value.economy.local_l2_share} cost_per_query=${value.economy.cost_per_query}`}${value.consolidation === undefined ? '' : `; consolidation auto_verified=${value.consolidation.auto_verified} trusted=${value.consolidation.trusted} draft=${value.consolidation.draft} rejected=${value.consolidation.rejected} demoted=${value.consolidation.demoted}`}.` }],
    },
    async execute(_args, exec) {
      const workspace = workspaceOf(exec)
      const quotaLimit = memory.policyFor?.(workspace)?.quota?.writes_per_day ?? 200
      const local = memoryStats(memory.storeFor(workspace), {
        draftAgeDays: memory.config?.retention?.draft_age_days ?? 7,
        quotaLimit,
        quotaKey: workspace,
      })
      const shared = memory.sharedStats?.(workspace) ?? null
      return shared === null ? local : { ...local, shared: { entries: shared.entries, verified: shared.by_status?.verified ?? 0, draft: shared.by_status?.draft ?? 0, hit_rate: shared.hit_rate, injected_tokens: shared.injected_tokens, by_namespace: shared.by_namespace } }
    },
  })

  return disposers
}
