/**
 * Числа (операнды) в тексте — общий признак для L1-ответа и L1-контекста
 * (задачи 080/081).
 *
 * «сколько будет 47 × 19?» → {'47', '19'}; «1234 × 5678» → {'1234', '5678'}.
 * Множество чисел заголовка verified-ответа должно совпадать с множеством
 * чисел вопроса: это отсекает чужие ответы по общим словам и находит
 * арифметический ответ на парафраз («произведение 47 и 19»).
 *
 * 088: сравниваем ещё и **оператор**. «47 + 19» и «47 × 19» — разные вопросы
 * при одинаковом множестве чисел; для `-` и `/` важен порядок операндов
 * (`47 − 19` ≠ `19 − 47`). Операторы берутся из символов рядом с числами
 * (`+ - − × * / ÷`, `x`) и из слов («сумма/плюс», «разность/минус»,
 * «произведение/умножить», «частное/разделить»).
 *
 * @module dsh-memory/numbers
 */

/**
 * Множество чисел текста: последовательности цифр как строки.
 *
 * @param {unknown} value — текст.
 * @returns {Set<string>} числа.
 */
export function numberSet(value) {
  return new Set(String(value ?? '').match(/\d+/gu) ?? [])
}

/**
 * Привести Set/массив/строку к множеству чисел.
 *
 * @param {unknown} value — Set<string>, string[] или текст.
 * @returns {Set<string>} числа.
 */
function toNumberSet(value) {
  if (value instanceof Set) return new Set([...value].map(String))
  if (Array.isArray(value)) return new Set(value.map(String))
  return numberSet(value)
}

/**
 * Совпадают ли множества чисел (порядок и повторы не важны).
 *
 * @param {unknown} left — Set/массив/текст.
 * @param {unknown} right — Set/массив/текст.
 * @returns {boolean} true, если множества равны.
 */
export function sameNumberSet(left, right) {
  const a = toNumberSet(left)
  const b = toNumberSet(right)
  if (a.size !== b.size) return false
  for (const value of a) if (!b.has(value)) return false
  return true
}

/** Символы-операторы рядом с числами. `x`/`х` (лат./кир.) — умножение. */
const SYMBOL_OPERATORS = Object.freeze({
  '+': '+',
  '-': '-',
  '−': '-',
  '–': '-',
  '—': '-',
  '*': '*',
  '×': '*',
  'x': '*',
  'X': '*',
  'х': '*',
  'Х': '*',
  '/': '/',
  '÷': '/',
})

/** Словесные операторы (порядок важен: сначала более специфичные). Источники
 *  строк: компилируем RegExp на каждый вызов, чтобы не зависеть от lastIndex
 *  переиспользуемых литералов (баг 088: сигнатура «плавала» между вызовами). */
const WORD_OPERATORS = Object.freeze([
  { operator: '+', source: '(?:^|[^\\p{L}])(сумм\\p{L}*|слож\\p{L}*|плюс\\p{L}*|прибав\\p{L}*)' },
  { operator: '-', source: '(?:^|[^\\p{L}])(разност\\p{L}*|выч(?:есть|ту|тем|ел|ит|итани\\p{L}*|ти)|минус\\p{L}*|отня\\p{L}*|отнима\\p{L}*)' },
  { operator: '*', source: '(?:^|[^\\p{L}])(произведени\\p{L}*|умнож\\p{L}*|перемнож\\p{L}*)' },
  { operator: '/', source: '(?:^|[^\\p{L}])(частн\\p{L}*|раздел\\p{L}*|делени\\p{L}*|подел\\p{L}*)' },
])

/**
 * Каноническая пара операндов с оператором: для `+` и `*` порядок не важен
 * (сортируем), для `-` и `/` — важен (как в тексте).
 *
 * @param {string} operator — нормализованный оператор.
 * @param {string} left — левый операнд.
 * @param {string} right — правый операнд.
 * @returns {string} каноническая запись, напр. `19*47`, `47-19`.
 */
function canonicalOperation(operator, left, right) {
  if (operator === '+' || operator === '*') {
    const [first, second] = [String(left), String(right)].sort((a, b) => Number(a) - Number(b) || a.localeCompare(b))
    return `${first}${operator}${second}`
  }
  return `${left}${operator}${right}`
}

/**
 * Сигнатура арифметических операций текста: канонические тройки
 * «число-оператор-число», отсортированные и склеенные. Пустая строка — в
 * тексте нет распознанных операций (или меньше двух чисел).
 *
 * @param {unknown} value — текст.
 * @returns {string} сигнатура операций (`19*47`, `47-19`, `2+2;2*2`, …) или ''.
 */
export function operatorSignature(value) {
  const text = String(value ?? '').toLowerCase()
  const triples = []
  // 1) Символьная форма рядом с числами: «47 × 19», «2+2», «15*15».
  // RegExp создаём на каждый вызов (lastIndex не должен «протекать»).
  const symbolPattern = new RegExp('(\\d+)\\s*([+\\-−–—*×xXхХ÷/])\\s*(\\d+)', 'gu')
  for (let match = symbolPattern.exec(text); match !== null; match = symbolPattern.exec(text)) {
    const operator = SYMBOL_OPERATORS[match[2]]
    if (operator !== undefined) triples.push(canonicalOperation(operator, match[1], match[3]))
  }
  // 1b) Унарный квадрат: «15 в квадрате» = 15 × 15 (одно число в тексте).
  if (triples.length === 0) {
    const square = text.match(/(?:^|[^\d])(\d+)\s+в\s+квадрат(?:е)?(?!\p{L})/u) ?? text.match(/(?:^|[^\p{L}])квадрат\s+(?:числа\s+)?(\d+)/u)
    if (square !== null) triples.push(canonicalOperation('*', square[1], square[1]))
  }
  // 2) Словесная форма: «произведение 47 и 19», «разность 19 и 47».
  if (triples.length === 0) {
    const numbers = [...numberSet(text)]
    if (numbers.length >= 2) {
      // «вычесть 19 из 47» = 47 − 19 (порядок операндов обратный тексту).
      const reversedSubtraction = text.match(new RegExp('(?:выч\\p{L}*|отня\\p{L}*|отнима\\p{L}*)\\s+(\\d+)\\s+из\\s+(\\d+)', 'u'))
      for (const { operator, source } of WORD_OPERATORS) {
        if (!new RegExp(source, 'u').test(text)) continue
        if (operator === '-' && reversedSubtraction !== null) {
          triples.push(canonicalOperation('-', reversedSubtraction[2], reversedSubtraction[1]))
        } else {
          triples.push(canonicalOperation(operator, numbers[0], numbers[1]))
        }
        break
      }
    }
  }
  return [...new Set(triples)].sort().join(';')
}

/**
 * Совпадают ли вопросы по числам **и** операциям (088): одинаковое множество
 * чисел и, если операторы распознаны с обеих сторон, одинаковая сигнатура.
 * Если операторов нет хотя бы с одной стороны, сравниваем только числа
 * (обратная совместимость с 080/081).
 *
 * @param {unknown} left — Set/массив/текст.
 * @param {unknown} right — Set/массив/текст.
 * @returns {boolean} true, если это один и тот же арифметический вопрос.
 */
export function sameArithmetic(left, right) {
  if (!sameNumberSet(left, right)) return false
  const a = operatorSignature(left instanceof Set || Array.isArray(left) ? [...toNumberSet(left)].join(' ') : left)
  const b = operatorSignature(right instanceof Set || Array.isArray(right) ? [...toNumberSet(right)].join(' ') : right)
  if (a === '' || b === '') return true
  return a === b
}
