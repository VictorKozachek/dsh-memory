/**
 * R&D 091: тесты визуальной ассоциативной памяти (без моделей/сети).
 * Математика/пороги/fallback/приватность проверяются на синтетических
 * эмбеддингах; реальные SigLIP-эмбеддинги — в scripts/rnd-visual-encoder.py
 * и отчёте docs/benchmark-visual-memory.md.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  addVisualPrototype,
  autoencoderScores,
  binarize,
  calibrateThreshold,
  cosineScores,
  createVisualMemory,
  ebmScores,
  evaluateScores,
  hopfieldScores,
  normalizeVlmLabel,
  probeAccuracy,
  prototypesFromDataset,
  queryVisualMemory,
  removeVisualPrototype,
  runVisualExperiment,
  shareVisualPrototype,
  simulateFallback,
  thresholdSweep,
  topVarianceDims,
  trainAutoencoder,
  trainEbm,
  trainLinearProbe,
} from '../scripts/rnd-visual-memory.mjs'

const vec = (...values) => Float64Array.from(values)
const normalize = (vector) => {
  const length = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))
  return vec(...Array.from(vector, (value) => value / length))
}

function toyDataset() {
  const a = normalize(vec(1, 0.2, 0, 0, 0, 0, 0, 0))
  const b = normalize(vec(0, 0, 1, 0.2, 0, 0, 0, 0))
  const heart = normalize(vec(0, 0, 0, 0, 1, 0.2, 0, 0))
  const bolt = normalize(vec(0, 0, 0, 0, 0, 0, 1, 0.2))
  const noisy = (vector) => normalize(vec(...Array.from(vector, (value, index) => (index < 4 ? value : 0) + (value === 0 ? 0.15 : 0) )))
  const dataset = {
    meta: { dim: 8 },
    known: {
      prototypes: [
        { class: 'circle', color: [255, 0, 0], prototype: { variant: 'clean', embedding: Array.from(a) } },
        { class: 'square', color: [0, 0, 255], prototype: { variant: 'clean', embedding: Array.from(b) } },
      ],
      calibration: [
        { class: 'circle', color: [255, 0, 0], queries: [{ variant: 'jitter1', embedding: Array.from(a) }, { variant: 'noise10', embedding: Array.from(noisy(a)) }] },
        { class: 'square', color: [0, 0, 255], queries: [{ variant: 'jitter1', embedding: Array.from(b) }, { variant: 'noise10', embedding: Array.from(noisy(b)) }] },
      ],
      test: [
        { class: 'circle', color: [255, 0, 0], queries: [{ variant: 'jitter2', embedding: Array.from(a) }, { variant: 'noise20', embedding: Array.from(noisy(a)) }] },
        { class: 'square', color: [0, 0, 255], queries: [{ variant: 'jitter2', embedding: Array.from(b) }, { variant: 'noise20', embedding: Array.from(noisy(b)) }] },
      ],
    },
    unknown: [
      { class: 'heart', color: [120, 50, 50], queries: [{ variant: 'clean', embedding: Array.from(heart) }, { variant: 'noise25', embedding: Array.from(heart) }], vlm: { class: 'heart', variant: 'clean', answer: 'Heart', ms: 100 } },
      { class: 'bolt', color: [120, 90, 40], queries: [{ variant: 'clean', embedding: Array.from(bolt) }, { variant: 'view', embedding: Array.from(bolt) }], vlm: { class: 'bolt', variant: 'clean', answer: 'lightning bolt', ms: 100 } },
    ],
    vlm: [
      { class: 'heart', variant: 'clean', answer: 'Heart', ms: 100 },
      { class: 'bolt', variant: 'clean', answer: 'lightning bolt', ms: 100 },
    ],
  }
  return { dataset, a, b, heart, bolt }
}

test('091: normalizeVlmLabel — ответы Janus (в т.ч. фразой) → метки классов', () => {
  assert.equal(normalizeVlmLabel('Heart'), 'heart')
  assert.equal(normalizeVlmLabel('arrow'), 'arrow')
  assert.equal(normalizeVlmLabel('The main object in the image is a crescent moon.'), 'moon')
  assert.equal(normalizeVlmLabel('The main object in the image is a lightning bolt.'), 'bolt')
  assert.equal(normalizeVlmLabel('The main object in the image is a pentagon.'), 'pentagon')
  assert.equal(normalizeVlmLabel('a red circle'), null)
  assert.equal(normalizeVlmLabel(undefined), null)
})

test('091: cosine/Hopfield-ранжирование, порог и метрики known/unknown', () => {
  const { dataset } = toyDataset()
  const prototypes = prototypesFromDataset(dataset)
  const query = prototypes[0].embedding
  const ranked = cosineScores(prototypes, query)
  assert.equal(ranked[0].label, 'circle')
  assert.ok(ranked[0].score > 0.99)
  const hopfield = hopfieldScores(prototypes, query, 16)
  assert.equal(hopfield.ranked[0].label, 'circle')
  assert.ok(Math.abs(hopfield.ranked.reduce((sum, row) => sum + row.score, 0) - 1) < 1e-9, 'softmax-веса суммируются в 1')
  assert.ok(hopfield.energy < 0)

  // Порог = минимум на калибровке; unknown выше порога → false-recognition.
  assert.equal(calibrateThreshold([0.9, 0.8, 0.85]), 0.8)
  const known = [{ label: 'circle', predicted: 'circle', score: 0.95 }, { label: 'square', predicted: 'circle', score: 0.7 }]
  const unknown = [{ label: 'heart', predicted: 'circle', score: 0.85 }, { label: 'heart', predicted: 'square', score: 0.5 }]
  const metrics = evaluateScores({ labeled: known, unknown, threshold: 0.8, byVariant: true })
  assert.equal(metrics.knownTop1, 0.5)
  assert.equal(metrics.knownAccepted, 0.5)
  assert.equal(metrics.falseRecognition, 0.5)
  assert.equal(metrics.unknownScoreMax, 0.85)
  assert.deepEqual(metrics.byVariant, {}, 'запросы без variant не попадают в byVariant')
  const unknownById = evaluateScores({ labeled: [{ label: 'circle', variant: 'j', predicted: 'circle', score: 0.95 }], unknown: [{ label: 'heart', variant: 'clean', predicted: 'circle', score: 0.5 }], threshold: 0.8, byVariant: true })
  assert.deepEqual(unknownById.byVariant, { j: { n: 1, top1: 1, accepted: 1 } })
})

test('091: EBM/RBM — top-K биты, обучение CD-1 и частичный cue', () => {
  const { dataset } = toyDataset()
  const prototypes = prototypesFromDataset(dataset)
  const dims = topVarianceDims(prototypes.map((prototype) => prototype.embedding), 5)
  assert.equal(dims.length, 5)
  const bits = binarize(prototypes[0].embedding, dims)
  assert.equal(bits.length, 5)
  assert.ok(bits.every((bit) => bit === 1 || bit === -1))
  const ebm = trainEbm(prototypes, { dims: 5, hidden: 4, epochs: 10, lr: 0.05, seed: 3 })
  assert.equal(ebm.patterns.length, prototypes.length)
  assert.equal(ebm.patterns[0].length, 5)
  assert.ok(Number.isFinite(ebm.trainMs))
  const scores = ebmScores(prototypes, ebm, prototypes[1].embedding)
  assert.equal(scores.length, prototypes.length)
  assert.ok(scores[0].score >= 0 && scores[0].score <= 1)
  assert.ok(scores.every((row) => typeof row.label === 'string'))
})

test('091: autoencoder — реконструкция, латентные прототипы, reconstruction score', () => {
  const { dataset, a, b } = toyDataset()
  const prototypes = prototypesFromDataset(dataset)
  const autoencoder = trainAutoencoder([a, b], { hidden: 4, epochs: 12, lr: 0.05, seed: 3 })
  assert.equal(autoencoder.dim, 8)
  assert.equal(autoencoder.hidden, 4)
  assert.equal(autoencoder.encode(a).length, 4)
  assert.equal(autoencoder.decode(autoencoder.encode(a)).length, 8)
  assert.ok(Number.isFinite(autoencoder.loss))
  const result = autoencoderScores(prototypes, autoencoder, b)
  assert.equal(result.ranked.length, prototypes.length)
  assert.equal(result.ranked[0].label, 'square')
  assert.ok(result.reconstruction >= -1 && result.reconstruction <= 1)
})

test('091: линейный адаптер (probe) и forgetting-метрика', () => {
  const examples = [
    { embedding: vec(1, 0, 0, 0), label: 'circle' },
    { embedding: vec(0, 1, 0, 0), label: 'square' },
    { embedding: vec(0, 0, 1, 0), label: 'heart' },
  ]
  const probe = trainLinearProbe(examples, { classes: ['circle', 'square', 'heart'], epochs: 120, lr: 0.5 })
  assert.equal(probe.predict(vec(1, 0, 0, 0)), 'circle')
  assert.equal(probe.predict(vec(0, 0, 1, 0)), 'heart')
  const accuracy = probeAccuracy(probe, [{ embedding: vec(0, 1, 0, 0), label: 'square' }, { embedding: vec(1, 0, 0, 0), label: 'heart' }])
  assert.equal(accuracy, 0.5)
})

test('091: мультитенантная память — изоляция, явный shared, отзыв', () => {
  const { a, b, heart } = toyDataset()
  const tenantA = createVisualMemory({ tenant: 'tenant-a' })
  const tenantB = createVisualMemory({ tenant: 'tenant-b' })
  addVisualPrototype(tenantA, { embedding: a, label: 'circle', source: 'prototype', id: 1 })
  addVisualPrototype(tenantA, { embedding: b, label: 'square', source: 'prototype', id: 2 })
  addVisualPrototype(tenantB, { embedding: heart, label: 'heart', source: 'vlm-fallback', id: 1 })
  const threshold = 0.9
  // Чужой прототип не виден без явного shared.
  assert.equal(queryVisualMemory(tenantA, heart, { threshold }).accepted, false)
  assert.equal(queryVisualMemory(tenantA, a, { threshold }).label, 'circle')
  // Явный shared (includeShared) — виден; origin другого тенанта.
  shareVisualPrototype(tenantB, 1)
  const shared = queryVisualMemory(tenantA, heart, { threshold, includeShared: [tenantB] })
  assert.equal(shared.accepted, true)
  assert.equal(shared.label, 'heart')
  assert.equal(shared.origin, 'tenant-b')
  // Отзыв/удаление — снова не виден.
  removeVisualPrototype(tenantB, 1)
  assert.equal(queryVisualMemory(tenantA, heart, { threshold, includeShared: [tenantB] }).accepted, false)
  // Тенант B сам после удаления ничего не видит.
  assert.equal(queryVisualMemory(tenantB, heart, { threshold }).accepted, false)
})

test('091: VLM fallback — вызов только при отказе памяти, сохранение прототипа, unseen не ложно узнаётся', () => {
  const { dataset, a, b, heart, bolt } = toyDataset()
  const prototypes = prototypesFromDataset(dataset)
  const test = [{ label: 'circle', variant: 'jitter2', embedding: a }, { label: 'square', variant: 'jitter2', embedding: b }]
  const unknown = [
    { label: 'heart', variant: 'clean', embedding: heart },
    { label: 'heart', variant: 'noise25', embedding: heart },
    { label: 'bolt', variant: 'clean', embedding: bolt },
  ]
  const result = simulateFallback({
    prototypes,
    test,
    unknown,
    vlmByClass: new Map([['heart', 'Heart'], ['bolt', 'lightning bolt']]),
    threshold: 0.9,
    learnableClasses: ['heart'],
    unseenClasses: ['bolt'],
  })
  assert.equal(result.knownTest.accepted, 2)
  assert.equal(result.fallback.vlmCalls, 1, 'первый heart → VLM, второй — из памяти')
  assert.equal(result.fallback.vlmLabelAccuracy, 1)
  assert.equal(result.fallback.memoryAnswered, 1)
  assert.equal(result.fallback.labelAccuracyFromMemory, 1)
  assert.equal(result.prototypesAfter, 3)
  assert.equal(result.falseRecognitionAfterLearning.accepted, 0, 'unseen bolt не принят')
  assert.equal(result.falseRecognitionAfterLearning.rate, 0)
})

test('091: threshold sweep — больше принятых → больше false-recognition', () => {
  const { dataset } = toyDataset()
  const prototypes = prototypesFromDataset(dataset)
  const test = [{ label: 'circle', variant: 't', embedding: normalize(vec(1, 0.2, 0, 0, 0, 0, 0, 0)) }]
  const unknown = [{ label: 'heart', variant: 'u', embedding: normalize(vec(0.8, 0.1, 0, 0, 1, 0.2, 0, 0)) }]
  const sweep = thresholdSweep({ thresholds: [0.2, 0.9, 0.99], prototypes, test, unknown })
  assert.equal(sweep.length, 3)
  assert.equal(sweep[0].falseRecognition >= sweep[2].falseRecognition, true)
  assert.equal(sweep.every((row) => row.knownAcceptedShare >= 0 && row.knownAcceptedShare <= 1), true)
})

test('091: runVisualExperiment — сводка по методам/fallback/forgetting/privacy', () => {
  const { dataset } = toyDataset()
  const report = runVisualExperiment(dataset, {
    ebmOptions: { dims: 5, hidden: 4, epochs: 10 },
    autoencoderOptions: { hidden: 4, epochs: 6 },
    probeOptions: { epochs: 20 },
  })
  assert.deepEqual(Object.keys(report.methods), ['cosine', 'hopfield', 'ebm-rbm', 'autoencoder'])
  for (const method of Object.values(report.methods)) {
    assert.equal(typeof method.metrics.knownTop1, 'number')
    assert.equal(typeof method.metrics.falseRecognition, 'number')
    assert.ok(Number.isFinite(method.latencyMs))
    assert.ok(method.memoryBytes > 0)
  }
  assert.equal(report.methods.cosine.metrics.knownTop1, 1)
  assert.equal(report.methods.cosine.metrics.falseRecognition, 0)
  assert.equal(report.fallback.fallback.learnableClasses[0], 'heart')
  assert.equal(report.fallback.falseRecognitionAfterLearning.rate, 0)
  assert.equal(report.forgetting.newClasses.length, 2)
  assert.equal(report.forgetting.classesBefore, 2)
  assert.ok(report.privacy.sharedSees.accepted)
  assert.ok(!report.privacy.isolatedSees.accepted)
})
