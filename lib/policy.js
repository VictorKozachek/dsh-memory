/**
 * Политика памяти v1 (`.memory-policy.json`, ТЗ §5.2).
 *
 * База — `<DSH_HOME>/memory-policy.json`, workspace-файл ищется вверх от
 * воркспейса и переопределяет скаляры; canonical/exclude объединяются.
 * Битый/невалидный файл даёт warning и дефолты, ход не падает.
 *
 * @module dsh-memory/policy
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path'

/** Код отказа записи по политике. */
export const MEMORY_POLICY_CODE = 'source_not_canonical'

/** Ошибка source-политики. */
export class MemoryPolicyError extends Error {
  constructor(sourcePath, reason = 'excluded') {
    super(`dsh-memory: источник "${sourcePath}" не canonical/исключён политикой (${reason})`)
    this.name = 'MemoryPolicyError'
    this.code = MEMORY_POLICY_CODE
    this.sourcePath = sourcePath
    this.reason = reason
  }
}

/** Политика по умолчанию (v1). */
export const DEFAULT_POLICY = Object.freeze({
  version: 1,
  canonical: ['AGENTS.md', 'BOARD.md', 'docs/specs/**', '.kanban/tasks/*.md'],
  exclude: ['docs/**', '.git/**', 'node_modules/**', 'target/**', '**/.worktrees/**', '**/worktrees/**', '**/.build/**', '**/.review-*/**', '**/.cache/**'],
  stale_after_days: { 'cards/*': 14, 'facts/*': 0, 'decisions/*': 0 },
  quota: { writes_per_day: 200, tokens_inject_budget: 600 },
  dedup: { enabled: true, normalize: true },
})

const DEBUG_SEGMENT = /(^|\/)(?:_tmp[^/]*|[^/]*gate[^/]*|worktrees|\.worktrees|\.build|\.cache|\.review-[^/]*)(\/|$)/iu

/** Экранировать regexp. */
function escape(value) {
  return String(value).replace(/[.+^${}()|[\]\\]/gu, '\\$&')
}

/** Glob → RegExp (поддерживает ** и *). */
export function globToRegExp(pattern) {
  let value = String(pattern ?? '').replace(/\\/g, '/')
  let out = ''
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]
    if (char === '*') {
      if (value[index + 1] === '*') {
        if (value[index + 2] === '/') {
          out += '(?:.*/)?'
          index += 2
        } else {
          out += '.*'
          index += 1
        }
      } else out += '[^/]*'
    } else if (char === '?') out += '[^/]'
    else out += escape(char)
  }
  return new RegExp(`^${out}$`, 'u')
}

/** Совпадает ли путь с glob-паттерном. */
export function matchPath(path, pattern) {
  const normalized = String(path ?? '').replace(/\\/g, '/').replace(/^\.\//, '')
  return globToRegExp(pattern).test(normalized)
}

/** Совпадает ли путь с любым паттерном. */
export function matchesAny(path, patterns) {
  return Array.isArray(patterns) && patterns.some((pattern) => matchPath(path, pattern))
}

/** Canonical-путь? */
export function isCanonicalPath(policy, path) {
  return matchesAny(path, policy?.canonical)
}

/** Исключён ли путь (canonical сильнее exclude). */
export function isExcludedPath(policy, path) {
  if (isCanonicalPath(policy, path)) return false
  if (DEBUG_SEGMENT.test(String(path ?? '').replace(/\\/g, '/'))) return true
  return matchesAny(path, policy?.exclude)
}

/**
 * Проверить source path; вернуть причину отказа или null.
 *
 * @param {object} policy — политика.
 * @param {string} path — путь.
 * @returns {string | null} reason (`excluded`/`debug`) или null.
 */
export function sourceNotCanonical(policy, path, { workspace } = {}) {
  let value = String(path ?? '').replace(/\\/g, '/')
  if (/^[A-Za-z]:\//u.test(value)) {
    // Windows absolute: workspace тоже может быть Windows-путём.
    value = workspace !== undefined
      ? win32.relative(String(workspace).replace(/\\/g, '/'), value).replace(/\\/g, '/')
      : value.replace(/^[A-Za-z]:\//u, '')
  } else if (workspace !== undefined && (isAbsolute(value) || value.startsWith('/'))) {
    value = relativePath(workspace, value)
  } else if (workspace !== undefined) {
    // Относительный traversal нормализуем от workspace, чтобы docs/../target
    // не обходил exclude.
    value = relativePath(workspace, resolve(workspace, value))
  }
  value = posix.normalize(value).replace(/^\.\//u, '')
  if (value === '..' || value.startsWith('../')) return 'excluded'
  if (isCanonicalPath(policy, value)) return null
  if (DEBUG_SEGMENT.test(value)) return 'debug'
  return matchesAny(value, policy?.exclude) ? 'excluded' : null
}

/** Нормализовать массив строк без пустых. */
function strings(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim()) : []
}

/** Глубокое слияние скаляров/объектов. */
function merge(base, override) {
  const output = { ...base }
  for (const [key, value] of Object.entries(override ?? {})) {
    if (key === 'canonical' || key === 'exclude') {
      output[key] = [...new Set([...strings(base[key]), ...strings(value)])]
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value) && base[key] !== null && typeof base[key] === 'object') {
      output[key] = { ...base[key], ...value }
    } else if (value !== undefined) output[key] = value
  }
  return output
}

/** Прочитать JSON-файл; null при ошибке. */
function readJson(file, warnings) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    warnings.push(`policy: не удалось прочитать ${file}: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

/** Валидировать объект policy (v1); warnings. */
export function validatePolicy(raw, warnings = [], { fillDefaults = true } = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push('policy: ожидался объект — беру дефолты')
    return null
  }
  if (raw.version !== 1) {
    warnings.push(`policy: version=${String(raw.version)} не поддерживается (нужно 1) — беру дефолты`)
    return null
  }
  for (const key of ['canonical', 'exclude']) {
    if (raw[key] !== undefined && !Array.isArray(raw[key])) {
      warnings.push(`policy.${key}: ожидался массив — пропускаю`)
      delete raw[key]
    } else if (raw[key] !== undefined) {
      raw[key] = strings(raw[key])
    }
  }
  const output = fillDefaults ? merge(DEFAULT_POLICY, raw) : { ...raw }
  output.version = 1
  if (Array.isArray(output.canonical)) output.canonical = strings(output.canonical)
  if (Array.isArray(output.exclude)) output.exclude = strings(output.exclude)
  for (const key of ['stale_after_days', 'quota', 'dedup']) {
    if (output[key] === undefined) continue
    if (output[key] === null || typeof output[key] !== 'object' || Array.isArray(output[key])) {
      warnings.push(`policy.${key}: ожидался объект — пропускаю`)
      delete output[key]
      if (fillDefaults) output[key] = { ...DEFAULT_POLICY[key] }
      continue
    }
    output[key] = { ...output[key] }
    if (key === 'quota') {
      for (const name of ['writes_per_day', 'tokens_inject_budget']) {
        if (output[key][name] === undefined) continue
        if (!Number.isSafeInteger(output[key][name]) || output[key][name] < 0) {
          warnings.push(`policy.quota.${name}: ожидалось целое ≥ 0 — беру ${fillDefaults ? 'дефолт' : 'base'}`)
          delete output[key][name]
        }
      }
    } else if (key === 'stale_after_days') {
      for (const [name, value] of Object.entries(output[key])) {
        if (!Number.isSafeInteger(value) || value < 0) {
          warnings.push(`policy.stale_after_days.${name}: ожидалось целое ≥ 0 — пропускаю`)
          delete output[key][name]
        }
      }
    } else if (key === 'dedup') {
      for (const name of ['enabled', 'normalize']) {
        if (output[key][name] === undefined) continue
        if (typeof output[key][name] !== 'boolean') {
          warnings.push(`policy.dedup.${name}: ожидался boolean — пропускаю`)
          delete output[key][name]
        }
      }
    }
    if (fillDefaults) output[key] = { ...DEFAULT_POLICY[key], ...output[key] }
  }
  if (fillDefaults) output.version = 1
  return output
}

/** Найти workspace-policy вверх от воркспейса. */
function findWorkspacePolicy(workspace) {
  let current = resolve(workspace)
  while (true) {
    const file = join(current, '.memory-policy.json')
    if (existsSync(file)) return file
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/**
 * Загрузить политику: профильная база + workspace override.
 *
 * @param {string} workspace — корень воркспейса.
 * @param {{ dshHome?: string, warn?: Function }} [options] — параметры.
 * @returns {{ policy: object, warnings: string[], sources: string[] }} результат.
 */
export function loadPolicy(workspace = process.cwd(), { dshHome = process.env.DSH_HOME || join(homedir(), '.dsh'), warn = () => {} } = {}) {
  const warnings = []
  const sources = []
  const baseFile = join(dshHome, 'memory-policy.json')
  let policy = { ...DEFAULT_POLICY, canonical: [...DEFAULT_POLICY.canonical], exclude: [...DEFAULT_POLICY.exclude], stale_after_days: { ...DEFAULT_POLICY.stale_after_days }, quota: { ...DEFAULT_POLICY.quota }, dedup: { ...DEFAULT_POLICY.dedup } }
  if (existsSync(baseFile)) {
    sources.push(baseFile)
    const raw = readJson(baseFile, warnings)
    if (raw !== null) {
      const valid = validatePolicy(raw, warnings)
      if (valid !== null) policy = valid
    }
  }
  const workspaceFile = findWorkspacePolicy(workspace)
  if (workspaceFile !== null) {
    sources.push(workspaceFile)
    const raw = readJson(workspaceFile, warnings)
    if (raw !== null) {
      const valid = validatePolicy(raw, warnings, { fillDefaults: false })
      if (valid !== null) policy = merge(policy, valid)
    }
  }
  for (const warning of warnings) warn(warning)
  return { policy, warnings, sources, configured: sources.length > 0 }
}

/** Относительный POSIX-путь от workspace (для source-фильтра). */
export function relativePath(workspace, path) {
  const rel = relative(resolve(workspace), resolve(path))
  return rel.split(sep).join('/')
}
