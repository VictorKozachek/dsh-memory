/**
 * Релевантность verified-ответа запросу (задача 078).
 *
 * Зачем: L1-инъекция может уже содержать готовый verified-ответ
 * (`kind=answer`), но запрос — парафраз («Сделай минимальный скрипт…» против
 * сохранённого «Напиши простой скрипт…»). Сравнение по префиксу заголовка (077)
 * такой парафраз не ловит, и L2 вызывается заново, хотя ответ уже в контексте.
 *
 * Правило: ответ релевантен, если
 * - заголовок содержит запрос или запрос начинается с заголовка без хвостового
 *   «…» (усечение write-back) — прежнее правило 077; либо
 * - лексическое пересечение основ слов достаточно велико: не меньше 6 общих
 *   основ и не меньше 70% основ запроса найдено в заголовке. Порог выбран по
 *   живым данным: парафраз 1542 даёт 14 общих основ при покрытии 0.74, а
 *   составной запрос с чужим вопросом — 3 общих при 0.6 (не матчится).
 *
 * Функция консервативна: короткие запросы (меньше 6 значимых основ) по смыслу не
 * матчатся — тогда ход идёт в L2/L3, как раньше.
 *
 * @module dsh-memory/answer-match
 */

import { stemVariants, tokenize } from './stemmer.js'

/** Служебные слова, которые не считаются смысловым пересечением. */
const STOPWORDS = new Set([
  // русские
  'который', 'которая', 'которое', 'которые', 'которого', 'которой', 'которым', 'которых',
  'этот', 'эта', 'это', 'эти', 'этого', 'этой', 'этих', 'его', 'её', 'ее', 'их',
  'для', 'как', 'что', 'чтобы', 'если', 'или', 'при', 'без', 'над', 'под', 'про',
  'все', 'весь', 'вся', 'так', 'тоже', 'ещё', 'еще', 'только', 'есть', 'был', 'была',
  'быть', 'можно', 'нужно', 'надо', 'давай', 'вам', 'вас', 'ваш', 'ваша', 'него', 'неё',
  'нее', 'они', 'она', 'оно', 'чем', 'кто', 'где', 'когда', 'уже', 'меня', 'мне',
  // английские (служебные и типовой хвост промптов)
  'the', 'and', 'for', 'with', 'that', 'this', 'these', 'those', 'are', 'you', 'your',
  'from', 'into', 'not', 'but', 'all', 'any', 'can', 'will', 'was', 'were', 'have',
  'has', 'had', 'its', 'our', 'their', 'his', 'her', 'them', 'they', 'who', 'what',
  'when', 'where', 'which', 'how', 'does', 'did', 'use', 'using', 'used', 'only',
  'automatically', 'delivered', 'answer', 'relevant', 'evidence', 'full', 'transcript',
  'tool', 'tools', 'output', 'reasoning', 'last', 'action', 'final', 'receive',
  'parent', 'online', 'still', 'message', 'notice', 'include', 'includes', 'result',
])

/** Порог: сколько значимых основ запроса должно найтись в заголовке. */
export const ANSWER_MATCH_MIN_SHARED = 6

/** Порог: какая доля основ запроса должна найтись в заголовке. */
export const ANSWER_MATCH_MIN_COVERAGE = 0.7

/** Порог: короче этого запрос по смыслу не сравнивается. */
export const ANSWER_MATCH_MIN_QUERY_STEMS = 6

/** Минимальная длина заголовка для сравнения «запрос начинается с заголовка». */
const MIN_TITLE_CHARS = 12

/** Нормализовать текст: регистр, пробелы, trim. */
function normalize(value) {
  return String(value ?? '').toLowerCase().replace(/\s+/gu, ' ').trim()
}

/**
 * Значимые основы текста: без служебных и коротких слов, с вариантами стемминга.
 *
 * @param {unknown} text — текст.
 * @returns {Set<string>} основы.
 */
export function meaningfulStems(text) {
  const stems = new Set()
  for (const word of tokenize(text)) {
    if (word.length < 3) continue
    if (STOPWORDS.has(word)) continue
    for (const stem of stemVariants(word)) stems.add(stem)
  }
  return stems
}

/**
 * Пересечение запроса и заголовка ответа.
 *
 * @param {unknown} query — запрос.
 * @param {unknown} title — заголовок verified-ответа.
 * @returns {{ queryStems: number, titleStems: number, shared: number, coverage: number }} метрики.
 */
export function answerOverlap(query, title) {
  const queryStems = meaningfulStems(query)
  const titleStems = meaningfulStems(title)
  let shared = 0
  for (const stem of queryStems) if (titleStems.has(stem)) shared += 1
  return {
    queryStems: queryStems.size,
    titleStems: titleStems.size,
    shared,
    coverage: queryStems.size === 0 ? 0 : shared / queryStems.size,
  }
}

/**
 * Релевантен ли verified-ответ запросу: точное/префиксное совпадение заголовка
 * (077) или достаточное лексическое пересечение (парафраз, 078).
 *
 * @param {unknown} query — запрос.
 * @param {unknown} title — заголовок ответа.
 * @returns {boolean} true, если ответ можно отдать из L1 вместо L2/L3.
 */
export function isRelevantAnswer(query, title) {
  const q = normalize(query)
  const t = normalize(title)
  if (q === '' || t === '') return false
  if (t.includes(q)) return true
  const trimmed = t.replace(/[.…]+$/u, '').trim()
  if (trimmed.length >= MIN_TITLE_CHARS && q.startsWith(trimmed)) return true
  const { queryStems, shared, coverage } = answerOverlap(q, t)
  return queryStems >= ANSWER_MATCH_MIN_QUERY_STEMS
    && shared >= ANSWER_MATCH_MIN_SHARED
    && coverage >= ANSWER_MATCH_MIN_COVERAGE
}
