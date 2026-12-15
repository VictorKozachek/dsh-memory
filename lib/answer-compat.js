/**
 * Answer-compat (задача 090): отвечает ли verified-кандидат на вопрос, а не
 * только «тематически близок»?
 *
 * Live-факт: на диагностический вопрос «а не гастрит ли если есть тошнота и
 * понос?» semantic-L1 отдал entry 2114 «назови симптомы гастрита» — голый
 * список симптомов без диареи и без ответа «да/нет/возможно». Trust-режим
 * 089 означает «доверять сохранённому факту», а не «этот факт отвечает на
 * любой связанный вопрос».
 *
 * Проверка:
 * - тип вопроса: `list` («какие симптомы…», «перечисли…»), `diagnostic` /
 *   `yes-no` («не … ли», «может ли…»), `comparison` («чем отличается…»),
 *   `definition`, `procedural`, `factual`;
 * - ключевые сущности вопроса (с синонимами: понос ≈ диарея ≈ жидкий стул);
 *   для list — покрытие ≥ половины, для diagnostic/yes-no/comparison — все;
 * - голый список симптомов не является ответом на диагностический/да-нет
 *   вопрос; для high-risk (медицина/право/…) diagnostic/yes-no обязателен
 *   вердикт/дифференциальный ответ («возможно», «это не диагноз», «нужен
 *   врач», «нет», «да»…), а не только перечисление.
 *
 * Кандидат, не прошедший проверку, не становится L1-ответом: ход идёт в L2
 * (с кандидатом/инъекцией), trust-хранение 089 при этом не отключается.
 * Для factual/definition/procedural проверка не ужесточается (числа/оператор
 * — 080/081/088, тематическая защита — guard 086).
 *
 * @module dsh-memory/answer-compat
 */
import { classifyRisk } from './consolidation.js'
import { STOPWORDS } from './retrieval-guard.js'
import { stemWord, tokenize } from './stemmer.js'

/** Служебные/вопросительные слова, не являющиеся ключевыми сущностями. */
const META_WORDS = Object.freeze([
  'симптом', 'симптомы', 'признак', 'признаки', 'назови', 'назовите', 'перечисли', 'перечислите',
  'список', 'списком', 'пример', 'примеры', 'бывает', 'бывают', 'может', 'быть', 'является',
  'похоже', 'возможно', 'вероятно', 'лечить', 'лечение', 'лечении', 'делать', 'сделать',
  'означает', 'значит', 'отличается', 'отличать', 'отличие', 'разница', 'разницу', 'сравни',
  'сравните', 'сравнение', 'лучше', 'хуже', 'нужно', 'нужен', 'стоит', 'следует',
])

/** Служебные/вопросительные слова (точная форма токена). */
const META_TOKENS = new Set(['можно', 'нужно', 'нужен', 'нужна', 'стоит', 'следует', 'правда', 'верно', 'правильно', 'важно', 'интересно', 'бывает', 'бывают', 'может', 'быть', 'является', 'похоже', 'возможно', 'вероятно', 'назови', 'назовите', 'перечисли', 'перечислите', 'список', 'списком', 'симптом', 'симптомы', 'признак', 'признаки', 'пример', 'примеры', 'отличается', 'отличаются', 'отличие', 'разница', 'разницу', 'сравни', 'сравните', 'сравнение', 'лучше', 'хуже', 'лечить', 'лечение', 'лечении', 'делать', 'сделать', 'означает', 'значит'])

/** Канонические основы служебных слов. */
const META_STEMS = new Set(META_WORDS.map((word) => stemWord(word)))

/** Синонимы ключевых сущностей (канонический id + основы + фраза). */
const SYNONYM_GROUPS = Object.freeze([
  {
    id: 'diarrhea',
    stems: ['понос', 'диаре'],
    phrase: /(?:понос|диаре|жидк\p{L}*\s+стул)/iu,
    words: ['понос', 'поноса', 'поносом', 'поносе', 'поносы', 'диарея', 'диареи', 'диарею', 'диареей', 'диарее', 'жидкий', 'жидкого', 'жидким', 'стул', 'стула', 'стулом'],
  },
])

/**
 * Ключевые сущности текста: основы значимых токенов без служебных/
 * вопросительных слов, с канонизацией синонимов (понос/диарея/жидкий стул →
 * diarrhea). Один канонический стем на токен (stemWord, без loose-вариантов).
 *
 * @param {unknown} text — текст.
 * @returns {Set<string>} канонические сущности.
 */
export function extractEntities(text) {
  const value = String(text ?? '')
  const entities = new Set()
  for (const token of tokenize(value)) {
    if (token.length < 3) continue
    if (STOPWORDS.has(token) || META_TOKENS.has(token)) continue
    if (/^\d+$/u.test(token)) continue
    const stem = stemWord(token)
    if (stem === '' || META_STEMS.has(stem)) continue
    // Синонимы: понос/диарея (в любых формах) → общий id.
    if (/^(?:понос|диаре)/u.test(token)) {
      entities.add('diarrhea')
      continue
    }
    entities.add(stem)
  }
  for (const group of SYNONYM_GROUPS) {
    if (!group.phrase.test(value)) continue
    for (const word of group.words) entities.delete(stemWord(word))
    entities.add(group.id)
  }
  return entities
}

/** Совпадают ли сущности (стем равен или общий префикс ≥5 — формы глаголов). */
function entityMatches(left, right) {
  if (left === right) return true
  return left.length >= 5 && right.length >= 5 && left.slice(0, 5) === right.slice(0, 5)
}

/**
 * Тип вопроса: list / diagnostic / yes-no / comparison / definition /
 * procedural / factual.
 *
 * @param {unknown} query — вопрос пользователя.
 * @returns {'list' | 'diagnostic' | 'yes-no' | 'comparison' | 'definition' | 'procedural' | 'factual'} тип.
 */
export function classifyQuestionKind(query) {
  const text = String(query ?? '').trim().toLowerCase()
  if (text === '') return 'factual'
  // «какие симптомы…», «перечисли…», «назови…», «список…».
  if (/(?:^|[^\p{L}])(?:перечисли|перечислите|назови|назовите|список|списком)(?=\s|$|[?!.,:;])/u.test(text)
    || /(?:^|[^\p{L}])(?:какие|каковы)\s+\p{L}/u.test(text)) {
    return 'list'
  }
  // «не … ли», «может ли…», «похоже ли…» — да/нет; диагностика, если тема
  // медицинская/правовая/high-risk или речь о симптомах/болезни/диагнозе.
  if (/(?:^|[^\p{L}])не\s+\p{L}[^,?]{0,80}?\s+ли(?=\s|$|[?!.,;:])/u.test(text)
    || /(?:^|[^\p{L}])(?:может\s+ли|может\s+быть|возможно\s+ли|похоже\s+ли|является\s+ли|верно\s+ли|правда\s+ли|бывает\s+ли|стоит\s+ли|нужно\s+ли|можно\s+ли|это\s+не)(?=\s|$|[?!.,;:])/u.test(text)) {
    const risk = classifyRisk(text)
    const symptomish = /(?:болезн|гастрит|диагноз|симптом|тошнот|рвот|понос|диаре|температур|аппетит|живот|врач|лекарств|дозировк|таблетк|анализ|аллерг|инфекц|вирус|беремен|боль)/u.test(text)
    return risk.level === 'high' || symptomish ? 'diagnostic' : 'yes-no'
  }
  if (/(?:чем\s+отлича|в\s+ч[её]м\s+разниц|разница\s+между|отличается|отличаются|сравн(?:и|ите|ение)|лучше\b.*\bили\b)/u.test(text)) {
    return 'comparison'
  }
  if (/(?:что\s+такое|кто\s+такой|кто\s+такая|что\s+значит|определени)/u.test(text)) return 'definition'
  if (/(?:^|[^\p{L}])(?:как|напиши|сделай|создай|почини|приготовь|настрой|установи|нарисуй|покажи)(?=\s|$|[?!.,:;])/u.test(text)) {
    return 'procedural'
  }
  return 'factual'
}

/** Есть ли в ответе вердикт/диагностический вывод, а не только перечисление. */
function hasAnswerCue(text) {
  return /(?:^|[^\p{L}])(?:да|нет|возможно|вероятно|скорее|может\s+быть|похоже|не\s+обязательно|это\s+не|не\s+является|является|указывает|свидетельствует|диагноз|диагностик|нужно|нужен|следует|рекомендуется|стоит|не\s+стоит|обрати(?:ться|тесь)|нельзя|можно|правда|неправда|исключ\p{L}*|подтвержд\p{L}*|опроверг\p{L}*|но\s+это|однако)(?:[^\p{L}]|$)/iu.test(String(text ?? ''))
}

/** Похож ли ответ на голое перечисление (список через запятую/точку с запятой). */
function isListLike(text) {
  const value = String(text ?? '').trim()
  if (value === '') return false
  const parts = value.split(/[,;•\n]+/u).map((part) => part.trim()).filter((part) => part.length >= 2)
  return parts.length >= 2
}

/**
 * Проверить совместимость кандидата с вопросом (090).
 *
 * @param {{ query: string, title?: string, text?: string }} input — вопрос и кандидат (заголовок+текст ответа).
 * @returns {{ compatible: boolean, kind: string, risk: 'high' | 'low', reason: string | null, missing: string[], entities: string[], candidateEntities: string[] }} результат.
 */
export function answerCompatibility({ query, title = '', text = '' }) {
  const question = String(query ?? '')
  const answerTitle = String(title ?? '')
  const answerText = String(text ?? '')
  const kind = classifyQuestionKind(question)
  const risk = classifyRisk(`${question}\n${answerTitle}\n${answerText}`)
  const entities = [...extractEntities(question)]
  const candidateText = `${answerTitle}\n${answerText}`
  const candidateEntities = extractEntities(candidateText)
  const missing = entities.filter((entity) => ![...candidateEntities].some((candidate) => entityMatches(entity, candidate)))
  const result = { compatible: true, kind, risk: risk.level, reason: null, missing, entities, candidateEntities: [...candidateEntities] }

  if (kind === 'factual' || kind === 'definition' || kind === 'procedural') return result

  if (kind === 'list') {
    if (!isListLike(answerText)) {
      return { ...result, compatible: false, reason: 'not-a-list-answer' }
    }
    // Голый список про другое заболевание/тему не подходит: хотя бы половина
    // ключевых сущностей вопроса должна быть в кандидате.
    if (entities.length > 0 && missing.length > entities.length / 2) {
      return { ...result, compatible: false, reason: 'list-about-another-topic' }
    }
    return result
  }

  if (kind === 'comparison') {
    if (entities.length > 0 && missing.length > 0) {
      return { ...result, compatible: false, reason: 'comparison-entity-missing' }
    }
    return result
  }

  // diagnostic / yes-no
  if (missing.length > 0) {
    return { ...result, compatible: false, reason: 'missing-entity' }
  }
  const cue = hasAnswerCue(answerText)
  const listLike = isListLike(answerText)
  if (risk.level === 'high') {
    // High-risk: голый список симптомов (и вообще ответ без вердикта) не
    // является ответом на диагностический/да-нет вопрос.
    if (!cue) return { ...result, compatible: false, reason: listLike ? 'list-answer-for-question' : 'no-answer-cue' }
    return result
  }
  if (listLike && !cue) return { ...result, compatible: false, reason: 'list-answer-for-question' }
  return result
}
