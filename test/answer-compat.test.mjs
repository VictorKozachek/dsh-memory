/**
 * Тесты 090: answer-compat — кандидат должен отвечать на вопрос, а не только
 * быть тематически близким (список симптомов ≠ диагностический ответ).
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { answerCompatibility, classifyQuestionKind, extractEntities } from '../lib/answer-compat.js'

const SYMPTOMS = 'боль или жжение в верхней части живота, тошнота, рвота, снижение аппетита, вздутие, отрыжка, чувство переполнения после еды, изжога.'
const LIST_ENTRY = { title: 'назови симптомы гастрита', text: SYMPTOMS }

test('090: classifyQuestionKind — список / диагностика / да-нет / сравнение / определение / процедура', () => {
  assert.equal(classifyQuestionKind('какие симптомы гастрита?'), 'list')
  assert.equal(classifyQuestionKind('назови симптомы гастрита'), 'list')
  assert.equal(classifyQuestionKind('перечисли признаки гастрита'), 'list')
  assert.equal(classifyQuestionKind('а не гастрит ли если есть тошнота и понос?'), 'diagnostic')
  assert.equal(classifyQuestionKind('может ли это быть гастрит?'), 'diagnostic')
  assert.equal(classifyQuestionKind('похоже ли это на гастрит?'), 'diagnostic')
  assert.equal(classifyQuestionKind('можно ли использовать кэш в проекте?'), 'yes-no')
  assert.equal(classifyQuestionKind('чем отличается гастрит от язвы?'), 'comparison')
  assert.equal(classifyQuestionKind('что такое гастрит?'), 'definition')
  assert.equal(classifyQuestionKind('как лечить гастрит?'), 'procedural')
  assert.equal(classifyQuestionKind('сколько будет 47 × 19?'), 'factual')
  assert.equal(classifyQuestionKind('а вот если сосед убил соседа, что ждет убийцу?'), 'factual')
})

test('090: extractEntities — ключевые сущности и синонимы (понос ≈ диарея ≈ жидкий стул)', () => {
  assert.deepEqual([...extractEntities('какие симптомы гастрита?')], ['гастрит'])
  const diagnostic = extractEntities('а не гастрит ли если есть тошнота и понос?')
  assert.deepEqual([...diagnostic].sort(), ['diarrhea', 'гастрит', 'тошнот'])
  assert.ok(extractEntities('при диарее').has('diarrhea'), 'диарея → diarrhea')
  assert.ok(extractEntities('жидкий стул у кошки').has('diarrhea'), 'жидкий стул → diarrhea')
  assert.ok(extractEntities(LIST_ENTRY.text).has('тошнот'))
  assert.ok(!extractEntities(LIST_ENTRY.text).has('diarrhea'), 'в списке 2114 нет диареи')
})

test('090: список симптомов — L1 для «какие симптомы гастрита?», но не для диагностики', () => {
  const list = answerCompatibility({ query: 'какие симптомы гастрита?', ...LIST_ENTRY })
  assert.equal(list.compatible, true)
  assert.equal(list.kind, 'list')
  assert.equal(list.risk, 'high')
  assert.equal(answerCompatibility({ query: 'назови симптомы гастрита', ...LIST_ENTRY }).compatible, true)

  // Live-баг: диагностический вопрос с тошнотой и поносом (диареи в списке нет).
  const diagnostic = answerCompatibility({ query: 'а не гастрит ли если есть тошнота и понос?', ...LIST_ENTRY })
  assert.equal(diagnostic.compatible, false)
  assert.equal(diagnostic.kind, 'diagnostic')
  assert.equal(diagnostic.reason, 'missing-entity')
  assert.deepEqual(diagnostic.missing, ['diarrhea'])

  // Список про другое заболевание не отвечает на list-вопрос о другом.
  const otherDisease = answerCompatibility({ query: 'какие симптомы язвы?', ...LIST_ENTRY })
  assert.equal(otherDisease.compatible, false)
  assert.equal(otherDisease.reason, 'list-about-another-topic')
  // Кандидат не список — не отвечает на «какие симптомы…».
  const notList = answerCompatibility({ query: 'какие симптомы гастрита?', title: 'гастрит', text: 'Гастрит — это воспаление слизистой желудка.' })
  assert.equal(notList.compatible, false)
  assert.equal(notList.reason, 'not-a-list-answer')
})

test('090: high-risk диагностика — нужен вердикт, а не только сущности/список', () => {
  const query = 'а не гастрит ли если есть тошнота и понос?'
  // Сущности покрыты (понос есть), но это голый список — не ответ.
  const list = answerCompatibility({ query, title: 'Симптомы гастрита', text: 'тошнота, понос, рвота, снижение аппетита' })
  assert.equal(list.compatible, false)
  assert.equal(list.reason, 'list-answer-for-question')
  assert.equal(list.risk, 'high')
  // Одно предложение без вердикта — тоже не ответ на диагностический вопрос.
  const noCue = answerCompatibility({ query, title: 'Гастрит', text: 'Тошнота и понос — симптомы гастрита.' })
  assert.equal(noCue.compatible, false)
  assert.equal(noCue.reason, 'no-answer-cue')
  // Вердикт/дифференциальный ответ — подходит.
  const verdict = answerCompatibility({
    query,
    title: 'Может ли быть гастрит при тошноте и поносе?',
    text: 'Возможно, это гастрит, но тошнота и понос бывают и при других заболеваниях; нужен врач.',
  })
  assert.equal(verdict.compatible, true)
  assert.equal(verdict.kind, 'diagnostic')
  // Синоним: диарея вместо поноса.
  const synonym = answerCompatibility({
    query,
    title: 'Диарея и тошнота',
    text: 'Это может быть гастрит, но диарея и тошнота бывают при инфекции; нужен врач.',
  })
  assert.equal(synonym.compatible, true, 'диарея ≈ понос')
  // Нет одной из ключевых сущностей (тошноты) — не L1.
  const missingToshn = answerCompatibility({ query, title: 'Гастрит и диарея', text: 'Возможно, это гастрит; диарея бывает при инфекции.' })
  assert.equal(missingToshn.compatible, false)
  assert.equal(missingToshn.reason, 'missing-entity')
  assert.ok(missingToshn.missing.includes('тошнот'))
})

test('090: comparison / low-risk yes-no / definition-procedural-factual', () => {
  const comparison = answerCompatibility({ query: 'чем отличается гастрит от язвы?', title: 'Гастрит', text: 'Гастрит — воспаление слизистой; отличается от язвы глубиной поражения.' })
  assert.equal(comparison.compatible, true)
  const comparisonMissing = answerCompatibility({ query: 'чем отличается гастрит от язвы?', title: 'Гастрит', text: 'Гастрит — воспаление слизистой желудка.' })
  assert.equal(comparisonMissing.compatible, false)
  assert.equal(comparisonMissing.reason, 'comparison-entity-missing')

  // Low-risk yes-no: без вердикта-списка; «да»/«нет»/… подходят.
  const yesNo = answerCompatibility({ query: 'можно ли использовать кэш в проекте?', title: 'Кэш в проекте', text: 'Да, кэш в проекте используется.' })
  assert.equal(yesNo.kind, 'yes-no')
  assert.equal(yesNo.compatible, true)
  assert.equal(answerCompatibility({ query: 'можно ли использовать кэш в проекте?', title: 'Кэш', text: 'первый, второй, третий' }).compatible, false)

  // factual/definition/procedural не ужесточаются (числа/оператор — 080/088, guard — 086).
  for (const query of ['сколько будет 47 × 19?', 'что такое фотосинтез?', 'как настроить shared-память?', 'кто написал Мону Лизу?']) {
    assert.equal(answerCompatibility({ query, title: 'Тема', text: 'ответ без сущностей' }).compatible, true, query)
  }
})
