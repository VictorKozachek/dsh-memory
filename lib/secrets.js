/**
 * Общие детекторы секретов для записи и индексатора (задача 057).
 *
 * Возвращаем только категории, никогда — значение секрета. Документация,
 * которая упоминает маркер без реального ключа, не блокируется: PEM — только
 * заголовок в начале строки, ключи — по форме/длине.
 *
 * @module dsh-memory/secrets
 */

/** Код ошибки записи секрета. */
export const MEMORY_SECRET_CODE = 'MEMORY_SECRET'

/** Ошибка попытки записать секрет в память. */
export class MemorySecretError extends Error {
  /**
   * @param {string[]} categories — категории (без значений).
   */
  constructor(categories) {
    super(`dsh-memory: запись отклонена (${MEMORY_SECRET_CODE}); удалите/замаскируйте секрет. Категории: ${categories.join(', ')}`)
    this.name = 'MemorySecretError'
    this.code = MEMORY_SECRET_CODE
    this.categories = [...categories]
  }
}

const DETECTORS = [
  ['pem-private-key', /^[ \t]*-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/m],
  ['github-pat', /(^|[^A-Za-z0-9_])ghp_[A-Za-z0-9]{36,}/],
  ['github-fine-pat', /(^|[^A-Za-z0-9_])github_pat_[A-Za-z0-9_]{20,}/],
  ['gitlab-pat', /(^|[^A-Za-z0-9_])glpat-[A-Za-z0-9_-]{20,}/],
  ['openai-key', /(^|[^A-Za-z0-9_-])sk-[A-Za-z0-9_-]{48,}/],
  ['slack-token', /(^|[^A-Za-z0-9_])xox[baprs]-[A-Za-z0-9-]{10,}/],
  ['aws-access-key', /(^|[^A-Za-z0-9])AKIA[0-9A-Z]{16}(?![0-9A-Z])/],
  ['bearer-token', /\bBearer\s+(?!abcdefghijklmnopqrstuvwxyz012345\b)[A-Za-z0-9._~+/=-]{20,}/i],
  ['password-assignment', /\b(?:password|passwd|pwd)\s*[=:]\s*(?![<{]|example|placeholder|sample|change-?me|your-)[^\s`'"]{6,}/i],
]

/**
 * Найти категории секретов.
 *
 * @param {string} text — проверяемый текст.
 * @returns {string[]} категории без повторов.
 */
export function detectSecrets(text, { highEntropy = true, pathValues = false, refValues = false } = {}) {
  const value = String(text ?? '')
  const categories = []
  for (const [name, pattern] of DETECTORS) if (pattern.test(value)) categories.push(name)
  if (highEntropy && !categories.includes('high-entropy') && hasHighEntropyToken(value, { pathValues, refValues })) categories.push('high-entropy')
  return categories
}

/** Есть ли в тексте высокоэнтропийный токен. */
function hasHighEntropyToken(text, { pathValues = false, refValues = false } = {}) {
  // Policy 2026-12-03: sources.path — путь, generic high-entropy не применяем.
  if (pathValues) return false
  const value = String(text)
  if (refValues && /:\/\//u.test(value)) return false
  const pattern = /[A-Za-z0-9+/=_-]{32,}/g
  let match
  while ((match = pattern.exec(value)) !== null) {
    const token = match[0]
    // SHA/commit/checksum-дайджесты в контексте — не секреты.
    const context = value.slice(Math.max(0, match.index - 16), match.index)
    if (/(?:sha(?:[- ]?1|[- ]?256|[- ]?512)?|digest|checksum|commit)\s*[:=#]?\s*$/iu.test(context)) continue
    if (token === 'abcdefghijklmnopqrstuvwxyz012345') continue
    if (pathValues) continue
    if (!refValues) {
      if (isPathLikeToken(token)) continue
      // Путь/файл: расширение в исходном тексте сразу после токена.
      const after = value.slice(match.index + token.length)
      if (/^(?:\.[A-Za-z0-9]{1,8}){1,3}(?:$|[?#\s])/u.test(after)) continue
    }
    if (!refValues && token.includes('/')) {
      if (token.replace(/=+$/u, '').includes('=')) continue
      const segments = token.split('/')
      if (Math.max(...segments.map((segment) => segment.length)) < 20) continue
      if (segments.every((segment) => /^[a-z][a-z0-9_]*$/u.test(segment))) continue
      if (segments.some((segment) => /^[a-z][a-z0-9]*-[a-z0-9-]+$/u.test(segment))) continue
    }
    if (!/[A-Za-z]/.test(token) || !/[0-9]/.test(token)) continue
    const counts = new Map()
    for (const char of token) counts.set(char, (counts.get(char) ?? 0) + 1)
    let entropy = 0
    for (const count of counts.values()) {
      const p = count / token.length
      entropy -= p * Math.log2(p)
    }
    if (entropy >= 4.0) return true
  }
  return false
}

/** Похож ли токен на путь/URL (не секрет). */
function isPathLikeToken(token) {
  if (token.includes('://')) return true
  if (token.startsWith('/') || token.startsWith('./') || token.startsWith('../')) return true
  if (/^(?:session-|apply\/)[0-9a-f-]{24,}$/iu.test(token)) return true
  if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/iu.test(token)) return true
  if (/^(?:docs|src|test|tests|worktrees|node_modules|bench|\.kanban|apply|Users|home|tmp|var|opt|private)\//u.test(token)) return true
  if (/\.(?:md|markdown|js|mjs|cjs|ts|tsx|json|ya?ml|toml|txt|lock|png|jpe?g|svg|pdf)(?:$|[?#])/iu.test(token)) return true
  return false
}

/** Быстрый предикат для индексатора. */
export function containsSecret(text) {
  return detectSecrets(text).length > 0
}
