/**
 * Тесты релевантности verified-ответа запросу (задача 078): парафраз должен
 * находить сохранённый ответ, а чужой/составной вопрос — нет.
 *
 * Запуск: `npm test` (это `node --test`).
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ANSWER_MATCH_MIN_COVERAGE,
  ANSWER_MATCH_MIN_QUERY_STEMS,
  ANSWER_MATCH_MIN_SHARED,
  answerOverlap,
  isRelevantAnswer,
  meaningfulStems,
} from '../lib/answer-match.js'

/** Заголовок живого verified-ответа entry 1542 (усечённый промпт + хвост). */
const ORIGINAL = 'Напиши простой Python-скрипт, который читает CSV-файл с колонкой amount и печатает сумму значений. Ответь только кодом, без пояснений и без использования инструментов.\nYour final answer is delivered automatically if your parent is still online. Include the result and relevant evidence in that answer; the parent does not receive your full transcript, tool output, or reasoning.'

/** Живой парафраз 2026-12-11 (entry 1544). */
const PARAPHRASE = 'Сделай минимальный Python-скрипт, который читает CSV и суммирует значения из колонки amount. Ответь только кодом, без пояснений и без инструментов.'

test('парафраз скрипт-запроса релевантен сохранённому ответу (пороги 078)', () => {
  const overlap = answerOverlap(PARAPHRASE, ORIGINAL)
  assert.ok(overlap.shared >= ANSWER_MATCH_MIN_SHARED, `общих основ ${overlap.shared}`)
  assert.ok(overlap.coverage >= ANSWER_MATCH_MIN_COVERAGE, `покрытие ${overlap.coverage}`)
  assert.ok(overlap.queryStems >= ANSWER_MATCH_MIN_QUERY_STEMS)
  assert.equal(isRelevantAnswer(PARAPHRASE, ORIGINAL), true)
  // Исходный вопрос — тоже релевантен (точная/префиксная ветка 077).
  assert.equal(isRelevantAnswer(ORIGINAL, ORIGINAL), true)
})

test('чужой вопрос не релевантен ответу про скрипт', () => {
  assert.equal(isRelevantAnswer('как устроена память проекта?', ORIGINAL), false)
  assert.equal(answerOverlap('как устроена память проекта?', ORIGINAL).shared, 0)
})

test('составной запрос с известным вопросом в середине не матчится по смыслу', () => {
  // Ревью 077: «напомни: <вопрос> и ещё <задача>» не должно выдаваться за L1-ответ.
  assert.equal(isRelevantAnswer('напомни: сколько будет 2+2? и ещё посчитай 10*10', 'сколько будет 2+2?'), false)
})

test('короткий запрос по смыслу не матчится, если не совпадает заголовком', () => {
  assert.equal(isRelevantAnswer('суммируй', ORIGINAL), false)
  assert.ok(meaningfulStems('суммируй').size < ANSWER_MATCH_MIN_QUERY_STEMS)
})

test('служебные слова не считаются смысловым пересечением', () => {
  const stems = meaningfulStems('этот который для как чтобы если или')
  assert.equal(stems.size, 0, `остались стемы: ${[...stems].join(', ')}`)
})
