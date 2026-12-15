#!/usr/bin/env node
/**
 * R&D 091: визуальная ассоциативная память — cosine-прототипы vs modern
 * Hopfield vs EBM (RBM) vs autoencoder-латентности; known/unknown, шум/
 * окклюзия/частичный cue/ракурс; false-recognition; VLM fallback (Janus);
 * добавление прототипов, дообучение линейного классификатора (forgetting),
 * приватность/мультитенантность.
 *
 * Вход — embeddings.json от scripts/rnd-visual-encoder.py (реальные SigLIP-L
 * эмбеддинги синтетических изображений; веса/изображения вне репозитория).
 *
 *   node scripts/rnd-visual-memory.mjs \
 *     --embeddings /tmp/091/embeddings.json --out /tmp/091/report.json
 *
 * Скрипт не меняет прод-код/конфиги и не трогает сервер. Все функции,
 * используемые в прототипе, экспортированы для тестов
 * (test/rnd-visual-memory.test.mjs).
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { cosine, modernHopfield, mulberry32, rbmComplete, rbmTrain } from './rnd-associative-memory.mjs'

const VLM_LABEL_WORDS = Object.freeze({
  heart: 'heart', arrow: 'arrow', moon: 'moon', crescent: 'moon', bolt: 'bolt', lightning: 'bolt', pentagon: 'pentagon',
})

/** Нормализовать ответ VLM в метку класса (или null). */
export function normalizeVlmLabel(answer) {
  const text = String(answer ?? '').toLowerCase()
  for (const [word, label] of Object.entries(VLM_LABEL_WORDS)) {
    if (new RegExp(`(?:^|[^\\p{L}])${word}(?:[^\\p{L}]|$)`, 'u').test(text)) return label
  }
  return null
}

/** Собрать прототипы из формата embeddings.json. */
export function prototypesFromDataset(dataset) {
  return dataset.known.prototypes.map((entry, index) => ({ id: index, label: entry.class, embedding: Float64Array.from(entry.prototype.embedding), source: 'prototype' }))
}

/** Запросы сплита в плоский список. */
export function queriesFromDataset(entries) {
  const rows = []
  for (const entry of entries) {
    for (const query of entry.queries) rows.push({ label: entry.class, variant: query.variant, embedding: Float64Array.from(query.embedding) })
  }
  return rows
}

/** Cosine-ранжирование прототипов. */
export function cosineScores(prototypes, query) {
  return prototypes
    .map((prototype) => ({ id: prototype.id, label: prototype.label, score: cosine(query, prototype.embedding) }))
    .sort((left, right) => right.score - left.score)
}

/** Modern Hopfield: softmax-внимание по прототипам; confidence = max weight. */
export function hopfieldScores(prototypes, query, beta = 16) {
  const result = modernHopfield({ patterns: prototypes.map((prototype) => prototype.embedding), query, beta, steps: 1 })
  const ranked = result.order.map((index) => ({ id: prototypes[index].id, label: prototypes[index].label, score: result.weights[index] }))
  return { ranked, energy: result.energy, state: result.state }
}

/** Top-K измерений с максимальной дисперсией (для бинаризации RBM/EBM). */
export function topVarianceDims(vectors, k = 128) {
  const dim = vectors[0]?.length ?? 0
  const stats = Array.from({ length: dim }, () => ({ index: 0, mean: 0, variance: 0 }))
  for (let d = 0; d < dim; d += 1) {
    let mean = 0
    for (const vector of vectors) mean += vector[d]
    mean /= Math.max(1, vectors.length)
    let variance = 0
    for (const vector of vectors) variance += (vector[d] - mean) ** 2
    stats[d] = { index: d, mean, variance: variance / Math.max(1, vectors.length) }
  }
  return stats.sort((left, right) => right.variance - left.variance).slice(0, Math.min(k, dim)).map((item) => item.index)
}

/** Бинарный код (±1) по выбранным измерениям. */
export function binarize(vector, dims) {
  return dims.map((dim) => (vector[dim] >= 0 ? 1 : -1))
}

/** Обучить EBM (маленькая Bernoulli RBM, CD-1) на бинарных кодах прототипов. */
export function trainEbm(prototypes, { dims = 128, hidden = 32, epochs = 80, lr = 0.05, seed = 1 } = {}) {
  const selected = topVarianceDims(prototypes.map((prototype) => prototype.embedding), dims)
  const patterns = prototypes.map((prototype) => binarize(prototype.embedding, selected).map((bit) => (bit > 0 ? 1 : 0)))
  const started = performance.now()
  const model = rbmTrain({ patterns, hidden, epochs, lr, seed })
  const trainMs = performance.now() - started
  return { selected, patterns, model, trainMs }
}

/**
 * EBM-запрос: 60% битов cue известны, 40% восстанавливаются RBM (частичный
 * зрительный cue); уверенность — доля совпавших битов с ближайшим прототипом.
 */
export function ebmScores(prototypes, ebm, query, { knownFraction = 0.6 } = {}) {
  const rng = mulberry32(12345)
  const bits = binarize(query, ebm.selected).map((bit) => (bit > 0 ? 1 : 0))
  const mask = bits.map(() => rng() < knownFraction)
  const completed = rbmComplete({ model: ebm.model, bits, mask, steps: 20, seed: 7 })
  const ranked = prototypes.map((prototype, index) => {
    const pattern = ebm.patterns[index]
    let matches = 0
    for (let position = 0; position < completed.length; position += 1) {
      const left = pattern[position]
      if ((left === 1 ? 1 : 0) === (completed[position] > 0.5 ? 1 : 0)) matches += 1
    }
    return { id: prototype.id, label: prototype.label, score: matches / Math.max(1, completed.length) }
  }).sort((left, right) => right.score - left.score)
  return ranked
}

/** Маленький autoencoder (D→H tanh→D) на известных эмбеддингах. */
export function trainAutoencoder(vectors, { hidden = 32, epochs = 60, lr = 0.02, seed = 1 } = {}) {
  const rng = mulberry32(seed)
  const dim = vectors[0].length
  const w1 = Array.from({ length: dim }, () => Float64Array.from({ length: hidden }, () => (rng() - 0.5) * 0.1))
  const b1 = new Float64Array(hidden)
  const w2 = Array.from({ length: hidden }, () => Float64Array.from({ length: dim }, () => (rng() - 0.5) * 0.1))
  const b2 = new Float64Array(dim)
  const inputs = vectors.map((vector) => Float64Array.from(vector))
  const started = performance.now()
  const encode = (vector) => {
    const latent = new Float64Array(hidden)
    for (let h = 0; h < hidden; h += 1) {
      let sum = b1[h]
      for (let d = 0; d < dim; d += 1) sum += vector[d] * w1[d][h]
      latent[h] = Math.tanh(sum)
    }
    return latent
  }
  const decode = (latent) => {
    const recon = new Float64Array(dim)
    for (let d = 0; d < dim; d += 1) {
      let sum = b2[d]
      for (let h = 0; h < hidden; h += 1) sum += latent[h] * w2[h][d]
      recon[d] = sum
    }
    return recon
  }
  let loss = 0
  for (let epoch = 0; epoch < epochs; epoch += 1) {
    const gradW1 = Array.from({ length: dim }, () => new Float64Array(hidden))
    const gradB1 = new Float64Array(hidden)
    const gradW2 = Array.from({ length: hidden }, () => new Float64Array(dim))
    const gradB2 = new Float64Array(dim)
    loss = 0
    for (const vector of inputs) {
      const latent = encode(vector)
      const recon = decode(latent)
      const err = new Float64Array(dim)
      for (let d = 0; d < dim; d += 1) {
        const diff = (recon[d] - vector[d]) / inputs.length
        err[d] = (2 * diff) / dim
        loss += diff * diff * dim / inputs.length
        gradB2[d] += err[d]
        for (let h = 0; h < hidden; h += 1) gradW2[h][d] += latent[h] * err[d]
      }
      for (let h = 0; h < hidden; h += 1) {
        let sum = 0
        for (let d = 0; d < dim; d += 1) sum += err[d] * w2[h][d]
        const dh = sum * (1 - latent[h] * latent[h])
        gradB1[h] += dh
        for (let d = 0; d < dim; d += 1) gradW1[d][h] += vector[d] * dh
      }
    }
    for (let d = 0; d < dim; d += 1) {
      b2[d] -= lr * gradB2[d]
      for (let h = 0; h < hidden; h += 1) { w1[d][h] -= lr * gradW1[d][h]; w2[h][d] -= lr * gradW2[h][d] }
    }
    for (let h = 0; h < hidden; h += 1) b1[h] -= lr * gradB1[h]
  }
  const trainMs = performance.now() - started
  return { hidden, dim, w1, b1, w2, b2, encode, decode, trainMs, loss, params: dim * hidden * 2 + hidden + dim }
}

/** Запрос к автоэнкодеру: латентные прототипы + reconstruction cosine. */
export function autoencoderScores(prototypes, autoencoder, query) {
  const latent = autoencoder.encode(query)
  const recon = autoencoder.decode(latent)
  const reconstruction = cosine(query, recon)
  const ranked = prototypes.map((prototype) => {
    const prototypeLatent = autoencoder.encode(prototype.embedding)
    return { id: prototype.id, label: prototype.label, score: cosine(latent, prototypeLatent) }
  }).sort((left, right) => right.score - left.score)
  return { ranked, reconstruction }
}

/** Порог: минимальный score на calibration-запросах (100% recall на калибровке). */
export function calibrateThreshold(scores) {
  return Math.min(...scores)
}

/** Посчитать метрики метода по test/unknown. */
export function evaluateScores({ labeled, unknown, threshold, byVariant = false }) {
  const knownRows = labeled.map((item) => ({ ...item, accepted: item.score >= threshold, correct: item.predicted === item.label }))
  const unknownRows = unknown.map((item) => ({ ...item, accepted: item.score >= threshold, correct: item.predicted === item.label }))
  const stat = {
    threshold,
    known: knownRows.length,
    knownTop1: knownRows.filter((row) => row.correct).length / Math.max(1, knownRows.length),
    knownAccepted: knownRows.filter((row) => row.accepted).length / Math.max(1, knownRows.length),
    knownAcceptedCorrect: knownRows.filter((row) => row.accepted && row.correct).length / Math.max(1, knownRows.length),
    knownRejected: knownRows.filter((row) => !row.accepted).length,
    falseRecognition: unknownRows.filter((row) => row.accepted).length / Math.max(1, unknownRows.length),
    falseRecognitionCount: unknownRows.filter((row) => row.accepted).length,
    unknown: unknownRows.length,
    unknownScoreMin: Math.min(...unknownRows.map((row) => row.score)),
    unknownScoreMax: Math.max(...unknownRows.map((row) => row.score)),
    knownScoreMin: Math.min(...knownRows.map((row) => row.score)),
    knownScoreMean: knownRows.reduce((sum, row) => sum + row.score, 0) / Math.max(1, knownRows.length),
  }
  if (byVariant) {
    stat.byVariant = {}
    for (const row of knownRows) {
      if (row.variant === undefined) continue
      const bucket = (stat.byVariant[row.variant] ??= { n: 0, top1: 0, accepted: 0 })
      bucket.n += 1
      if (row.correct) bucket.top1 += 1
      if (row.accepted) bucket.accepted += 1
    }
    for (const bucket of Object.values(stat.byVariant)) {
      bucket.top1 = Number((bucket.top1 / bucket.n).toFixed(3))
      bucket.accepted = Number((bucket.accepted / bucket.n).toFixed(3))
    }
  }
  return stat
}

/** Единый прогон метода: калибровка, test, unknown, латентность. */
export function runMethod({ name, prototypes, calibration, test, unknown, scoreFn, extra = {}, repeats = 3 }) {
  const score = (query) => {
    const result = scoreFn(query.embedding)
    return { ranked: result.ranked, meta: result }
  }
  const calibrationScores = calibration.map((query) => score(query))
  const threshold = calibrateThreshold(calibrationScores.map((item) => item.ranked[0].score))
  const labeled = test.map((query) => {
    const result = score(query)
    return { label: query.label, variant: query.variant, predicted: result.ranked[0].label, score: result.ranked[0].score }
  })
  const unknownScored = unknown.map((query) => {
    const result = score(query)
    return { label: query.label, variant: query.variant, predicted: result.ranked[0].label, score: result.ranked[0].score }
  })
  const metrics = evaluateScores({ labeled, unknown: unknownScored, threshold, byVariant: true })
  const started = performance.now()
  let total = 0
  for (let repeat = 0; repeat < repeats; repeat += 1) {
    for (const query of [...test, ...unknown]) { score(query); total += 1 }
  }
  const latencyMs = (performance.now() - started) / Math.max(1, total)
  const memoryBytes = prototypes.length * (prototypes[0]?.embedding.length ?? 0) * 4
  return {
    name,
    ...extra,
    calibrationThreshold: threshold,
    calibrationRecall: calibrationScores.filter((item) => item.ranked[0].score >= threshold).length / Math.max(1, calibrationScores.length),
    metrics: { ...metrics, calibrationRecall: calibrationScores.filter((item) => item.ranked[0].score >= threshold).length / Math.max(1, calibrationScores.length) },
    latencyMs: Number(latencyMs.toFixed(4)),
    memoryBytes,
  }
}

/** Мультитенантная память: прототип виден только своему тенанту или явно shared. */
export function createVisualMemory({ tenant }) {
  return { tenant, prototypes: [], nextId: 1, sharedPrototypes: [] }
}

export function addVisualPrototype(memory, { embedding, label, source = 'vlm-fallback', shared = false, id = null }) {
  const record = { id: id ?? memory.nextId++, label, embedding: Float64Array.from(embedding), source, tenant: memory.tenant, shared: Boolean(shared) }
  memory.prototypes.push(record)
  if (shared) memory.sharedPrototypes.push(record)
  return record
}

/** Поиск по памяти тенанта (+ явно shared, если includeShared). */
export function queryVisualMemory(memory, embedding, { threshold = 0.9, includeShared = [] } = {}) {
  const candidates = [
    ...memory.prototypes.map((prototype) => ({ ...prototype, origin: memory.tenant })),
    ...includeShared.flatMap((other) => other.sharedPrototypes ?? []).filter((prototype) => prototype.tenant !== memory.tenant).map((prototype) => ({ ...prototype, origin: prototype.tenant })),
  ]
  if (candidates.length === 0) return { accepted: false, label: null, score: -1, origin: null }
  const ranked = candidates.map((prototype) => ({ ...prototype, score: cosine(embedding, prototype.embedding) })).sort((left, right) => right.score - left.score)
  const best = ranked[0]
  return { accepted: best.score >= threshold, label: best.label, score: best.score, origin: best.origin, id: best.id }
}

export function shareVisualPrototype(memory, prototypeId) {
  const prototype = memory.prototypes.find((item) => item.id === prototypeId)
  if (prototype === undefined) return null
  prototype.shared = true
  if (!memory.sharedPrototypes.includes(prototype)) memory.sharedPrototypes.push(prototype)
  return prototype
}

export function removeVisualPrototype(memory, prototypeId) {
  memory.prototypes = memory.prototypes.filter((item) => item.id !== prototypeId)
  memory.sharedPrototypes = memory.sharedPrototypes.filter((item) => item.id !== prototypeId)
}

/** Латентный прототип-ответ (для отчёта). */
function bestLabel(ranked) { return ranked[0]?.label ?? null }

/** Softmax-линейный классификатор (адаптер): обучение на verified-примерах. */
export function trainLinearProbe(examples, { classes, epochs = 200, lr = 0.05 } = {}) {
  const dim = examples[0].embedding.length
  const index = new Map(classes.map((label, position) => [label, position]))
  const weights = Array.from({ length: classes.length }, () => new Float64Array(dim))
  const bias = new Float64Array(classes.length)
  const inputs = examples.map((example) => ({ x: Float64Array.from(example.embedding), y: index.get(example.label) }))
  const started = performance.now()
  for (let epoch = 0; epoch < epochs; epoch += 1) {
    const gradW = Array.from({ length: classes.length }, () => new Float64Array(dim))
    const gradB = new Float64Array(classes.length)
    for (const { x, y } of inputs) {
      const logits = new Array(classes.length).fill(0)
      for (let c = 0; c < classes.length; c += 1) {
        let sum = bias[c]
        for (let d = 0; d < dim; d += 1) sum += weights[c][d] * x[d]
        logits[c] = sum
      }
      const max = Math.max(...logits)
      const exponentials = logits.map((value) => Math.exp(value - max))
      const sum = exponentials.reduce((total, value) => total + value, 0)
      for (let c = 0; c < classes.length; c += 1) {
        const error = exponentials[c] / sum - (c === y ? 1 : 0)
        gradB[c] += error / inputs.length
        for (let d = 0; d < dim; d += 1) gradW[c][d] += (error * x[d]) / inputs.length
      }
    }
    for (let c = 0; c < classes.length; c += 1) {
      bias[c] -= lr * gradB[c]
      for (let d = 0; d < dim; d += 1) weights[c][d] -= lr * gradW[c][d]
    }
  }
  const trainMs = performance.now() - started
  const predict = (embedding) => {
    let best = 0
    let bestScore = -Infinity
    for (let c = 0; c < classes.length; c += 1) {
      let sum = bias[c]
      for (let d = 0; d < dim; d += 1) sum += weights[c][d] * embedding[d]
      if (sum > bestScore) { bestScore = sum; best = c }
    }
    return classes[best]
  }
  return { classes, predict, trainMs, params: classes.length * dim + classes.length }
}

/** Accuracy классификатора на labeled-запросах. */
export function probeAccuracy(probe, labeled) {
  return labeled.filter((item) => probe.predict(item.embedding) === item.label).length / Math.max(1, labeled.length)
}

/** Сетка порогов для cosine: trade-off «доля без большой модели ↔ false-recognition». */
export function thresholdSweep({ thresholds, prototypes, test, unknown }) {
  const score = (query) => {
    const ranked = cosineScores(prototypes, query.embedding)
    return { label: query.label, predicted: ranked[0]?.label ?? null, score: ranked[0]?.score ?? -1 }
  }
  const testScores = test.map(score)
  const unknownScores = unknown.map(score)
  return thresholds.map((threshold) => {
    const accepted = testScores.filter((row) => row.score >= threshold)
    const falseRows = unknownScores.filter((row) => row.score >= threshold)
    return {
      threshold,
      knownAcceptedShare: Number((accepted.length / Math.max(1, testScores.length)).toFixed(3)),
      knownAcceptedCorrectShare: Number((accepted.filter((row) => row.predicted === row.label).length / Math.max(1, testScores.length)).toFixed(3)),
      falseRecognition: Number((falseRows.length / Math.max(1, unknownScores.length)).toFixed(3)),
    }
  })
}

/** VLM fallback-симуляция: память → VLM (только при отказе) → сохранение прототипа. */
export function simulateFallback({ prototypes, test, unknown, vlmByClass, threshold, learnableClasses, unseenClasses, scoreFn = cosineScores }) {
  const memory = prototypes.map((prototype) => ({ ...prototype }))
  const calls = []
  let fallbackCorrect = 0
  let fallbackTotal = 0
  let memoryAnswered = 0
  let memoryCorrect = 0
  let memoryTotal = 0
  const unknownByClass = new Map()
  for (const query of unknown) {
    if (!unknownByClass.has(query.label)) unknownByClass.set(query.label, [])
    unknownByClass.get(query.label).push(query)
  }
  const unknownOrder = [...unknownByClass.keys()]
  for (const label of unknownOrder) {
    const queries = unknownByClass.get(label)
    if (unseenClasses.includes(label)) continue
    for (const query of queries) {
      const ranked = scoreFn(memory, query.embedding)
      const best = ranked[0]
      memoryTotal += 1
      if (best !== undefined && best.score >= threshold) {
        memoryAnswered += 1
        if (best.label === label) memoryCorrect += 1
        continue
      }
      // отказ памяти → VLM fallback; метка из ответа VLM (trust/авто-сохранение).
      fallbackTotal += 1
      const answer = vlmByClass.get(label) ?? null
      const vlmLabel = normalizeVlmLabel(answer) ?? 'unlabeled'
      if (vlmLabel === label) fallbackCorrect += 1
      calls.push({ class: label, vlmAnswer: answer, storedLabel: vlmLabel })
      memory.push({ id: memory.length, label: vlmLabel, embedding: query.embedding, source: 'vlm-fallback' })
    }
  }
  const unseen = unknown.filter((query) => unseenClasses.includes(query.label))
  const unseenAccepted = unseen.filter((query) => {
    const ranked = scoreFn(memory, query.embedding)
    return ranked[0] !== undefined && ranked[0].score >= threshold
  }).length
  const knownRows = test.map((query) => {
    const ranked = scoreFn(memory, query.embedding)
    return { matched: ranked[0] !== undefined && ranked[0].score >= threshold, correct: ranked[0]?.label === query.label }
  })
  const knownAccepted = knownRows.filter((row) => row.matched).length
  const knownCorrect = knownRows.filter((row) => row.matched && row.correct).length
  const total = test.length + unknown.filter((query) => learnableClasses.includes(query.label)).length
  return {
    threshold,
    prototypesBefore: prototypes.length,
    prototypesAfter: memory.length,
    knownTest: { total: test.length, accepted: knownAccepted, acceptedCorrect: knownCorrect, shareWithoutVlm: knownAccepted / Math.max(1, test.length) },
    fallback: {
      learnableClasses,
      queries: unknown.filter((query) => learnableClasses.includes(query.label)).length,
      vlmCalls: fallbackTotal,
      vlmLabelCorrect: fallbackCorrect,
      vlmLabelAccuracy: fallbackCorrect / Math.max(1, fallbackTotal),
      calls,
      memoryAnswered,
      memoryCorrect,
      labelAccuracyFromMemory: memoryCorrect / Math.max(1, memoryAnswered),
      shareWithoutVlm: (knownAccepted + memoryAnswered) / Math.max(1, total),
    },
    unseenClasses,
    falseRecognitionAfterLearning: { unseenQueries: unseen.length, accepted: unseenAccepted, rate: unseenAccepted / Math.max(1, unseen.length) },
  }
}

/** Основной эксперимент по embeddings.json. */
export function runVisualExperiment(dataset, { ebmOptions = {}, autoencoderOptions = {}, probeOptions = {} } = {}) {
  const prototypes = prototypesFromDataset(dataset)
  const calibration = queriesFromDataset(dataset.known.calibration)
  const test = queriesFromDataset(dataset.known.test)
  const unknown = queriesFromDataset(dataset.unknown)
  const vlmByClass = new Map((dataset.vlm ?? []).map((item) => [item.class, item.answer]))
  const dim = prototypes[0].embedding.length

  // 1) cosine
  const cosineResult = runMethod({
    name: 'cosine',
    prototypes, calibration, test, unknown,
    scoreFn: (embedding) => ({ ranked: cosineScores(prototypes, embedding) }),
  })

  // 2) modern Hopfield (β=16, 1 шаг): confidence = max attention weight
  const hopfieldResult = runMethod({
    name: 'hopfield',
    prototypes, calibration, test, unknown,
    scoreFn: (embedding) => { const result = hopfieldScores(prototypes, embedding, 16); return { ranked: result.ranked, energy: result.energy } },
    extra: { beta: 16, steps: 1 },
  })

  // 3) EBM/RBM на top-128 битах, 60% cue известно, 40% восстанавливается
  const ebm = trainEbm(prototypes, { dims: 128, hidden: 32, epochs: 80, lr: 0.05, seed: 1, ...ebmOptions })
  const ebmResult = runMethod({
    name: 'ebm-rbm',
    prototypes, calibration, test, unknown,
    scoreFn: (embedding) => ({ ranked: ebmScores(prototypes, ebm, embedding) }),
    extra: {
      bits: 128, hidden: 32, epochs: 80, cueKnownFraction: 0.6,
      trainMs: Number(ebm.trainMs.toFixed(1)),
      params: ebm.selected.length * 32 + 32 + ebm.selected.length,
      memoryBytes: prototypes.length * dim * 4 + (ebm.selected.length * 32 + 32 + ebm.selected.length) * 4,
    },
  })

  // 4) autoencoder-латентности на известных эмбеддингах
  const autoencoder = trainAutoencoder([...prototypes, ...calibration].map((item) => item.embedding), { hidden: 32, epochs: 60, lr: 0.02, seed: 1, ...autoencoderOptions })
  const aeResult = runMethod({
    name: 'autoencoder',
    prototypes, calibration, test, unknown,
    scoreFn: (embedding) => autoencoderScores(prototypes, autoencoder, embedding),
    extra: {
      hidden: 32, epochs: 60, trainMs: Number(autoencoder.trainMs.toFixed(1)),
      reconstructionLoss: Number(autoencoder.loss.toFixed(4)),
      params: autoencoder.params,
      memoryBytes: prototypes.length * dim * 4 + autoencoder.params * 8,
    },
  })

  // 5) VLM fallback: 3 unknown-класса доучиваются из VLM, 2 остаются unseen.
  const unknownClasses = dataset.unknown.map((entry) => entry.class)
  const learnableClasses = unknownClasses.slice(0, 3)
  const unseenClasses = unknownClasses.slice(3)
  const fallback = simulateFallback({
    prototypes,
    test,
    unknown,
    vlmByClass,
    threshold: cosineResult.metrics.threshold,
    learnableClasses,
    unseenClasses,
  })

  // 6) Forgetting: линейный классификатор (адаптер) до/после добавления новых классов.
  const classesBefore = prototypes.map((prototype) => prototype.label)
  const probeBefore = trainLinearProbe(
    [...prototypes, ...calibration].map((item) => ({ embedding: item.embedding, label: item.label })),
    { classes: classesBefore, epochs: 200, lr: 0.05, ...probeOptions },
  )
  const oldTest = test.map((query) => ({ embedding: query.embedding, label: query.label }))
  const accuracyBefore = probeAccuracy(probeBefore, oldTest)
  const newExamples = []
  for (const entry of dataset.unknown) {
    if (!learnableClasses.includes(entry.class)) continue
    const query = entry.queries.find((item) => item.variant === 'clean') ?? entry.queries[0]
    newExamples.push({ embedding: Float64Array.from(query.embedding), label: entry.class })
  }
  const probeAfter = trainLinearProbe(
    [...prototypes, ...calibration, ...newExamples].map((item) => ({ embedding: item.embedding, label: item.label })),
    { classes: [...classesBefore, ...learnableClasses], epochs: 200, lr: 0.05, ...probeOptions },
  )
  const accuracyAfter = probeAccuracy(probeAfter, oldTest)

  // 7) Приватность/мультитенантность (демонстрация на реальных эмбеддингах).
  const tenantA = createVisualMemory({ tenant: 'tenant-a' })
  const tenantB = createVisualMemory({ tenant: 'tenant-b' })
  const protoCircle = prototypes.find((prototype) => prototype.label === 'circle')
  const protoSquare = prototypes.find((prototype) => prototype.label === 'square')
  const heartEntry = dataset.unknown.find((entry) => entry.class === 'heart') ?? dataset.unknown[0]
  const arrowEntry = dataset.unknown.find((entry) => entry.class === 'arrow') ?? dataset.unknown[1] ?? dataset.unknown[0]
  const heartEmbedding = Float64Array.from(heartEntry.queries[0].embedding)
  const arrowEmbedding = Float64Array.from(arrowEntry.queries[0].embedding)
  addVisualPrototype(tenantA, { embedding: protoCircle.embedding, label: 'circle', source: 'prototype', id: 1 })
  addVisualPrototype(tenantA, { embedding: protoSquare.embedding, label: 'square', source: 'prototype', id: 2 })
  addVisualPrototype(tenantB, { embedding: heartEmbedding, label: 'heart', source: 'prototype', id: 1 })
  addVisualPrototype(tenantB, { embedding: arrowEmbedding, label: 'arrow', source: 'prototype', id: 2 })
  const privacyThreshold = cosineResult.metrics.threshold
  const isolated = queryVisualMemory(tenantA, heartEmbedding, { threshold: privacyThreshold })
  shareVisualPrototype(tenantB, 1)
  const shared = queryVisualMemory(tenantA, heartEmbedding, { threshold: privacyThreshold, includeShared: [tenantB] })
  removeVisualPrototype(tenantB, 1)
  const revoked = queryVisualMemory(tenantA, heartEmbedding, { threshold: privacyThreshold, includeShared: [tenantB] })
  const privacy = {
    threshold: privacyThreshold,
    isolatedSees: isolated,
    sharedSees: { accepted: shared.accepted, label: shared.label, origin: shared.origin },
    afterRevoke: { accepted: revoked.accepted, label: revoked.label },
    note: 'изображения не хранятся — только embeddings; shared только после явного shareVisualPrototype; remove/revoke удаляет прототип',
  }

  return {
    meta: { ...dataset.meta, dim, methods: ['cosine', 'hopfield', 'ebm-rbm', 'autoencoder'], fallbackMethod: 'cosine' },
    counts: { prototypes: prototypes.length, calibration: calibration.length, test: test.length, unknown: unknown.length },
    methods: {
      cosine: cosineResult,
      hopfield: hopfieldResult,
      'ebm-rbm': ebmResult,
      autoencoder: aeResult,
    },
    fallback,
    thresholdSweep: thresholdSweep({
      thresholds: [0.80, 0.82, 0.84, 0.86, 0.876, 0.90, 0.92, 0.94, 0.96],
      prototypes, test, unknown,
    }),
    forgetting: {
      classesBefore: classesBefore.length,
      classesAfter: classesBefore.length + learnableClasses.length,
      newClasses: learnableClasses,
      oldTestAccuracyBefore: accuracyBefore,
      oldTestAccuracyAfter: accuracyAfter,
      delta: accuracyAfter - accuracyBefore,
      probeTrainMsBefore: Number(probeBefore.trainMs.toFixed(1)),
      probeTrainMsAfter: Number(probeAfter.trainMs.toFixed(1)),
      note: 'линейный адаптер (softmax) на prototypes+calibration; после добавления 3 VLM-классов — переобучение на old+new',
    },
    privacy,
  }
}

function parseArgs(argv) {
  const args = {}
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]
    if (key.startsWith('--')) args[key.slice(2)] = argv[index + 1]
  }
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.embeddings === undefined) {
    console.error('usage: node scripts/rnd-visual-memory.mjs --embeddings <embeddings.json> [--out report.json]')
    process.exit(2)
  }
  const dataset = JSON.parse(readFileSync(args.embeddings, 'utf8'))
  const report = runVisualExperiment(dataset)
  if (args.out !== undefined) writeFileSync(args.out, JSON.stringify(report, null, 2))
  console.log('=== 091: визуальная ассоциативная память (SigLIP-L/16-384, 1024-d) ===')
  console.log(`изображений: prototype ${report.counts.prototypes}, calibration ${report.counts.calibration}, test ${report.counts.test}, unknown ${report.counts.unknown}`)
  console.log('\nметод        threshold  top1   accepted  false-recog  мс/запрос  память(КБ)')
  for (const [name, method] of Object.entries(report.methods)) {
    const m = method.metrics
    console.log(`${name.padEnd(12)} ${m.threshold.toFixed(3).padStart(7)}  ${m.knownTop1.toFixed(3)}  ${m.knownAccepted.toFixed(3)}     ${m.falseRecognition.toFixed(3)}       ${method.latencyMs.toFixed(3).padStart(7)}   ${(method.memoryBytes / 1024).toFixed(1)}`)
  }
  console.log('\ncosine по вариантам:', JSON.stringify(report.methods.cosine.metrics.byVariant))
  console.log('hopfield по вариантам:', JSON.stringify(report.methods.hopfield.metrics.byVariant))
  console.log('ebm по вариантам:', JSON.stringify(report.methods['ebm-rbm'].metrics.byVariant))
  console.log('autoencoder по вариантам:', JSON.stringify(report.methods.autoencoder.metrics.byVariant))
  console.log('threshold sweep (cosine):', JSON.stringify(report.thresholdSweep))
  console.log('\nVLM fallback:', JSON.stringify({ ...report.fallback, fallback: { ...report.fallback.fallback, calls: report.fallback.fallback.calls.length } }))
  console.log('forgetting:', JSON.stringify(report.forgetting))
  console.log('privacy:', JSON.stringify(report.privacy))
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  await main()
}
