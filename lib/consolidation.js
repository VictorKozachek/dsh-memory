/**
 * Авто-консолидация памяти (задача 089): разделить «запомнить» и «доверять».
 *
 * Write-back L2/L3 по-прежнему пишет `draft` с провенансом (cascade:L2/L3).
 * Консолидация автоматически повышает `draft` → `verified` только по правилам,
 * которые не подменяют ручное доверие, а фиксируют его источник:
 *
 * - **явное «запомни/подтверждаю»** пользователя в ходе → `verified_by: human`
 *   (человек подтвердил, можно без источника — ручное исключение verify);
 * - **source-backed**: у draft есть trusted-источник — ссылка на verified-запись
 *   вики (`entry:<id>`), либо source_path/source_ref, совпадающий с
 *   verified-записью (документ из verified-wiki); работает и для high-risk;
 * - **консенсус**: тот же ответ независимо записан другим слоем каскада
 *   (`cascade:L2` ↔ `cascade:L3`, не тот же L2) и домен low-risk;
 * - **trust-режим владельца** (`consolidation.trust_l3` / `trust_l2`, по
 *   умолчанию false): ответ L3/L2 автоматически verified без кнопок, включая
 *   high-risk, `verified_by: model:l3`/`model:l2` (только через
 *   `verifyMemory(..., { allowModelTrust: true })`; memory_verify такие метки
 *   по-прежнему не принимает). Safe default — флаги выключены.
 *
 * Конфликт с verified проверяется ДО всех правил (в т.ч. trust): уже
 * проверенный ответ не перетирается молча, новый остаётся draft. Всё
 * остальное остаётся `draft` (L1 его не видит): unverified L2/L3,
 * high-risk (медицина/право/финансы/безопасность/персональные данные) без
 * источника/человека, консолидация выключена. Конфликт с существующим
 * verified-ответом на тот же вопрос (другой текст) не промоутится никогда —
 * даже с источником (ложный/противоречащий факт не закрепляется).
 *
 * Каждое решение пишется в `metrics` событием `consolidation` (аудит: причина,
 * правило, кто подтвердил, риск, версия, TTL, trusted-источники). Откат:
 * `demoteMemory` (verified → draft) и существующий `memory_invalidate`
 * (по источнику → stale).
 *
 * @module dsh-memory/consolidation
 */
import { sameArithmetic, numberSet } from './numbers.js'
import { CLASS_TTL_DAYS, ttlDaysFor } from './ttl.js'
import { verifyMemory } from './verify.js'

/** Домены высокого риска: сами по себе (без источника/человека) не verified. */
const HIGH_RISK_RULES = Object.freeze([
  {
    domain: 'medicine',
    pattern: /(?:медицин|здоров|болезн|симптом|диагноз|лечени|лекарств|дозировк|таблетк|инфекц|вирус|бактери|врач|терап|операци|гастрит|аллерг|беремен|вакцин|анализ крови|больнич|клиник)/iu,
  },
  {
    domain: 'law',
    pattern: /(?:стать[яиюей]|уголовн|юридич|закон(?:а|ы|ов|ом|е|у)?(?!\p{L})|суд(?:а|е|ом|ы)?(?!\p{L})|иск(?:а|ом|и)?(?!\p{L})|договор|штраф|наказани|прокурат|адвокат|наследств|дтп)/iu,
  },
  {
    domain: 'finance',
    pattern: /(?:налог|кредит|ипотек|инвестиц|облигац|акци[яий]|банковск|вклад|страхован|пенси[яи]|зарплат|курс валют|доллар|евро)/iu,
  },
  {
    domain: 'security',
    pattern: /(?:парол|уязвимост|взлом|шифрован|фишинг|вредонос|ddos|api[-_ ]?key|приватн(?:ый|ого) ключ|секретн(?:ый|ого) ключ|ssh|sudo|доступ к серверу)/iu,
  },
  {
    domain: 'personal',
    pattern: /(?:паспорт|снилс|персональн(?:ые|ых) данн|адрес проживан|номер телефона|дата рожден|почтовый адрес|e-?mail|\bинн\b)/iu,
  },
])

/** Правило подтверждения, принятое в консолидации. */
const RULES = Object.freeze({
  explicit: 'explicit-remember',
  source: 'source-backed',
  consensus: 'consensus',
  trustL3: 'trust-l3',
  trustL2: 'trust-l2',
})

/** Служебный ref синтетического источника write-back (не trusted). */
const SYNTHETIC_REF = /^(?:cascade|shared):/iu

/** Перед каким пользовательским запросом стоит явное «запомни/подтверждаю». */
const EXPLICIT_REMEMBER = /(?:^|[\s,.:;!?—–-])(запомни(?:те)?|запомнить|подтверждаю|подтверждаю\s+запомни|сохрани(?:те)?\s+в\s+память|запиши(?:те)?\s+в\s+память|внеси(?:те)?\s+в\s+память|remember(?:\s+this)?)(?=$|[\s,.:;!?])/iu

/**
 * Классифицировать риск знания по тексту (заголовок + ответ).
 *
 * @param {unknown} text — текст записи.
 * @returns {{ level: 'high' | 'low', domains: string[] }} уровень и домены риска.
 */
export function classifyRisk(text) {
  const value = String(text ?? '')
  const domains = []
  for (const rule of HIGH_RISK_RULES) {
    if (rule.pattern.test(value) && !domains.includes(rule.domain)) domains.push(rule.domain)
  }
  return { level: domains.length > 0 ? 'high' : 'low', domains }
}

/**
 * Явное пользовательское «запомни/подтверждаю» в сообщении хода.
 *
 * @param {unknown} text — сообщение пользователя.
 * @returns {boolean} true, если это явное подтверждение/просьба запомнить.
 */
export function explicitRememberRequest(text) {
  const value = String(text ?? '')
  if (value.trim() === '') return false
  // «не запомни» — не подтверждение.
  if (/(?:^|\s)не\s+(?:запомни|запоминай)/iu.test(value)) return false
  return EXPLICIT_REMEMBER.test(value)
}

/** Нормализовать заголовок для сравнения конфликтов. */
function normalizeTitle(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/ё/gu, 'е')
    .replace(/\s+/gu, ' ')
    .replace(/[?!.…]+$/u, '')
}

/** Нормализовать текст ответа для сравнения «тот же ответ». */
function normalizeText(value) {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/gu, ' ')
}

/**
 * Провенанс из L1-инъекции: ссылки `entry:<id>` на verified-записи, которые
 * реально попали в контекст хода. Используется write-back host L3, чтобы
 * source-backed ответ наследовал проверяемый источник.
 *
 * @param {import('./store.js').MemoryStore} store — локальное хранилище.
 * @param {Array<Record<string, unknown>>} sources — `result.sources` инъекции.
 * @returns {Array<{ ref: string }>} список провенанса (без синтетических).
 */
export function provenanceFromInjection(store, sources) {
  const out = []
  const seen = new Set()
  for (const source of Array.isArray(sources) ? sources : []) {
    if (source?.scope === 'shared') continue
    const id = Number(source?.entry_id)
    if (!Number.isSafeInteger(id) || id < 1 || seen.has(id)) continue
    let entry = null
    try {
      entry = typeof store?.getEntry === 'function' ? store.getEntry(id) : null
    } catch {
      entry = null
    }
    if (entry === null || entry === undefined) continue
    if (entry.status !== 'verified' || entry.author === 'indexer') continue
    // entry_id из shared/local может совпасть — сверяем источник и kind, как
    // findInjectedVerifiedAnswer (078).
    if ((source?.source_path ?? null) !== (entry.source_path ?? null)
      || (source?.source_ref ?? null) !== (entry.source_ref ?? null)
      || (source?.kind !== undefined && source.kind !== null && source.kind !== entry.kind)) continue
    seen.add(id)
    out.push({ ref: `entry:${id}` })
  }
  return out
}

/** Все источники записи (основные колонки + entry_sources). */
function collectSources(store, entry) {
  const list = []
  if (typeof entry.source_path === 'string' && entry.source_path.trim() !== '') list.push({ path: entry.source_path.trim() })
  if (typeof entry.source_ref === 'string' && entry.source_ref.trim() !== '') list.push({ ref: entry.source_ref.trim() })
  for (const source of store.listEntrySources(entry.id)) {
    if (typeof source.path === 'string' && source.path.trim() !== '') list.push({ path: source.path.trim() })
    if (typeof source.ref === 'string' && source.ref.trim() !== '') list.push({ ref: source.ref.trim() })
  }
  return list
}

/** Есть ли verified-запись (не indexer) с таким source_path, кроме самой записи. */
function isTrustedPath(store, path, entryId) {
  if (typeof store.listEntriesBySource !== 'function') return false
  try {
    return store.listEntriesBySource(path).some((candidate) => candidate.status === 'verified'
      && candidate.author !== 'indexer' && Number(candidate.id) !== entryId)
  } catch {
    return false
  }
}

/** Есть ли verified-запись с таким source_ref, кроме самой записи. */
function isTrustedRef(store, ref, entryId) {
  if (isTrustedPath(store, ref, entryId)) return true
  if (typeof store.listVerifiedKnowledge !== 'function') return false
  try {
    return store.listVerifiedKnowledge({ limit: 2000 }).some((candidate) => candidate.source_ref === ref
      && Number(candidate.id) !== entryId)
  } catch {
    return false
  }
}

/**
 * Trusted-источники записи: `entry:<id>` на verified-запись, либо
 * source_path/source_ref, совпадающий с verified-записью вики. Синтетические
 * `cascade:L2`/`cascade:L3` trusted не считаются.
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @param {Record<string, unknown>} entry — запись.
 * @returns {Array<{ path?: string, ref?: string }>} trusted-источники.
 */
export function trustedSources(store, entry) {
  const trusted = []
  const seen = new Set()
  const add = (source) => {
    const key = JSON.stringify(source)
    if (seen.has(key)) return
    seen.add(key)
    trusted.push(source)
  }
  for (const source of collectSources(store, entry)) {
    const ref = typeof source.ref === 'string' ? source.ref : ''
    if (ref !== '' && SYNTHETIC_REF.test(ref)) continue
    if (typeof source.path === 'string' && source.path !== '') {
      if (isTrustedPath(store, source.path, entry.id)) add({ path: source.path })
      continue
    }
    if (ref === '') continue
    const entryRef = /^entry:(\d+)$/iu.exec(ref)
    if (entryRef !== null) {
      const id = Number(entryRef[1])
      let candidate = null
      try {
        candidate = store.getEntry(id)
      } catch {
        candidate = null
      }
      if (candidate !== null && candidate !== undefined && candidate.status === 'verified'
        && candidate.author !== 'indexer' && Number(candidate.id) !== Number(entry.id)) {
        add({ ref })
      }
      continue
    }
    if (isTrustedRef(store, ref, entry.id)) add({ ref })
  }
  return trusted
}

/**
 * Конфликт с существующим verified-ответом: тот же вопрос (тот же заголовок или
 * те же числа+оператор, 088), но другой текст ответа. Тот же ответ — не
 * конфликт (это подтверждение).
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @param {Record<string, unknown>} entry — draft.
 * @returns {Record<string, unknown> | null} конфликтующая verified-запись или null.
 */
export function findConflict(store, entry) {
  if (typeof store.listVerifiedKnowledge !== 'function') return null
  const title = normalizeTitle(entry.title)
  const text = normalizeText(entry.text)
  const candidates = store.listVerifiedKnowledge({ limit: 2000 })
  for (const candidate of candidates) {
    if (Number(candidate.id) === Number(entry.id)) continue
    if (candidate.status !== 'verified' || candidate.author === 'indexer') continue
    if (candidate.kind !== entry.kind) continue
    const sameTitle = title !== '' && normalizeTitle(candidate.title) === title
    const sameArithmeticQuestion = entry.kind === 'answer'
      && numberSet(entry.title).size > 0
      && candidate.title !== entry.title
      && sameArithmetic(entry.title, candidate.title)
    if (!sameTitle && !sameArithmeticQuestion) continue
    if (normalizeText(candidate.text) === text) continue
    return candidate
  }
  return null
}

/** TTL записи в днях для аудита (null — бессрочно). */
function ttlDaysForEntry(entry, retention) {
  const cardsDays = Number.isFinite(Number(retention?.cards_days)) && Number(retention.cards_days) > 0
    ? Number(retention.cards_days)
    : CLASS_TTL_DAYS.cards
  if (entry.class === 'cards') return cardsDays
  if (entry.class === 'facts') return CLASS_TTL_DAYS.facts
  if (entry.class === 'decisions') return null
  const days = ttlDaysFor(entry.kind)
  return Number.isFinite(days) ? days : null
}

/** Консенсус: запись уже подтверждена другим слоем каскада (не тем же L2). */
function isConsensus(entry, layer) {
  if (typeof layer !== 'string' || layer === '') return false
  const match = /^cascade:(L2|L3)$/u.exec(String(entry.author ?? ''))
  return match !== null && match[1] !== layer
}

/** Записать аудит-событие консолидации, не ломая ход. */
function recordAudit(store, payload) {
  try {
    if (typeof store.recordMetric === 'function') store.recordMetric('consolidation', payload)
  } catch {
    // аудит не должен ломать консолидацию
  }
}

/**
 * Попытаться автоматически сконсолидировать draft-запись (089).
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @param {object} input — параметры.
 * @param {number} input.entryId — id записи.
 * @param {'L2' | 'L3' | null} [input.layer] — слой, который сейчас записал ответ (для консенсуса).
 * @param {boolean} [input.explicitRemember] — в ходе было явное «запомни/подтверждаю».
 * @param {object} [input.config] — секция `consolidation` конфига.
 * @param {object} [input.retention] — секция `retention` (TTL для аудита).
 * @param {() => number} [input.now] — часы.
 * @returns {{ id: number, decision: 'verified' | 'draft' | 'rejected' | 'skipped' | 'already-verified', rule: string, status: string, reason?: string, risk?: string, risk_domains?: string[], verified_by?: string, conflictId?: number }} результат.
 */
export function consolidateMemory(store, { entryId, layer = null, explicitRemember = false, config = null, retention = null, now = () => Date.now() } = {}) {
  if (!store || typeof store.getEntry !== 'function' || typeof store.updateEntry !== 'function') {
    throw new TypeError('dsh-memory: consolidateMemory нужен открытый store (см. lib/store.js)')
  }
  const id = Number(entryId)
  if (!Number.isSafeInteger(id) || id < 1) throw new TypeError('dsh-memory: entryId должен быть целым ≥ 1')
  const settings = {
    enabled: true,
    explicit_remember: true,
    source_backed: true,
    consensus: true,
    trust_l3: false,
    trust_l2: false,
    ...(config ?? {}),
  }
  const entry = store.getEntry(id)
  if (entry === null || entry === undefined) return { id, decision: 'skipped', rule: 'none', status: 'missing', reason: 'not-found' }
  if (entry.author === 'indexer') return { id, decision: 'skipped', rule: 'none', status: entry.status ?? 'unknown', reason: 'indexer' }
  if (entry.status === 'verified') return { id, decision: 'already-verified', rule: 'none', status: 'verified' }
  if (entry.status !== 'draft') return { id, decision: 'skipped', rule: 'none', status: entry.status ?? 'unknown', reason: 'not-draft' }

  const risk = classifyRisk(`${entry.title}\n${entry.text}`)
  const trusted = trustedSources(store, entry)
  const version = Number(entry.version ?? 1)
  const baseAudit = {
    id,
    version,
    author: entry.author ?? null,
    layer: typeof layer === 'string' ? layer : null,
    risk: risk.level,
    risk_domains: risk.domains,
    ttl_days: ttlDaysForEntry(entry, retention),
    sources_trusted: trusted.length,
  }
  const audit = (decision, rule, extra = {}) => recordAudit(store, {
    ...baseAudit,
    decision,
    rule,
    reason: extra.reason ?? null,
    verified_by: extra.verifiedBy ?? null,
    conflict_id: extra.conflictId ?? null,
  })

  if (settings.enabled === false) {
    audit('draft', 'disabled', { reason: 'consolidation-disabled' })
    return { id, decision: 'draft', rule: 'none', status: 'draft', reason: 'consolidation-disabled', risk: risk.level, risk_domains: risk.domains }
  }
  const conflict = findConflict(store, entry)
  if (conflict !== null) {
    audit('rejected', 'conflict', { reason: `conflict:${conflict.id}`, conflictId: conflict.id })
    return { id, decision: 'rejected', rule: 'conflict', status: 'draft', reason: `conflict:${conflict.id}`, risk: risk.level, risk_domains: risk.domains, conflictId: Number(conflict.id) }
  }

  let rule = null
  let verifiedBy = null
  const trustRule = layer === 'L3' && settings.trust_l3 === true
    ? RULES.trustL3
    : layer === 'L2' && settings.trust_l2 === true
      ? RULES.trustL2
      : null
  if (explicitRemember === true && settings.explicit_remember !== false) {
    rule = RULES.explicit
    verifiedBy = 'human'
  } else if (trustRule === RULES.trustL3) {
    rule = RULES.trustL3
    verifiedBy = 'model:l3'
  } else if (trustRule === RULES.trustL2) {
    rule = RULES.trustL2
    verifiedBy = 'model:l2'
  } else if (trusted.length > 0 && settings.source_backed !== false) {
    rule = RULES.source
    verifiedBy = 'verifier:consolidation:source-backed'
  } else if (settings.consensus !== false && risk.level === 'low' && isConsensus(entry, layer)) {
    rule = RULES.consensus
    verifiedBy = 'verifier:consolidation:consensus'
  }
  if (rule === null) {
    const reason = risk.level === 'high' ? 'high-risk-unsourced' : (trusted.length === 0 ? 'no-trusted-source' : 'rule-disabled')
    audit('draft', 'none', { reason })
    return { id, decision: 'draft', rule: 'none', status: 'draft', reason, risk: risk.level, risk_domains: risk.domains }
  }

  try {
    // Явное «запомни» — human-исключение verify (можно без источника);
    // остальные авто-правила требуют провенанс (он есть: trusted-источник или
    // синтетический cascade-источник write-back).
    verifyMemory(
      store,
      { id, verified_by: verifiedBy },
      {
        requireSource: rule !== RULES.explicit,
        now,
        allowModelTrust: rule === RULES.trustL3 || rule === RULES.trustL2,
      },
    )
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    audit('rejected', rule, { reason: reason.slice(0, 200), verifiedBy })
    return { id, decision: 'rejected', rule, status: 'draft', reason, risk: risk.level, risk_domains: risk.domains }
  }
  audit('verified', rule, { verifiedBy })
  return { id, decision: 'verified', rule, status: 'verified', verified_by: verifiedBy, risk: risk.level, risk_domains: risk.domains }
}

/**
 * Понизить verified-запись обратно в draft (откат авто- или ручной
 * верификации, 089). Запись сразу перестаёт быть L1-ответом; аудит — событие
 * `consolidation` с decision `demoted`.
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @param {object} input — параметры.
 * @param {number} input.id — id записи.
 * @param {string} [input.reason] — причина отката.
 * @param {string} [input.by] — кто понизил (human/reviewer:…/verifier:…/tester:…).
 * @param {() => number} [input.now] — часы.
 * @returns {{ id: number, status: 'draft' }} результат.
 */
export function demoteMemory(store, { id, reason = '', by = 'human', now = () => Date.now() } = {}) {
  if (!store || typeof store.getEntry !== 'function' || typeof store.updateEntry !== 'function') {
    throw new TypeError('dsh-memory: demoteMemory нужен открытый store (см. lib/store.js)')
  }
  if (!Number.isSafeInteger(id) || id < 1) throw new TypeError('dsh-memory: id записи должен быть целым ≥ 1')
  const demotedBy = typeof by === 'string' ? by.trim() : ''
  if (!/^(?:human|reviewer|verifier|tester)(?:[-:].+)?$/iu.test(demotedBy)) {
    throw new TypeError('dsh-memory: demote: by должен быть human, reviewer:…, verifier:… или tester:…')
  }
  const entry = store.getEntry(id)
  if (entry === null || entry === undefined) throw new Error(`dsh-memory: запись ${id} не найдена в namespace "${store.namespace}"`)
  if (entry.author === 'indexer') throw new Error(`dsh-memory: запись ${id} — чанк индексатора, понижать нечего`)
  if (entry.status === 'draft') return { id, status: 'draft' }
  if (entry.status !== 'verified') throw new Error(`dsh-memory: запись ${id} в статусе "${entry.status}" — понизить можно только verified`)
  const updatedAt = now()
  const updated = store.updateEntry(id, { status: 'draft', updatedAt })
  if (updated === null) throw new Error(`dsh-memory: не удалось понизить запись ${id}`)
  recordAudit(store, {
    id,
    decision: 'demoted',
    rule: 'demote',
    reason: String(reason ?? '').trim().slice(0, 200) || null,
    by: demotedBy,
    author: entry.author ?? null,
    version: Number(entry.version ?? 1),
    ttl_days: ttlDaysForEntry(entry, null),
  })
  return { id, status: 'draft' }
}
