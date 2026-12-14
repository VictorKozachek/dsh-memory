/**
 * Тесты 086: retrieval-guard (признаки, порог, логистическая модель, датасет
 * без утечки test→train) и обучение на синтетических данных.
 *
 * Модель/веса в репозитории не хранятся (кроме тестовых фикстур в этом файле);
 * e5-эмбеддинги в тестах не нужны — признаки принимают score явно.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  GUARD_FEATURE_NAMES,
  contentStems,
  extractGuardFeatures,
  guardAccepts,
  guardProbability,
  parseGuardModel,
} from '../lib/retrieval-guard.js'
import {
  buildGuardPairs,
  evaluateGuard,
  sweepCosine,
  trainLogistic,
  validateGuardDataset,
} from '../scripts/train-retrieval-guard.mjs'

const datasetUrl = new URL('../data/retrieval-guard-v1.json', import.meta.url)

/** Валидная тестовая модель: принимает всё, кроме кодовых ответов. */
function testGuardModel(overrides = {}) {
  const coef = new Array(GUARD_FEATURE_NAMES.length).fill(0)
  coef[GUARD_FEATURE_NAMES.indexOf('answer_code')] = -10
  const model = {
    kind: 'retrieval-guard',
    version: 1,
    features: [...GUARD_FEATURE_NAMES],
    mean: new Array(GUARD_FEATURE_NAMES.length).fill(0),
    scale: new Array(GUARD_FEATURE_NAMES.length).fill(1),
    coef,
    intercept: 5,
    threshold: 0.5,
    meta: {},
    ...overrides,
  }
  return parseGuardModel(model)
}

test('датасет 086: версия, домены, split и отсутствие секретов', () => {
  const dataset = JSON.parse(readFileSync(datasetUrl, 'utf8'))
  const sizes = validateGuardDataset(dataset)
  assert.equal(sizes.answers, 20)
  assert.equal(sizes.paraphrases, 52)
  assert.equal(sizes.hardNegatives, 34)
  assert.equal(sizes.unrelated, 6)
  const domains = new Set(dataset.answers.map((answer) => answer.domain))
  for (const domain of ['law', 'math', 'science', 'arch', 'art']) assert.ok(domains.has(domain), domain)
  assert.ok(dataset.answers.some((answer) => answer.split === 'train'))
  assert.ok(dataset.answers.some((answer) => answer.split === 'test'))
  // Policy: кодовые ответы не бывают позитивами semantic-L1 (078).
  const codeAnswers = dataset.answers.filter((answer) => answer.domain === 'code')
  assert.ok(codeAnswers.length >= 2)
  assert.ok(codeAnswers.every((answer) => answer.semanticL1 === false))
  // Известные hard negatives присутствуют.
  const hardQueries = dataset.hardNegatives.map((item) => item.query.toLowerCase())
  assert.ok(hardQueries.some((query) => query.includes('shared-память')))
  assert.ok(hardQueries.some((query) => query.includes('сортирует')))
  assert.ok(hardQueries.some((query) => query.includes('46 × 19')))
  // 088: операторные hard negatives (train — 47+19/47−19/47÷19 vs 47×19;
  // test — 2+2/15×15 с чужим оператором) и новые ответы 47+19=66, 47−19=28.
  assert.ok(dataset.answers.some((answer) => answer.text === '66' && /47 \+ 19/u.test(answer.title)))
  assert.ok(dataset.answers.some((answer) => answer.text === '28' && /47 − 19/u.test(answer.title)))
  assert.ok(dataset.hardNegatives.some((item) => item.query === 'сколько будет 47 + 19?' && item.candidateId === 'math-47x19'))
  assert.ok(dataset.hardNegatives.some((item) => item.query === '19 − 47' && item.candidateId === 'math-47minus19'))
  assert.ok(dataset.hardNegatives.some((item) => item.query === 'сколько будет 2 × 2?' && item.candidateId === 'math-2plus2' && item.split === 'test'))
  assert.ok(dataset.hardNegatives.some((item) => item.query === 'Сколько будет 15 + 15?' && item.candidateId === 'math-15x15' && item.split === 'test'))
})

test('validateGuardDataset: отвергает битый датасет и секреты', () => {
  const dataset = JSON.parse(readFileSync(datasetUrl, 'utf8'))
  assert.throws(() => validateGuardDataset({ ...dataset, version: '' }), /версия/u)
  assert.throws(() => validateGuardDataset({ ...dataset, paraphrases: [...dataset.paraphrases, { answerId: 'nope', query: 'x' }] }), /неизвестный answer/u)
  assert.throws(() => validateGuardDataset({ ...dataset, answers: [...dataset.answers, dataset.answers[0]] }), /дубль/u)
  assert.throws(
    () => validateGuardDataset({ ...dataset, hardNegatives: [...dataset.hardNegatives, { query: 'api_key: sk-abcdefghijklmnop', candidateId: dataset.answers[0].id, split: 'train' }] }),
    /секретный паттерн/u,
  )
})

test('buildGuardPairs: позитивы только из train-ответов, test-запросы не попадают в train', () => {
  const dataset = JSON.parse(readFileSync(datasetUrl, 'utf8'))
  const pairs = buildGuardPairs(dataset)
  const testIds = new Set(dataset.answers.filter((answer) => answer.split === 'test').map((answer) => answer.id))
  const testQueries = new Set()
  for (const answer of dataset.answers) {
    if (answer.split !== 'test') continue
    testQueries.add(answer.title.trim().toLowerCase())
  }
  for (const item of dataset.paraphrases) if (testIds.has(item.answerId)) testQueries.add(item.query.trim().toLowerCase())

  const train = pairs.filter((pair) => pair.split === 'train')
  const test = pairs.filter((pair) => pair.split === 'test')
  assert.ok(train.length > 0 && test.length > 0)
  for (const pair of train) {
    assert.equal(pair.split, 'train')
    const candidate = dataset.answers.find((answer) => answer.id === pair.candidateId)
    assert.ok(candidate !== undefined && candidate.split === 'train', `train-негатив/позитив не должен использовать test-ответ: ${pair.candidateId}`)
    if (pair.source === 'positive') assert.notEqual(candidate.semanticL1, false, 'кодовый ответ не должен быть позитивом')
    assert.ok(!testQueries.has(pair.query.trim().toLowerCase()), `test-запрос в train: ${pair.query}`)
  }
  for (const pair of test) assert.equal(pair.split, 'test')
  // Известные hard negatives — негативы.
  const sortPair = pairs.find((pair) => pair.query.includes('СОРТИРУЕТ') && pair.candidateId === 'code-sum')
  assert.ok(sortPair !== undefined && sortPair.label === 0, 'sort-vs-sum — негатив')
  const sumPolicy = pairs.find((pair) => pair.query.startsWith('Сделай минимальный Python-скрипт') && pair.candidateId === 'code-sum')
  assert.ok(sumPolicy !== undefined && sumPolicy.label === 0, 'кодовый ответ — не L1 (policy)')
})

test('extractGuardFeatures: косинус, лексика, числа, кодовый ответ', () => {
  assert.equal(GUARD_FEATURE_NAMES.length, 15)
  const feature = (name) => GUARD_FEATURE_NAMES.indexOf(name)
  const same = extractGuardFeatures({ query: 'Кто написал Мону Лизу?', title: 'Кто написал Мону Лизу?', text: 'Леонардо да Винчи.', score: 0.95 })
  assert.equal(same.length, GUARD_FEATURE_NAMES.length)
  assert.ok(same.every((value) => Number.isFinite(value)))
  assert.equal(same[feature('score')], 0.95)
  assert.equal(same[feature('title_query_exact')], 1)
  assert.equal(same[feature('num_query')], 0)
  assert.equal(same[feature('answer_code')], 0)
  assert.equal(same[feature('lex_query_title')], 1, 'точное совпадение заголовка — полное покрытие основ')

  const conflict = extractGuardFeatures({ query: 'сколько будет 46 × 19?', title: 'Сколько будет 47 × 19?', text: '893', score: 0.9 })
  assert.equal(conflict[feature('num_query')], 1)
  assert.equal(conflict[feature('num_match')], 0)
  assert.equal(conflict[feature('num_overlap')], 0.5)
  const match = extractGuardFeatures({ query: 'Чему равно произведение 47 и 19?', title: 'Сколько будет 47 × 19?', text: '893', score: 0.9 })
  assert.equal(match[feature('num_match')], 1, 'числа 47 и 19 совпадают, несмотря на разные слова')
  const code = extractGuardFeatures({ query: 'напиши скрипт', title: 'Напиши простой Python-скрипт', text: '```python\nprint(1)\n```', score: 0.9 })
  assert.equal(code[feature('answer_code')], 1)
  assert.ok(contentStems('Кто написал Мону Лизу?').size > 0)
})

test('operator-признаки guard (088): 47+19 ≠ 47×19, 19−47 ≠ 47−19', () => {
  const feature = (name) => GUARD_FEATURE_NAMES.indexOf(name)
  const conflict = extractGuardFeatures({ query: 'сколько будет 47 + 19?', title: 'Сколько будет 47 × 19?', text: '893', score: 0.9 })
  assert.equal(conflict[feature('num_query')], 1)
  assert.equal(conflict[feature('num_match')], 1, 'числа те же')
  assert.equal(conflict[feature('num_operator_query')], 1)
  assert.equal(conflict[feature('num_operator_match')], 0)
  assert.equal(conflict[feature('num_operator_conflict')], 1, 'операторы разные — конфликт')
  const match = extractGuardFeatures({ query: 'Чему равна сумма 47 и 19?', title: 'Сколько будет 47 + 19?', text: '66', score: 0.9 })
  assert.equal(match[feature('num_operator_query')], 1)
  assert.equal(match[feature('num_operator_match')], 1)
  assert.equal(match[feature('num_operator_conflict')], 0)
  const noOperator = extractGuardFeatures({ query: 'сколько будет 47 и 19?', title: 'Сколько будет 47 + 19?', text: '66', score: 0.9 })
  assert.equal(noOperator[feature('num_operator_query')], 0)
  assert.equal(noOperator[feature('num_operator_match')], 0)
  const order = extractGuardFeatures({ query: '19 − 47', title: 'Сколько будет 47 − 19?', text: '28', score: 0.9 })
  assert.equal(order[feature('num_operator_match')], 0, 'порядок операндов для − важен')
  assert.equal(order[feature('num_operator_conflict')], 1)
})

test('parseGuardModel: валидирует форму и порядок признаков', () => {
  const model = testGuardModel()
  assert.equal(model.features.length, GUARD_FEATURE_NAMES.length)
  const raw = { ...JSON.parse(JSON.stringify(model)), kind: 'retrieval-guard' }
  assert.throws(() => parseGuardModel({ ...raw, kind: 'other' }), /не того вида/u)
  assert.throws(() => parseGuardModel({ ...raw, features: ['x'] }), /неизвестный признак/u)
  assert.throws(() => parseGuardModel({ ...raw, coef: [1, 2] }), /coef/u)
  const noThreshold = parseGuardModel({ ...raw, threshold: 7 })
  assert.equal(noThreshold.threshold, 0.5)
})

test('parseGuardModel: старая 12-признаковая модель (086) грузится и считается по именам (088)', () => {
  const oldFeatures = GUARD_FEATURE_NAMES.slice(0, 12)
  const oldModel = parseGuardModel({
    kind: 'retrieval-guard',
    version: 1,
    features: oldFeatures,
    mean: new Array(12).fill(0),
    scale: new Array(12).fill(1),
    coef: [1, ...new Array(11).fill(0)],
    intercept: 0,
    threshold: 0.5,
    meta: {},
  })
  const features = new Array(GUARD_FEATURE_NAMES.length).fill(0)
  features[GUARD_FEATURE_NAMES.indexOf('score')] = 2
  assert.ok(Math.abs(guardProbability(oldModel, features) - 1 / (1 + Math.exp(-2))) < 1e-9, 'вес score применён к каноническому индексу')
  const full = testGuardModel()
  assert.equal(full.features.length, GUARD_FEATURE_NAMES.length)
  // дубль/неизвестный признак — ошибка
  assert.throws(() => parseGuardModel({ ...JSON.parse(JSON.stringify(oldModel)), kind: 'retrieval-guard', features: ['score', 'score'] }), /дубль признака/u)
})

test('guardProbability/guardAccepts: сигмоида, порог, кодовый ответ отклоняется', () => {
  const model = testGuardModel()
  const feature = (name, value = 0) => {
    const features = new Array(GUARD_FEATURE_NAMES.length).fill(0)
    features[GUARD_FEATURE_NAMES.indexOf(name)] = value
    return features
  }
  const normal = guardAccepts(model, feature('score', 0.9))
  assert.equal(normal.pass, true)
  assert.ok(normal.probability > 0.9)
  const code = guardAccepts(model, feature('answer_code', 1))
  assert.equal(code.pass, false)
  assert.ok(code.probability < 0.1)
  assert.ok(Math.abs(guardProbability(model, feature('score', 0)) - 0.9933) < 0.01)
  // порог можно переопределить
  assert.equal(guardAccepts(model, feature('score', 0.9), 0.9999).pass, false)
})

test('trainLogistic: разделимые данные классифицируются, результат детерминирован', () => {
  const X = [[3, 3], [2, 2], [2.5, 2], [-3, -3], [-2, -2], [-2.5, -2]]
  const y = [1, 1, 1, 0, 0, 0]
  const first = trainLogistic({ X, y, l2: 0.01 })
  const second = trainLogistic({ X, y, l2: 0.01 })
  assert.deepEqual(first, second, 'детерминированное обучение')
  const model = parseGuardModel({
    kind: 'retrieval-guard',
    features: ['score', 'lex_query_title', 'lex_query_text', 'lex_title_query', 'lex_jaccard', 'num_query', 'num_match', 'num_overlap', 'answer_code', 'title_query_exact', 'query_len', 'title_len'],
    mean: [first.mean[0], first.mean[1], 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    scale: [first.scale[0], first.scale[1], 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
    coef: [first.coef[0], first.coef[1], ...new Array(10).fill(0)],
    intercept: first.intercept,
    threshold: 0.5,
  })
  assert.ok(guardProbability(model, [3, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]) > 0.5)
  assert.ok(guardProbability(model, [-3, -3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]) < 0.5)
})

test('evaluateGuard/sweepCosine: recall и false-positive rate считаются верно', () => {
  const model = testGuardModel()
  const features = (score, code) => {
    const row = new Array(GUARD_FEATURE_NAMES.length).fill(0)
    row[GUARD_FEATURE_NAMES.indexOf('score')] = score
    row[GUARD_FEATURE_NAMES.indexOf('answer_code')] = code
    return row
  }
  const X = [features(0.95, 0), features(0.9, 0), features(0.95, 1), features(0.95, 1)]
  const y = [1, 1, 0, 0]
  const metrics = evaluateGuard({ X, y, model, threshold: 0.5 })
  assert.equal(metrics.positives, 2)
  assert.equal(metrics.negatives, 2)
  assert.equal(metrics.truePos, 2)
  assert.equal(metrics.falsePos, 0, 'кодовый негатив отклонён guard')
  assert.equal(metrics.recall, 1)
  assert.equal(metrics.falsePositiveRate, 0)
  const baseline = sweepCosine({ X, y, thresholds: [0.9] })
  assert.equal(baseline[0].recall, 1)
  assert.equal(baseline[0].falsePos, 2, 'без guard косинус пропускает оба кодовых негатива')
})
