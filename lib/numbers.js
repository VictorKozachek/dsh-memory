/**
 * Числа (операнды) в тексте — общий признак для L1-ответа и L1-контекста
 * (задачи 080/081).
 *
 * «сколько будет 47 × 19?» → {'47', '19'}; «1234 × 5678» → {'1234', '5678'}.
 * Множество чисел заголовка verified-ответа должно совпадать с множеством
 * чисел вопроса: это отсекает чужие ответы по общим словам и находит
 * арифметический ответ на парафраз («произведение 47 и 19»).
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
