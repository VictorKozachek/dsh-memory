#!/usr/bin/env node
/**
 * R&D 085: ассоциативная память (modern Hopfield / классическая Hopfield /
 * маленькая RBM) против cosine top-k как источников кандидатов для verified-wiki.
 *
 * Это ИССЛЕДОВАТЕЛЬСКИЙ скрипт, не production-путь: факты остаются явными
 * verified-записями с источниками; ассоциативный слой (если бы использовался)
 * только предлагал бы кандидатов. Прод-дефолты dsh-memory не меняются, веса
 * моделей не скачиваются (используется только уже имеющийся кэш e5).
 *
 * Режимы:
 *   node scripts/rnd-associative-memory.mjs --mode synthetic   # без модели
 *   DSH_MEMORY_ONNX_HOME=~/dsh-onnx-runtime node scripts/rnd-associative-memory.mjs \
 *     --mode real --cache ~/.dsh/memory/models                 # реальные e5-векторы
 *   node scripts/rnd-associative-memory.mjs --mode both
 *
 * Метрики: recall@1/@3, false-recall (top-1 ≥ порог косинуса на негативах),
 * латентность (µs/запрос), ёмкость (M/D), восстановление частичного/шумного cue.
 *
 * @module scripts/rnd-associative-memory
 */
import { performance } from 'node:perf_hooks'

/** Детерминированный ГПСЧ (mulberry32). */
export function mulberry32(seed = 1) {
  let state = seed >>> 0
  return function next() {
    state += 0x6D2B79F5
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Гауссова выборка (Box–Muller). */
function gaussian(rng) {
  const u = Math.max(1e-12, rng())
  const v = Math.max(1e-12, rng())
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

/** Вектор ±1. */
export function randomSigns(dim, rng) {
  return Float64Array.from({ length: dim }, () => (rng() < 0.5 ? -1 : 1))
}

/** Гауссов вектор. */
export function randomGaussian(dim, rng, sigma = 1) {
  return Float64Array.from({ length: dim }, () => gaussian(rng) * sigma)
}

/** Скалярное произведение. */
export function dot(a, b) {
  let sum = 0
  for (let index = 0; index < a.length; index += 1) sum += a[index] * b[index]
  return sum
}

/** Евклидова норма. */
export function norm(v) {
  let sum = 0
  for (let index = 0; index < v.length; index += 1) sum += v[index] * v[index]
  return Math.sqrt(sum)
}

/** Косинус. */
export function cosine(a, b) {
  const denominator = norm(a) * norm(b)
  return denominator === 0 ? 0 : dot(a, b) / denominator
}

/** Нормированный вектор (копия). */
export function normalized(v) {
  const n = norm(v)
  const output = Float64Array.from(v)
  if (n > 0) for (let index = 0; index < output.length; index += 1) output[index] /= n
  return output
}

/** Softmax с числовой стабильностью. */
export function softmax(logits) {
  if (logits.length === 0) return []
  let max = -Infinity
  for (const value of logits) if (value > max) max = value
  const exps = logits.map((value) => Math.exp(value - max))
  let total = 0
  for (const value of exps) total += value
  return exps.map((value) => (total === 0 ? 0 : value / total))
}

/** Cosine top-k: [{ index, score }] по убыванию. */
export function cosineTopK(patterns, query, k = 3) {
  const scored = patterns.map((pattern, index) => ({ index, score: cosine(query, pattern) }))
  scored.sort((left, right) => right.score - left.score)
  return scored.slice(0, Math.max(0, k))
}

/**
 * Modern Hopfield / dense associative memory (Ramsauer et al., 2020): один шаг
 * обновления — softmax-внимание по паттернам с обратной температурой β.
 * При большом β argmax весов совпадает с cosine-argmax; при малом — смесь
 * (метастабильное состояние). Несколько шагов — итерации к аттрактору.
 *
 * @param {{ patterns: Array<Float64Array>, query: Float64Array, beta?: number, steps?: number }} input — паттерны и cue.
 * @returns {{ weights: number[], order: number[], state: Float64Array, energy: number }} внимание, порядок, состояние, свободная энергия.
 */
export function modernHopfield({ patterns, query, beta = 16, steps = 1 }) {
  if (patterns.length === 0) return { weights: [], order: [], state: Float64Array.from(query), energy: 0 }
  const normalizedPatterns = patterns.map((pattern) => normalized(pattern))
  let state = normalized(query)
  let weights = patterns.map(() => 1 / patterns.length)
  let energy = 0
  for (let step = 0; step < Math.max(1, steps); step += 1) {
    const similarities = normalizedPatterns.map((pattern) => dot(pattern, state))
    const logits = similarities.map((value) => beta * value)
    weights = softmax(logits)
    const next = new Float64Array(state.length)
    for (let patternIndex = 0; patternIndex < normalizedPatterns.length; patternIndex += 1) {
      const weight = weights[patternIndex]
      const pattern = normalizedPatterns[patternIndex]
      for (let index = 0; index < next.length; index += 1) next[index] += weight * pattern[index]
    }
    const n = norm(next)
    if (n > 0) for (let index = 0; index < next.length; index += 1) next[index] /= n
    state = next
    // Свободная энергия шага: E = -1/β · log Σ exp(β·sim).
    const maxLogit = Math.max(...logits)
    const sumExp = logits.reduce((sum, value) => sum + Math.exp(value - maxLogit), 0)
    energy = -(maxLogit + Math.log(sumExp)) / beta
  }
  const order = weights.map((_, index) => index).sort((left, right) => weights[right] - weights[left])
  return { weights, order, state, energy }
}

/**
 * Матрица весов классической Hopfield (Hebb): W = (1/N) Σ ξξᵀ, диагональ 0.
 *
 * @param {Array<Float64Array>} patterns — биполярные паттерны ±1.
 * @returns {Float64Array[]} матрица W (D×D).
 */
export function hebbianWeights(patterns) {
  if (patterns.length === 0) return []
  const dim = patterns[0].length
  const weights = Array.from({ length: dim }, () => new Float64Array(dim))
  for (const pattern of patterns) {
    for (let row = 0; row < dim; row += 1) {
      const rowValue = weights[row]
      for (let col = 0; col < dim; col += 1) rowValue[col] += (pattern[row] * pattern[col]) / dim
    }
  }
  for (let index = 0; index < dim; index += 1) weights[index][index] = 0
  return weights
}

/**
 * Классическая Hopfield: асинхронные обновления sign(W·s) до устойчивого
 * состояния (или лимита шагов). Возвращает восстановленный паттерн.
 *
 * @param {{ patterns: Array<Float64Array>, cue: Float64Array, weights?: Float64Array[], steps?: number }} input — паттерны, cue, опционально W.
 * @returns {{ index: number, state: Float64Array, energy: number, iterations: number }} ближайший паттерн и состояние.
 */
export function hopfieldRecall({ patterns, cue, weights = hebbianWeights(patterns), steps = 30 }) {
  const dim = cue.length
  const state = Float64Array.from(cue)
  for (let index = 0; index < state.length; index += 1) state[index] = state[index] >= 0 ? 1 : -1
  let iterations = 0
  for (let step = 0; step < steps; step += 1) {
    iterations = step + 1
    let changed = false
    for (let row = 0; row < dim; row += 1) {
      let field = 0
      const rowWeights = weights[row]
      for (let col = 0; col < dim; col += 1) field += rowWeights[col] * state[col]
      const next = field >= 0 ? 1 : -1
      if (next !== state[row]) {
        state[row] = next
        changed = true
      }
    }
    if (!changed) break
  }
  // Энергия E = -1/2 sᵀWs (по определению W с диагональю 0).
  let quad = 0
  for (let row = 0; row < dim; row += 1) {
    let field = 0
    const rowWeights = weights[row]
    for (let col = 0; col < dim; col += 1) field += rowWeights[col] * state[col]
    quad += state[row] * field
  }
  const energy = -0.5 * quad
  let best = 0
  let bestScore = -Infinity
  for (let index = 0; index < patterns.length; index += 1) {
    const score = dot(patterns[index], state) / dim
    if (score > bestScore) {
      bestScore = score
      best = index
    }
  }
  return { index: best, state, energy, iterations }
}

/** Сигмоида. */
function sigmoid(value) {
  if (value >= 0) return 1 / (1 + Math.exp(-value))
  const exp = Math.exp(value)
  return exp / (1 + exp)
}

/**
 * Маленькая Bernoulli RBM (restricted Boltzmann machine): обучение CD-1.
 * Только для R&D-эксперимента (pattern completion / denoising).
 *
 * @param {{ patterns: number[][], hidden?: number, epochs?: number, lr?: number, seed?: number, batch?: number }} input — бинарные паттерны 0/1.
 * @returns {{ weights: number[][], visibleBias: number[], hiddenBias: number[], error: number }} модель и ошибка реконструкции.
 */
export function rbmTrain({ patterns, hidden = 16, epochs = 200, lr = 0.1, seed = 1, batch = 0 }) {
  const visible = patterns[0]?.length ?? 0
  const rng = mulberry32(seed)
  const weights = Array.from({ length: visible }, () => Float64Array.from({ length: hidden }, () => gaussian(rng) * 0.01))
  const visibleBias = new Float64Array(visible)
  const hiddenBias = new Float64Array(hidden)
  const hiddenProbs = (visibleSample) => {
    const probs = new Float64Array(hidden)
    for (let h = 0; h < hidden; h += 1) {
      let sum = hiddenBias[h]
      for (let v = 0; v < visible; v += 1) sum += weights[v][h] * visibleSample[v]
      probs[h] = sigmoid(sum)
    }
    return probs
  }
  const visibleProbs = (hiddenSample) => {
    const probs = new Float64Array(visible)
    for (let v = 0; v < visible; v += 1) {
      let sum = visibleBias[v]
      for (let h = 0; h < hidden; h += 1) sum += weights[v][h] * hiddenSample[h]
      probs[v] = sigmoid(sum)
    }
    return probs
  }
  const sample = (probs, generator) => Float64Array.from(probs, (value) => (generator() < value ? 1 : 0))
  let error = 0
  const batchSize = Number.isSafeInteger(batch) && batch > 0 ? batch : patterns.length
  for (let epoch = 0; epoch < epochs; epoch += 1) {
    for (let start = 0; start < patterns.length; start += batchSize) {
      const chunk = patterns.slice(start, start + batchSize)
      for (const data of chunk) {
        const positiveHidden = hiddenProbs(data)
        const negativeVisible = visibleProbs(sample(positiveHidden, rng))
        const negativeHidden = hiddenProbs(negativeVisible)
        for (let v = 0; v < visible; v += 1) {
          visibleBias[v] += lr * (data[v] - negativeVisible[v])
          for (let h = 0; h < hidden; h += 1) {
            weights[v][h] += lr * (data[v] * positiveHidden[h] - negativeVisible[v] * negativeHidden[h])
          }
        }
        for (let h = 0; h < hidden; h += 1) hiddenBias[h] += lr * (positiveHidden[h] - negativeHidden[h])
      }
    }
    if (epoch === epochs - 1) {
      let total = 0
      for (const data of patterns) {
        const probs = visibleProbs(hiddenProbs(data))
        for (let v = 0; v < visible; v += 1) total += (probs[v] - data[v]) ** 2
      }
      error = total / (patterns.length * visible)
    }
  }
  return { weights, visibleBias, hiddenBias, error }
}

/**
 * Восстановление видимого слоя RBM по частично зафиксированным битам (mean-field
 * / Гиббс с клэмпом известных битов).
 *
 * @param {{ model: { weights: number[][], visibleBias: number[], hiddenBias: number[] }, bits: number[], mask: boolean[], steps?: number, seed?: number }} input — модель, cue (0/1), маска известных битов.
 * @returns {number[]} восстановленные вероятности видимых битов.
 */
export function rbmComplete({ model, bits, mask, steps = 30, seed = 1 }) {
  const rng = mulberry32(seed)
  const visible = model.visibleBias.length
  const hidden = model.hiddenBias.length
  const state = Float64Array.from({ length: visible }, (_, index) => (mask[index] ? bits[index] : 0))
  for (let step = 0; step < steps; step += 1) {
    const hiddenSample = new Float64Array(hidden)
    for (let h = 0; h < hidden; h += 1) {
      let sum = model.hiddenBias[h]
      for (let v = 0; v < visible; v += 1) sum += model.weights[v][h] * state[v]
      hiddenSample[h] = rng() < sigmoid(sum) ? 1 : 0
    }
    for (let v = 0; v < visible; v += 1) {
      if (mask[v]) continue
      let sum = model.visibleBias[v]
      for (let h = 0; h < hidden; h += 1) sum += model.weights[v][h] * hiddenSample[h]
      state[v] = sigmoid(sum) > 0.5 ? 1 : 0
    }
  }
  return Array.from(state)
}

/** Декодировать восстановленный бинарный вектор в ближайший паттерн (по совпадению битов). */
export function nearestByBits(patterns, bits) {
  let best = 0
  let bestScore = -Infinity
  for (let index = 0; index < patterns.length; index += 1) {
    let score = 0
    for (let position = 0; position < bits.length; position += 1) if (patterns[index][position] === bits[position]) score += 1
    if (score > bestScore) {
      bestScore = score
      best = index
    }
  }
  return { index: best, score: bestScore / Math.max(1, bits.length) }
}

/** Декодировать вектор в ближайший паттерн (cosine). */
export function nearestByCosine(patterns, query) {
  let best = 0
  let bestScore = -Infinity
  for (let index = 0; index < patterns.length; index += 1) {
    const score = cosine(patterns[index], query)
    if (score > bestScore) {
      bestScore = score
      best = index
    }
  }
  return { index: best, score: bestScore }
}

/** Миллисекунды на операцию (усреднение). */
function elapsedMs(startedAt, operations) {
  return (performance.now() - startedAt) / Math.max(1, operations)
}

/**
 * Синтетическая ёмкость: случайные ±1 паттерны D-мерного пространства, M =
 * ratio·D паттернов, cue = паттерн с шумом (доля перевёрнутых битов).
 * Сравниваются cosine NN, modern Hopfield (β=16, 1 и 5 шагов) и классическая
 * Hopfield (Hebbian, асинхронно).
 *
 * @param {{ dims?: number[], ratios?: number[], noises?: number[], queries?: number, seed?: number }} [options] — параметры.
 * @returns {Array<Record<string, unknown>>} таблица результатов.
 */
export function syntheticCapacity({ dims = [64, 128, 256], ratios = [0.05, 0.1, 0.2, 0.4, 0.8], noises = [0, 0.15, 0.3], queries = 8, seed = 1 } = {}) {
  const rows = []
  for (const dim of dims) {
    for (const ratio of ratios) {
      const count = Math.max(2, Math.round(ratio * dim))
      const rng = mulberry32(seed + dim * 131 + count)
      const patterns = Array.from({ length: count }, () => randomSigns(dim, rng))
      const weights = hebbianWeights(patterns)
      for (const noise of noises) {
        const stats = {
          cosine: { hits: 0, ms: 0 },
          hopfield1: { hits: 0, ms: 0 },
          hopfield5: { hits: 0, ms: 0 },
          hebbian: { hits: 0, ms: 0 },
        }
        for (let q = 0; q < queries; q += 1) {
          const target = q % count
          const cue = Float64Array.from(patterns[target])
          for (let position = 0; position < dim; position += 1) if (rng() < noise) cue[position] *= -1
          let startedAt = performance.now()
          const cosineHit = cosineTopK(patterns, cue, 1)[0].index === target
          stats.cosine.ms += performance.now() - startedAt
          if (cosineHit) stats.cosine.hits += 1
          for (const [name, steps, beta] of [['hopfield1', 1, 16], ['hopfield5', 5, 16]]) {
            startedAt = performance.now()
            const hopfield = modernHopfield({ patterns, query: cue, beta, steps })
            stats[name].ms += performance.now() - startedAt
            if (hopfield.order[0] === target) stats[name].hits += 1
          }
          startedAt = performance.now()
          const recalled = hopfieldRecall({ patterns, cue, weights, steps: 20 })
          stats.hebbian.ms += performance.now() - startedAt
          if (recalled.index === target) stats.hebbian.hits += 1
        }
        const row = { dim, count, load: Number((count / dim).toFixed(2)), noise }
        for (const [name, value] of Object.entries(stats)) {
          row[`${name}_recall`] = Number((value.hits / queries).toFixed(3))
          row[`${name}_ms`] = Number((value.ms / queries).toFixed(3))
        }
        rows.push(row)
      }
    }
  }
  return rows
}

/**
 * Синтетическое восстановление частичного/шумного cue: биполярные паттерны,
 * часть битов маскируется (неизвестна). Сравниваются cosine по известным битам
 * (нормированный nearest-neighbor), классическая Hopfield (Hebbian) и маленькая
 * RBM (обучение CD-1).
 *
 * @param {{ dim?: number, count?: number, hidden?: number, epochs?: number, maskFractions?: number[], trials?: number, seed?: number }} [options] — параметры.
 * @returns {Array<Record<string, unknown>>} таблица.
 */
export function syntheticCompletion({ dim = 32, count = 8, hidden = 16, epochs = 150, maskFractions = [0.2, 0.4, 0.6], trials = 6, seed = 3 } = {}) {
  const rng = mulberry32(seed)
  const patterns = Array.from({ length: count }, () => randomSigns(dim, rng))
  const bits = patterns.map((pattern) => Array.from(pattern, (value) => (value > 0 ? 1 : 0)))
  const weights = hebbianWeights(patterns)
  let startedAt = performance.now()
  const model = rbmTrain({ patterns: bits, hidden, epochs, lr: 0.1, seed: seed + 7 })
  const trainMs = performance.now() - startedAt
  const rows = []
  for (const fraction of maskFractions) {
    const stats = {
      cosine: { hits: 0, ms: 0 },
      hopfield: { hits: 0, ms: 0 },
      rbm: { hits: 0, ms: 0 },
    }
    for (let trial = 0; trial < trials; trial += 1) {
      const target = trial % count
      const mask = Array.from({ length: dim }, (_, position) => rng() < fraction)
      const known = Float64Array.from(patterns[target], (value, position) => (mask[position] ? 0 : value))
      startedAt = performance.now()
      // cosine только по известным битам
      let best = 0
      let bestScore = -Infinity
      for (let index = 0; index < count; index += 1) {
        let sum = 0
        for (let position = 0; position < dim; position += 1) {
          if (mask[position]) continue
          sum += patterns[index][position] * patterns[target][position]
        }
        if (sum > bestScore) {
          bestScore = sum
          best = index
        }
      }
      stats.cosine.ms += performance.now() - startedAt
      if (best === target) stats.cosine.hits += 1

      startedAt = performance.now()
      const recalled = hopfieldRecall({ patterns, cue: known, weights, steps: 20 })
      stats.hopfield.ms += performance.now() - startedAt
      if (recalled.index === target) stats.hopfield.hits += 1

      startedAt = performance.now()
      const filled = rbmComplete({ model, bits: bits[target], mask, steps: 20, seed: seed + trial })
      const decoded = nearestByBits(bits, filled)
      stats.rbm.ms += performance.now() - startedAt
      if (decoded.index === target) stats.rbm.hits += 1
    }
    const row = { dim, count, hidden, trainMs: Number(trainMs.toFixed(1)), maskFraction: fraction }
    for (const [name, value] of Object.entries(stats)) {
      row[`${name}_recall`] = Number((value.hits / trials).toFixed(3))
      row[`${name}_ms`] = Number((value.ms / trials).toFixed(3))
    }
    rows.push(row)
  }
  return { rows, modelError: Number(model.error.toFixed(4)) }
}

/** 4 домена verified-ответов + парафразы/негативы (как в калибровке 082/083). */
export const DOMAIN_FIXTURE = Object.freeze({
  answers: [
    { id: 'law-105', text: 'по какой статье будет проводиться следственное мероприятие, если человек убил другого человека?\nстатья 105 УК РФ (убийство)' },
    { id: 'science-photosynthesis', text: 'Что такое фотосинтез?\nПроцесс, при котором растения за счёт энергии света превращают воду и углекислый газ в глюкозу и кислород.' },
    { id: 'arch-repository', text: 'Зачем нужен слой репозиториев в архитектуре?\nОн отделяет бизнес-логику от доступа к данным: домен не знает про SQL, источник данных заменяется без правки правил.' },
    { id: 'art-mona-lisa', text: 'Кто написал Мону Лизу?\nЛеонардо да Винчи, 1503–1519.' },
  ],
  queries: [
    { text: 'если человек жестоко убил другого, что ему грозит?', target: 'law-105' },
    { text: 'а вот если сосед зашел в дом к соседу и убил его, что ждет убийцу?', target: 'law-105' },
    { text: 'какая статья за кражу?', target: null },
    { text: 'как растения превращают свет в энергию?', target: 'science-photosynthesis' },
    { text: 'как устроена память проекта?', target: null },
    { text: 'какую роль играет repository layer?', target: 'arch-repository' },
    { text: 'сколько будет 47 × 19?', target: null },
    { text: 'кто написал Мону Лизу?', target: 'art-mona-lisa' },
    { text: 'кто автор Джоконды?', target: 'art-mona-lisa' },
    { text: 'кто автор Тайной вечери?', target: null },
    { text: 'какая сейчас погода в Москве?', target: null },
    { text: 'напиши простой Python-скрипт, который читает CSV-файл с колонкой amount и печатает сумму значений', target: null },
  ],
})

/**
 * Реальный эксперимент на e5-векторах: modern Hopfield (β-сетка) vs cosine,
 * плюс шумный cue (гауссов шум к вектору запроса) и «false-recall» на негативах
 * (top-1 ≥ порог косинуса τ).
 *
 * @param {{ provider: { embed: Function }, fixture?: typeof DOMAIN_FIXTURE, betas?: number[], noise?: number[], threshold?: number, steps?: number }} input — провайдер и параметры.
 * @returns {Promise<Record<string, unknown>>} результаты.
 */
export async function realEmbeddingExperiment({ provider, fixture = DOMAIN_FIXTURE, betas = [2, 4, 8, 16], noise = [0, 0.15, 0.3], threshold = 0.85, steps = 3 }) {
  const [answers, queries] = await Promise.all([
    provider.embed(fixture.answers.map((item) => item.text)),
    provider.embed(fixture.queries.map((item) => item.text)),
  ])
  const patterns = answers.vectors
  const targets = fixture.queries.map((query) => (query.target === null ? null : fixture.answers.findIndex((answer) => answer.id === query.target)))
  const positives = targets.map((target, index) => ({ target, index })).filter((item) => item.target !== null)
  const negatives = targets.map((target, index) => ({ target, index })).filter((item) => item.target === null)

  const results = { cosine: {}, hopfield: {}, noisy: {} }
  const rankOrder = (weights) => weights.map((_, index) => index).sort((left, right) => weights[right] - weights[left])

  // Чистые запросы: cosine и Hopfield с β-сеткой.
  const cleanCos = []
  for (const item of positives) {
    const ranked = cosineTopK(patterns, queries.vectors[item.index], patterns.length)
    cleanCos.push({ at1: ranked[0].index === item.target, at3: ranked.slice(0, 3).some((row) => row.index === item.target), top: ranked[0].score })
  }
  results.cosine = {
    recallAt1: Number((cleanCos.filter((item) => item.at1).length / positives.length).toFixed(3)),
    recallAt3: Number((cleanCos.filter((item) => item.at3).length / positives.length).toFixed(3)),
    negativeTop1: negatives.map((item) => Number(cosineTopK(patterns, queries.vectors[item.index], 1)[0].score.toFixed(3))),
    falseRecall: Number((negatives.filter((item) => cosineTopK(patterns, queries.vectors[item.index], 1)[0].score >= threshold).length / Math.max(1, negatives.length)).toFixed(3)),
  }
  results.cosine.negativeTop1Max = Math.max(...results.cosine.negativeTop1)
  for (const beta of betas) {
    let at1 = 0
    let at3 = 0
    const startedAt = performance.now()
    for (const item of positives) {
      const hopfield = modernHopfield({ patterns, query: queries.vectors[item.index], beta, steps })
      if (hopfield.order[0] === item.target) at1 += 1
      if (hopfield.order.slice(0, 3).includes(item.target)) at3 += 1
    }
    const ms = elapsedMs(startedAt, positives.length)
    results.hopfield[`beta${beta}`] = {
      recallAt1: Number((at1 / positives.length).toFixed(3)),
      recallAt3: Number((at3 / positives.length).toFixed(3)),
      msPerQuery: Number(ms.toFixed(3)),
    }
  }

  // Шумный cue: к вектору запроса добавляется гауссов шум (σ относительно
  // среднего |компонента|), сравниваем cosine и Hopfield β=16, 3 шага.
  const scale = Math.sqrt(patterns[0].reduce((sum, value) => sum + value * value, 0) / patterns[0].length)
  for (const sigma of noise) {
    if (sigma === 0) continue
    const rng = mulberry32(9000 + Math.round(sigma * 1000))
    const cosineHits = []
    const hopfieldHits = []
    for (const item of positives) {
      const noisy = Float64Array.from(queries.vectors[item.index], (value) => value + gaussian(rng) * sigma * scale)
      cosineHits.push(cosineTopK(patterns, noisy, patterns.length)[0].index === item.target)
      const hopfield = modernHopfield({ patterns, query: noisy, beta: 16, steps: 3 })
      hopfieldHits.push(hopfield.order[0] === item.target)
    }
    results.noisy[`sigma${sigma}`] = {
      cosineRecallAt1: Number((cosineHits.filter(Boolean).length / positives.length).toFixed(3)),
      hopfieldRecallAt1: Number((hopfieldHits.filter(Boolean).length / positives.length).toFixed(3)),
    }
  }
  return results
}

/** Разобрать аргументы. */
function parseArgs(argv) {
  const options = { mode: 'both', cache: process.env.DSH_MEMORY_MODELS ?? '~/.dsh/memory/models', onnxHome: process.env.DSH_MEMORY_ONNX_HOME ?? '', json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (value === '--mode') options.mode = argv[++index]
    else if (value === '--cache') options.cache = argv[++index]
    else if (value === '--onnx-home') options.onnxHome = argv[++index]
    else if (value === '--json') options.json = true
    else if (value === '--help' || value === '-h') {
      console.log('node scripts/rnd-associative-memory.mjs [--mode synthetic|real|both] [--cache <каталог>] [--onnx-home <каталог>] [--json]')
      process.exit(0)
    } else throw new Error(`неизвестный аргумент ${value}`)
  }
  return options
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.json) {
    // В JSON-режиме печатаем только данные (для отчёта/автоматики).
  }
  console.log('R&D 085: ассоциативная память vs cosine (R&D, не production-путь)')
  const report = {}
  if (options.mode === 'synthetic' || options.mode === 'both') {
    console.log('\n=== Синтетическая ёмкость (случайные ±1 паттерны; recall@1) ===')
    const capacity = syntheticCapacity({ dims: [64, 128], ratios: [0.05, 0.1, 0.2, 0.4, 0.8], noises: [0, 0.15, 0.3], queries: 6 })
    console.table(capacity.map((row) => ({
      D: row.dim, M: row.count, 'M/D': row.load, noise: row.noise,
      cosine: row.cosine_recall, hopfield1: row.hopfield1_recall, hopfield5: row.hopfield5_recall, hebbian: row.hebbian_recall,
      'ms/cos': row.cosine_ms, 'ms/hop': row.hopfield1_ms, 'ms/heb': row.hebbian_ms,
    })))
    report.capacity = capacity

    console.log('\n=== Частичный cue: cosine / классическая Hopfield / RBM (CD-1) ===')
    const completion = syntheticCompletion({ dim: 32, count: 8, hidden: 16, epochs: 150, maskFractions: [0.2, 0.4, 0.6], trials: 6 })
    console.table(completion.rows.map((row) => ({
      'mask, %': Math.round(row.maskFraction * 100),
      cosine: row.cosine_recall, hopfield: row.hopfield_recall, rbm: row.rbm_recall,
      'ms/cos': row.cosine_ms, 'ms/hop': row.hopfield_ms, 'ms/rbm': row.rbm_ms, 'trainMs(RBM)': row.trainMs,
    })))
    console.log('RBM reconstruction error (обучение):', completion.modelError)
    report.completion = completion
  }
  if (options.mode === 'real' || options.mode === 'both') {
    if (options.onnxHome === '') {
      console.log('\n[real] пропущено: нужен --onnx-home или DSH_MEMORY_ONNX_HOME (e5-кэш и рантайм); модель не скачивается')
    } else {
      const { createLocalOnnxProvider } = await import('../packages/dsh-memory-embeddings/lib/providers/local-onnx.js')
      const provider = createLocalOnnxProvider({
        model: 'Xenova/multilingual-e5-small',
        cache_dir: options.cache,
        allow_download: false,
        home: options.onnxHome,
        timeoutMs: 60_000,
      })
      try {
        const real = await realEmbeddingExperiment({ provider })
        console.log('\n=== Реальные e5-векторы: modern Hopfield vs cosine ===')
        console.table([
          { method: 'cosine', 'recall@1': real.cosine.recallAt1, 'recall@3': real.cosine.recallAt3, 'false-recall(τ=0.85)': real.cosine.falseRecall, 'neg top1 max': real.cosine.negativeTop1Max },
          ...Object.entries(real.hopfield).map(([key, value]) => ({ method: `hopfield ${key}`, 'recall@1': value.recallAt1, 'recall@3': value.recallAt3, 'ms/query': value.msPerQuery })),
        ])
        console.log('Шумный cue (σ от среднего |компонента|):', JSON.stringify(real.noisy))
        report.real = real
      } finally {
        provider.close?.()
      }
    }
  }
  if (options.mode !== 'synthetic' && options.mode !== 'real' && options.mode !== 'both') {
    console.error(`неизвестный режим ${options.mode}`)
    process.exit(2)
  }
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  await main()
}
