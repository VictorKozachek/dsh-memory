/**
 * Тесты R&D 085: ассоциативная память (modern Hopfield / Hebbian Hopfield /
 * маленькая RBM) vs cosine. Проверяют математику и воспроизводимость
 * экспериментов; прод-путь не затрагивается.
 *
 * Запуск: `npm test` (это `node --test`).
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DOMAIN_FIXTURE,
  cosine,
  cosineTopK,
  dot,
  hebbianWeights,
  hopfieldRecall,
  modernHopfield,
  nearestByBits,
  rbmComplete,
  rbmTrain,
  realEmbeddingExperiment,
  softmax,
  syntheticCapacity,
  syntheticCompletion,
} from '../scripts/rnd-associative-memory.mjs'
import { gradeReply, parseL2Reply, percentile, simulateLocalFirst } from '../scripts/rnd-local-submodel.mjs'

test('cosine/softmax/cosineTopK: базовая математика', () => {
  assert.equal(cosine(Float64Array.from([1, 0]), Float64Array.from([1, 0])), 1)
  assert.equal(cosine(Float64Array.from([1, 0]), Float64Array.from([0, 1])), 0)
  assert.equal(dot(Float64Array.from([1, 2, 3]), Float64Array.from([4, 5, 6])), 32)
  const weights = softmax([0, 0, 0])
  assert.equal(weights.length, 3)
  assert.ok(Math.abs(weights.reduce((sum, value) => sum + value, 0) - 1) < 1e-12)
  const ranked = cosineTopK([Float64Array.from([1, 0]), Float64Array.from([0.5, 0.5]), Float64Array.from([0, 1])], Float64Array.from([1, 0]), 2)
  assert.deepEqual(ranked.map((row) => row.index), [0, 1])
})

test('modern Hopfield: точный паттерн — аттрактор при большом β; малый β — смесь', () => {
  const patterns = [Float64Array.from([1, 0, 0, 0]), Float64Array.from([0, 1, 0, 0]), Float64Array.from([0, 0, 1, 0])]
  const hot = modernHopfield({ patterns, query: Float64Array.from([1, 0, 0, 0]), beta: 16, steps: 1 })
  assert.equal(hot.order[0], 0)
  assert.ok(Math.abs(hot.weights.reduce((sum, value) => sum + value, 0) - 1) < 1e-12)
  const cold = modernHopfield({ patterns, query: Float64Array.from([1, 0, 0, 0]), beta: 0, steps: 1 })
  // β=0: все веса равны, состояние — центр паттернов (смесь), argmax не определён однозначно.
  assert.deepEqual(cold.weights.map((value) => Number(value.toFixed(3))), [0.333, 0.333, 0.333])
  assert.ok(Math.abs(cold.state[0] - 1 / Math.sqrt(3)) < 1e-9, 'смесь — нормированное среднее')
  // Детерминированность и несколько шагов.
  const again = modernHopfield({ patterns, query: Float64Array.from([1, 0, 0, 0]), beta: 16, steps: 3 })
  assert.equal(again.order[0], 0)
  assert.ok(again.energy <= 0 + 1e-9)
})

test('классическая Hopfield: W без диагонали/симметрична, восстановление паттерна из шумного cue', () => {
  const rngPatterns = [Float64Array.from([1, 1, 1, 1, -1, -1, -1, -1]), Float64Array.from([1, -1, 1, -1, 1, -1, 1, -1])]
  const weights = hebbianWeights(rngPatterns)
  for (let index = 0; index < 8; index += 1) {
    assert.equal(weights[index][index], 0)
    for (let other = 0; other < 8; other += 1) assert.equal(weights[index][other], weights[other][index])
  }
  const cue = Float64Array.from(rngPatterns[1])
  cue[0] *= -1
  cue[1] *= -1
  cue[2] *= -1
  const recalled = hopfieldRecall({ patterns: rngPatterns, cue, weights, steps: 20 })
  assert.equal(recalled.index, 1)
  assert.ok(recalled.iterations >= 1)
  assert.ok(Number.isFinite(recalled.energy))
})

test('RBM: обучение CD-1 даёт конечную модель и восстановление частичного cue', () => {
  const patterns = [
    [1, 1, 0, 0, 1, 1, 0, 0],
    [0, 0, 1, 1, 0, 0, 1, 1],
    [1, 1, 0, 0, 0, 0, 1, 1],
    [0, 0, 1, 1, 1, 1, 0, 0],
  ]
  const model = rbmTrain({ patterns, hidden: 8, epochs: 120, lr: 0.3, seed: 5 })
  assert.ok(Number.isFinite(model.error))
  assert.equal(model.weights.length, 8)
  assert.equal(model.weights[0].length, 8)
  const mask = patterns[0].map((_, position) => position >= 4)
  const filled = rbmComplete({ model, bits: patterns[0], mask, steps: 20, seed: 5 })
  assert.equal(filled.length, 8)
  assert.ok(filled.every((value) => value === 0 || value === 1))
  // Восстановленный вектор декодируется в один из паттернов; ошибка реконструкции
  // обученной RBM не хуже случайной (0.5 на бит).
  assert.ok(model.error < 0.5)
  const decoded = nearestByBits(patterns, filled)
  assert.ok(decoded.index >= 0 && decoded.index < patterns.length)
  assert.ok(decoded.score >= 0.5)
})

test('синтетические эксперименты: форма результатов и диапазоны метрик', () => {
  const capacity = syntheticCapacity({ dims: [32], ratios: [0.1, 0.4], noises: [0, 0.2], queries: 2, seed: 7 })
  assert.equal(capacity.length, 4)
  for (const row of capacity) {
    for (const key of ['cosine_recall', 'hopfield1_recall', 'hopfield5_recall', 'hebbian_recall']) {
      assert.ok(row[key] >= 0 && row[key] <= 1, key)
    }
    assert.ok(row.cosine_ms >= 0)
  }
  const completion = syntheticCompletion({ dim: 16, count: 4, hidden: 8, epochs: 30, maskFractions: [0.3], trials: 2, seed: 4 })
  assert.equal(completion.rows.length, 1)
  assert.ok(Number.isFinite(completion.modelError))
  for (const key of ['cosine_recall', 'hopfield_recall', 'rbm_recall']) {
    assert.ok(completion.rows[0][key] >= 0 && completion.rows[0][key] <= 1, key)
  }
  assert.equal(DOMAIN_FIXTURE.answers.length, 4)
  for (const query of DOMAIN_FIXTURE.queries) {
    if (query.target !== null) assert.ok(DOMAIN_FIXTURE.answers.some((answer) => answer.id === query.target), query.target)
  }
})

test('realEmbeddingExperiment: modern Hopfield при большом β ≈ cosine; false-recall по порогу', async () => {
  const vectors = {
    a0: [1, 0, 0, 0, 0],
    a1: [0, 1, 0, 0, 0],
    a2: [0, 0, 1, 0, 0],
    a3: [0, 0, 0, 1, 0],
    q0: [1, 0, 0, 0, 0],
    q1: [0, 1, 0, 0, 0],
    q2: [0, 0, 0, 1, 0],
    neg: [0, 0, 0, 0, 1],
  }
  const provider = {
    async embed(texts) {
      return { vectors: texts.map((text) => Float64Array.from(vectors[text])), dim: 5 }
    },
  }
  const fixture = {
    answers: [{ id: 'a0', text: 'a0' }, { id: 'a1', text: 'a1' }, { id: 'a2', text: 'a2' }, { id: 'a3', text: 'a3' }],
    queries: [
      { text: 'q0', target: 'a0' },
      { text: 'q1', target: 'a1' },
      { text: 'q2', target: 'a3' },
      { text: 'neg', target: null },
    ],
  }
  const result = await realEmbeddingExperiment({ provider, fixture, betas: [16], noise: [0], threshold: 0.85 })
  assert.equal(result.cosine.recallAt1, 1)
  assert.equal(result.cosine.falseRecall, 0)
  assert.equal(result.hopfield.beta16.recallAt1, 1)
  assert.ok(result.cosine.negativeTop1Max < 0.01)
})

test('L2-ответ: парсер контракта и оценка (refusal/правильность)', () => {
  assert.deepEqual(parseL2Reply('ANSWER: 893'), { contract: 'ANSWER', answer: '893' })
  assert.deepEqual(parseL2Reply('NO_ANSWER'), { contract: 'NO_ANSWER', answer: null })
  assert.deepEqual(parseL2Reply('ANSWER: NO_ANSWER'), { contract: 'NO_ANSWER', answer: null }, 'слабая модель пишет ANSWER: NO_ANSWER')
  assert.deepEqual(parseL2Reply('answer: .'), { contract: 'NO_ANSWER', answer: null })
  assert.equal(parseL2Reply('просто текст').contract, 'none')
  assert.equal(gradeReply({ query: 'x', expected: '893' }, { contract: 'ANSWER', answer: '893' }).grade, 'correct')
  assert.equal(gradeReply({ query: 'x', expected: '893' }, { contract: 'ANSWER', answer: '833' }).grade, 'wrong')
  assert.equal(gradeReply({ query: 'x', expected: '893' }, { contract: 'NO_ANSWER', answer: null }).grade, 'missed')
  assert.equal(gradeReply({ query: 'x', expected: null }, { contract: 'NO_ANSWER', answer: null }).grade, 'refusal-ok')
  assert.equal(gradeReply({ query: 'x', expected: null }, { contract: 'ANSWER', answer: 'что-то' }).grade, 'should-refuse')
})

test('simulateLocalFirst: L1 → локальный L2 → облачный fallback, счёт долей', async () => {
  const queries = [{ query: 'a' }, { query: 'b' }, { query: 'c' }, { query: 'd' }]
  const result = await simulateLocalFirst(queries, {
    l1Answer: (query) => (query === 'a' ? '893' : null),
    localL2: async (query) => (query === 'b' ? 'локальный' : null),
  })
  assert.equal(result.l1, 1)
  assert.equal(result.localL2, 1)
  assert.equal(result.cloudFallback, 2)
  assert.equal(result.withoutCloud, 2)
  assert.deepEqual(result.turns.map((turn) => turn.layer), ['L1', 'L2-local', 'L3-cloud-fallback', 'L3-cloud-fallback'])
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2.5)
  assert.equal(percentile([], 0.95), null)
})
