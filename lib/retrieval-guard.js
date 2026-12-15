/**
 * Retrieval-guard: лёгкий бинарный классификатор «этот verified-ответ
 * действительно отвечает на вопрос?» для semantic-L1 (задача 086).
 *
 * Обучение — `scripts/train-retrieval-guard.mjs` (логистическая регрессия на
 * признаках: косинус semantic-канала + лексическое перекрытие + числа + признак
 * кодового ответа). Здесь — только инференс без зависимостей и без сети:
 * веса модели лежат ВНЕ репозитория (`~/.dsh/memory/models/retrieval-guard/`),
 * в репозитории — только код и тестовые фикстуры.
 *
 * Guard применяется в 082 к semantic-кандидату ПОСЛЕ проверок verified/TTL/
 * чисел и ДО отдачи L1-ответа: если guard не пропустил — кандидат не
 * становится молчаливым L1-ответом (ход идёт в L2 с кандидатом). Дефолты 082
 * не меняются: `cascade.semantic_answers` по-прежнему false; guard включается
 * только вместе с ним и настроенным путём к модели.
 *
 * @module dsh-memory/retrieval-guard
 */
import { numberSet, operatorSignature, sameNumberSet } from './numbers.js'
import { stemVariants, tokenize } from './stemmer.js'

/** Порядок признаков guard (одинаков в обучении и инференсе). */
export const GUARD_FEATURE_NAMES = Object.freeze([
  'score', // косинус semantic-канала (query ↔ title+text)
  'lex_query_title', // доля значимых основ запроса, найденных в заголовке
  'lex_query_text', // доля значимых основ запроса, найденных в тексте
  'lex_title_query', // доля значимых основ заголовка, найденных в запросе
  'lex_jaccard', // жаккар основ запроса и заголовка
  'num_query', // в запросе есть числа (0/1)
  'num_match', // множество чисел запроса совпадает с заголовком (0/1)
  'num_overlap', // доля чисел запроса, найденных в заголовке
  'answer_code', // ответ похож на код/процедуру (0/1)
  'title_query_exact', // заголовок совпадает с запросом (0/1)
  'query_len', // длина запроса (символы)
  'title_len', // длина заголовка (символы)
  'num_operator_query', // 088: в запросе распознан арифметический оператор (0/1)
  'num_operator_match', // 088: сигнатуры операций запроса и заголовка совпадают (0/1)
  'num_operator_conflict', // 088: операции есть с обеих сторон и различаются (0/1)
])

/** Имя признака → канонический индекс (модели могут быть на подмножестве). */
const GUARD_FEATURE_INDEX = new Map(GUARD_FEATURE_NAMES.map((name, index) => [name, index]))

/** Служебные слова, не считающиеся znacимыми основами (нужны и answer-compat 090). */
export const STOPWORDS = new Set([
  'а', 'без', 'бы', 'в', 'во', 'вот', 'все', 'всё', 'вы', 'где', 'да', 'даже', 'для', 'до', 'его', 'ей',
  'ему', 'если', 'есть', 'ещё', 'еще', 'же', 'за', 'зачем', 'и', 'из', 'или', 'им', 'их', 'к', 'как',
  'какая', 'какие', 'каким', 'каких', 'какое', 'какой', 'какую', 'кем', 'когда', 'кого', 'кому', 'кто',
  'куда', 'ли', 'мне', 'мы', 'на', 'над', 'надо', 'наш', 'не', 'него', 'нее', 'нее', 'нет', 'ни', 'но',
  'ну', 'нужен', 'нужна', 'нужно', 'о', 'об', 'он', 'она', 'они', 'оно', 'от', 'по', 'под', 'при', 'про',
  'с', 'сам', 'самая', 'самое', 'самый', 'свои', 'свой', 'себе', 'сейчас', 'так', 'такая', 'такие',
  'такое', 'такой', 'там', 'те', 'тебя', 'тем', 'теперь', 'то', 'тогда', 'того', 'тоже', 'только',
  'том', 'тот', 'тут', 'ты', 'у', 'уже', 'хотя', 'чего', 'чем', 'чему', 'через', 'что', 'чтоб', 'чтобы',
  'чье', 'чья', 'эта', 'эти', 'этим', 'этих', 'это', 'этот', 'эту', 'я', 'сколько', 'такое', 'называется',
])

/** Нормализовать текст для точного сравнения заголовка и запроса. */
function normalizedText(value) {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/gu, ' ')
}

/** Значимые основы текста (без служебных слов, длина ≥ 3). */
export function contentStems(text) {
  const stems = new Set()
  for (const token of tokenize(String(text ?? ''))) {
    if (token.length < 3 || STOPWORDS.has(token)) continue
    for (const variant of stemVariants(token)) stems.add(variant)
  }
  return stems
}

/** Доля множества `source`, встреченная в `target`. */
function coverage(source, target) {
  if (source.size === 0) return 0
  let shared = 0
  for (const value of source) if (target.has(value)) shared += 1
  return shared / source.size
}

/** Похож ли текст ответа на код/процедуру. */
function looksLikeCode(text) {
  const value = String(text ?? '')
  return /```|\b(?:def|class|function|import|const|let|var|print|console\.log)\b/u.test(value) ? 1 : 0
}

/**
 * Признаки guard для пары (вопрос, кандидат-ответ).
 *
 * @param {{ query: string, title: string, text: string, score?: number }} input — вопрос, заголовок/текст ответа, косинус канала.
 * @returns {number[]} вектор признаков в порядке `GUARD_FEATURE_NAMES`.
 */
export function extractGuardFeatures({ query, title, text, score = 0 }) {
  const queryText = String(query ?? '')
  const answerTitle = String(title ?? '')
  const answerText = String(text ?? '')
  const queryStems = contentStems(queryText)
  const titleStems = contentStems(answerTitle)
  const textStems = contentStems(answerText)
  const queryNumbers = numberSet(queryText)
  const titleNumbers = numberSet(answerTitle)
  const queryOperators = operatorSignature(queryText)
  const titleOperators = operatorSignature(answerTitle)
  const intersection = new Set([...queryStems].filter((value) => titleStems.has(value)))
  const union = new Set([...queryStems, ...titleStems])
  let sharedNumbers = 0
  for (const value of queryNumbers) if (titleNumbers.has(value)) sharedNumbers += 1
  const numericScore = Number(score)
  return [
    Number.isFinite(numericScore) ? numericScore : 0,
    coverage(queryStems, titleStems),
    coverage(queryStems, textStems),
    coverage(titleStems, queryStems),
    union.size === 0 ? 0 : intersection.size / union.size,
    queryNumbers.size > 0 ? 1 : 0,
    queryNumbers.size > 0 && sameNumberSet(queryNumbers, titleNumbers) ? 1 : 0,
    queryNumbers.size === 0 ? 0 : sharedNumbers / queryNumbers.size,
    looksLikeCode(answerText),
    normalizedText(queryText) === normalizedText(answerTitle) && normalizedText(answerText) !== '' ? 1 : 0,
    queryText.length,
    answerTitle.length,
    queryOperators === '' ? 0 : 1,
    queryOperators !== '' && titleOperators !== '' && queryOperators === titleOperators ? 1 : 0,
    queryOperators !== '' && titleOperators !== '' && queryOperators !== titleOperators ? 1 : 0,
  ]
}

/** Сигмоида. */
function sigmoid(value) {
  if (value >= 0) return 1 / (1 + Math.exp(-value))
  const exp = Math.exp(value)
  return exp / (1 + exp)
}

/**
 * Проверить и разобрать модель guard (JSON из trainer).
 *
 * @param {unknown} value — JSON модели.
 * @returns {{ features: string[], mean: number[], scale: number[], coef: number[], intercept: number, threshold: number, meta: object }} модель.
 */
export function parseGuardModel(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('dsh-memory: guard-модель должна быть объектом')
  const model = value
  if (model.kind !== 'retrieval-guard') throw new TypeError('dsh-memory: guard-модель не того вида (kind != retrieval-guard)')
  // 088: модель может быть обучена на подмножестве канонических признаков
  // (например, старая 12-признаковая модель 086 без operator-признаков) —
  // веса применяются по именам, поэтому старые модели продолжают работать.
  if (!Array.isArray(model.features) || model.features.length === 0) {
    throw new TypeError('dsh-memory: guard-модель: неверный список признаков')
  }
  const seenFeatures = new Set()
  for (const name of model.features) {
    if (typeof name !== 'string' || !GUARD_FEATURE_INDEX.has(name)) {
      throw new TypeError(`dsh-memory: guard-модель: неизвестный признак ${String(name)}`)
    }
    if (seenFeatures.has(name)) throw new TypeError(`dsh-memory: guard-модель: дубль признака ${name}`)
    seenFeatures.add(name)
  }
  const featureCount = model.features.length
  const numeric = (list, name) => {
    if (!Array.isArray(list) || list.length !== featureCount || list.some((item) => typeof item !== 'number' || !Number.isFinite(item))) {
      throw new TypeError(`dsh-memory: guard-модель: ${name} должен быть числовым массивом длины ${featureCount}`)
    }
    return list
  }
  const mean = numeric(model.mean, 'mean')
  const scale = numeric(model.scale, 'scale').map((item) => (item === 0 ? 1 : item))
  const coef = numeric(model.coef, 'coef')
  if (typeof model.intercept !== 'number' || !Number.isFinite(model.intercept)) throw new TypeError('dsh-memory: guard-модель: intercept должен быть числом')
  const threshold = typeof model.threshold === 'number' && Number.isFinite(model.threshold) && model.threshold >= 0 && model.threshold <= 1 ? model.threshold : 0.5
  return {
    features: [...model.features],
    mean: [...mean],
    scale: [...scale],
    coef: [...coef],
    intercept: model.intercept,
    threshold,
    meta: model.meta !== null && typeof model.meta === 'object' ? { ...model.meta } : {},
  }
}

/**
 * Вероятность guard по признакам (стандартизация + логистическая регрессия).
 *
 * @param {{ mean: number[], scale: number[], coef: number[], intercept: number, threshold?: number }} model — модель.
 * @param {number[]} features — признаки.
 * @returns {number} вероятность 0..1.
 */
export function guardProbability(model, features) {
  let z = model.intercept
  const names = Array.isArray(model.features) ? model.features : GUARD_FEATURE_NAMES
  for (let index = 0; index < names.length; index += 1) {
    const featureIndex = GUARD_FEATURE_INDEX.get(names[index]) ?? index
    const value = features[featureIndex]
    if (typeof value !== 'number' || !Number.isFinite(value)) continue
    z += ((value - model.mean[index]) / model.scale[index]) * model.coef[index]
  }
  return sigmoid(z)
}

/**
 * Пропускает ли guard кандидата (порог из модели или явный).
 *
 * @param {{ mean: number[], scale: number[], coef: number[], intercept: number, threshold?: number }} model — модель.
 * @param {number[]} features — признаки.
 * @param {number} [threshold] — порог вероятности.
 * @returns {{ pass: boolean, probability: number }} решение и вероятность.
 */
export function guardAccepts(model, features, threshold = model.threshold ?? 0.5) {
  const probability = guardProbability(model, features)
  return { pass: probability >= threshold, probability }
}
