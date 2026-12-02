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
export function detectSecrets(text, { highEntropy = true } = {}) {
  const value = String(text ?? '')
  const categories = []
  for (const [name, pattern] of DETECTORS) if (pattern.test(value)) categories.push(name)
  if (highEntropy && !categories.includes('high-entropy') && hasHighEntropyToken(value)) categories.push('high-entropy')
  return categories
}

/** Есть ли в тексте высокоэнтропийный токен. */
function hasHighEntropyToken(text) {
  const value = String(text)
  const pattern = /[A-Za-z0-9+/=]{32,}/g
  let match
  while ((match = pattern.exec(value)) !== null) {
    const token = match[0]
    // SHA/commit/checksum-дайджесты в контексте — не секреты.
    const context = value.slice(Math.max(0, match.index - 16), match.index)
    if (/(?:sha(?:[- ]?1|[- ]?256|[- ]?512)?|digest|checksum|commit)\s*[:=#]?\s*$/iu.test(context)) continue
    if (token === 'abcdefghijklmnopqrstuvwxyz012345') continue
    // Сегмент пути/имени файла — не токен-секрет.
    const before = value[match.index - 1] ?? ''
    const after = value[match.index + token.length] ?? ''
    if (before === '/' || before === '\\' || after === '/' || after === '.') continue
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

/** Быстрый предикат для индексатора. */
export function containsSecret(text) {
  return detectSecrets(text).length > 0
}
