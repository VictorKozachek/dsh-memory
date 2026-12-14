#!/usr/bin/env node
/**
 * Обучение retrieval-guard для semantic-L1 (задача 086).
 *
 * Данные: `data/retrieval-guard-v1.json` (verified-Q&A по доменам + парафразы +
 * hard negatives + несвязанные; групповой split по ответам train/test).
 * Признаки: `lib/retrieval-guard.js` (косинус e5-канала + лексика + числа +
 * признак кодового ответа). Модель: логистическая регрессия (IRLS, L2).
 * Веса модели пишутся ВНЕ репозитория (по умолчанию
 * `~/.dsh/memory/models/retrieval-guard/guard-e5-small-v1.json`); в git —
 * только скрипт, датасет и отчёт.
 *
 *   DSH_MEMORY_ONNX_HOME=~/dsh-onnx-runtime node scripts/train-retrieval-guard.mjs \
 *     --cache ~/.dsh/memory/models --out /tmp/guard-e5-small-v1.json
 *
 * @module scripts/train-retrieval-guard
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { GUARD_FEATURE_NAMES, extractGuardFeatures, guardProbability, parseGuardModel } from '../lib/retrieval-guard.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_DATASET = join(ROOT, 'data', 'retrieval-guard-v1.json')
const DEFAULT_OUT = join(homedir(), '.dsh', 'memory', 'models', 'retrieval-guard', 'guard-e5-small-v1.json')
const E5_MODEL = 'Xenova/multilingual-e5-small'

/** Секретные паттерны, которых не должно быть в датасете. */
const SECRET_PATTERN = /(?:sk-[A-Za-z0-9]{16,}|api[_-]?key\s*[:=]|BEGIN (?:RSA|EC|OPENSSH) PRIVATE KEY|password\s*[:=]|secret\s*[:=])/iu

/**
 * Проверить датасет guard (086): структура, ссылки, split, отсутствие секретов.
 *
 * @param {unknown} dataset — JSON датасета.
 * @returns {{ answers: number, paraphrases: number, hardNegatives: number, unrelated: number }} размеры.
 */
export function validateGuardDataset(dataset) {
  if (dataset === null || typeof dataset !== 'object' || Array.isArray(dataset)) throw new TypeError('guard-dataset: ожидался объект')
  if (typeof dataset.version !== 'string' || dataset.version === '') throw new TypeError('guard-dataset: нужна версия')
  if (!Array.isArray(dataset.answers) || dataset.answers.length < 2) throw new TypeError('guard-dataset: нужен список answers (≥2)')
  if (!Array.isArray(dataset.paraphrases)) throw new TypeError('guard-dataset: нужен список paraphrases')
  if (!Array.isArray(dataset.hardNegatives)) throw new TypeError('guard-dataset: нужен список hardNegatives')
  if (!Array.isArray(dataset.unrelated)) throw new TypeError('guard-dataset: нужен список unrelated')
  const answers = new Map()
  for (const answer of dataset.answers) {
    if (typeof answer?.id !== 'string' || answer.id === '') throw new TypeError('guard-dataset: answer без id')
    if (answers.has(answer.id)) throw new TypeError(`guard-dataset: дубль answer.id ${answer.id}`)
    if (typeof answer.title !== 'string' || answer.title.trim() === '' || typeof answer.text !== 'string' || answer.text.trim() === '') {
      throw new TypeError(`guard-dataset: answer ${answer.id} без title/text`)
    }
    if (answer.split !== 'train' && answer.split !== 'test') throw new TypeError(`guard-dataset: answer ${answer.id}: split должен быть train|test`)
    answers.set(answer.id, answer)
  }
  let trainAnswers = 0
  let testAnswers = 0
  for (const answer of dataset.answers) {
    if (answer.split === 'train') trainAnswers += 1
    else testAnswers += 1
  }
  if (trainAnswers === 0 || testAnswers === 0) throw new TypeError('guard-dataset: нужны ответы в обоих split (train и test)')
  const seenParaphrase = new Set()
  for (const item of dataset.paraphrases) {
    if (!answers.has(item?.answerId)) throw new TypeError(`guard-dataset: парафраз ссылается на неизвестный answer ${item?.answerId}`)
    if (typeof item?.query !== 'string' || item.query.trim() === '') throw new TypeError('guard-dataset: парафраз без query')
    const key = `${item.answerId}\u0000${item.query.trim().toLowerCase()}`
    if (seenParaphrase.has(key)) throw new TypeError(`guard-dataset: дубль парафраза ${item.query}`)
    seenParaphrase.add(key)
  }
  for (const item of dataset.hardNegatives) {
    if (!answers.has(item?.candidateId)) throw new TypeError(`guard-dataset: hard negative ссылается на неизвестный answer ${item?.candidateId}`)
    if (typeof item?.query !== 'string' || item.query.trim() === '') throw new TypeError('guard-dataset: hard negative без query')
    if (item.split !== 'train' && item.split !== 'test') throw new TypeError('guard-dataset: hard negative без split')
  }
  for (const item of dataset.unrelated) {
    if (typeof item?.query !== 'string' || item.query.trim() === '') throw new TypeError('guard-dataset: unrelated без query')
    if (item.split !== 'train' && item.split !== 'test') throw new TypeError('guard-dataset: unrelated без split')
  }
  const raw = JSON.stringify(dataset)
  if (SECRET_PATTERN.test(raw)) throw new TypeError('guard-dataset: найден секретный паттерн (ключ/пароль/приватный ключ) — датасет не принимается')
  return { answers: dataset.answers.length, paraphrases: dataset.paraphrases.length, hardNegatives: dataset.hardNegatives.length, unrelated: dataset.unrelated.length }
}

/**
 * Собрать пары (query, candidate, label, split) из датасета без утечки test в
 * train: позитивы — только из answer своего split; кросс-негативы — ответы
 * того же split; hard negatives/unrelated несут свой split.
 *
 * @param {object} dataset — провалидированный датасет.
 * @returns {Array<{ query: string, candidateId: string, label: 0 | 1, split: 'train' | 'test', source: string }>} пары.
 */
export function buildGuardPairs(dataset) {
  const answers = dataset.answers
  const byId = new Map(answers.map((answer) => [answer.id, answer]))
  const queriesByAnswer = new Map(answers.map((answer) => [answer.id, [answer.title]]))
  for (const item of dataset.paraphrases) queriesByAnswer.get(item.answerId).push(item.query)

  const pairs = []
  const seen = new Set()
  const add = (pair) => {
    const key = `${pair.split}\u0000${pair.query.trim().toLowerCase()}\u0000${pair.candidateId}\u0000${pair.label}`
    if (seen.has(key)) return
    seen.add(key)
    pairs.push(pair)
  }
  const sameSplit = (split) => answers.filter((answer) => answer.split === split)

  for (const answer of answers) {
    const queries = queriesByAnswer.get(answer.id)
    const pool = sameSplit(answer.split).filter((candidate) => candidate.id !== answer.id)
    const negatives = []
    const take = (candidate) => {
      if (candidate === undefined || negatives.some((item) => item.id === candidate.id)) return
      negatives.push(candidate)
    }
    // 1) тот же домен (самый трудный негатив), 2) детерминированные соседи по split.
    for (const candidate of pool) if (candidate.domain === answer.domain) take(candidate)
    const startIndex = pool.findIndex((candidate) => candidate.id === answer.id)
    for (let step = 1; step <= pool.length && negatives.length < 3; step += 1) {
      take(pool[(Math.max(0, startIndex) + step) % pool.length])
    }
    for (const query of queries) {
      if (answer.semanticL1 !== false) add({ query, candidateId: answer.id, label: 1, split: answer.split, source: 'positive' })
      for (const candidate of negatives.slice(0, 3)) add({ query, candidateId: candidate.id, label: 0, split: answer.split, source: 'cross' })
    }
  }
  for (const item of dataset.hardNegatives) {
    add({ query: item.query, candidateId: item.candidateId, label: 0, split: item.split, source: 'hard' })
  }
  for (const item of dataset.unrelated) {
    for (const answer of sameSplit(item.split)) add({ query: item.query, candidateId: answer.id, label: 0, split: item.split, source: 'unrelated' })
  }
  return pairs
}

/** Косинус. */
function cosine(left, right) {
  let dot = 0
  let leftNorm = 0
  let rightNorm = 0
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index] * right[index]
    leftNorm += left[index] * left[index]
    rightNorm += right[index] * right[index]
  }
  const denominator = Math.sqrt(leftNorm) * Math.sqrt(rightNorm)
  return denominator === 0 ? 0 : dot / denominator
}

/** Сигмоида. */
function sigmoid(value) {
  if (value >= 0) return 1 / (1 + Math.exp(-value))
  const exp = Math.exp(value)
  return exp / (1 + exp)
}

/** Решить линейную систему A·x = b (метод Гаусса с выбором ведущего). */
function solveLinear(matrix, vector) {
  const size = vector.length
  const a = matrix.map((row, index) => [...row, vector[index]])
  for (let col = 0; col < size; col += 1) {
    let pivot = col
    for (let row = col + 1; row < size; row += 1) if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row
    if (Math.abs(a[pivot][col]) < 1e-12) throw new Error('guard: вырожденная матрица Гессе')
    ;[a[col], a[pivot]] = [a[pivot], a[col]]
    for (let row = col + 1; row < size; row += 1) {
      const factor = a[row][col] / a[col][col]
      for (let j = col; j <= size; j += 1) a[row][j] -= factor * a[col][j]
    }
  }
  const x = new Array(size).fill(0)
  for (let row = size - 1; row >= 0; row -= 1) {
    let sum = a[row][size]
    for (let col = row + 1; col < size; col += 1) sum -= a[row][col] * x[col]
    x[row] = sum / a[row][row]
  }
  return x
}

/**
 * Обучить логистическую регрессию (IRLS, L2) на стандартизованных признаках.
 * Классы балансируются весами (pos = neg/pos), чтобы редкие позитивы не тонули.
 *
 * @param {{ X: number[][], y: number[], weights?: number[], l2?: number, maxIter?: number, tol?: number }} input — данные.
 * @returns {{ mean: number[], scale: number[], coef: number[], intercept: number, iterations: number }} веса.
 */
export function trainLogistic({ X, y, weights = null, l2 = 0.01, maxIter = 50, tol = 1e-8 }) {
  if (!Array.isArray(X) || X.length === 0 || X.length !== y.length) throw new TypeError('guard: trainLogistic ждёт X и y одинаковой длины')
  const dim = X[0].length
  const mean = new Array(dim).fill(0)
  for (const row of X) for (let j = 0; j < dim; j += 1) mean[j] += row[j] / X.length
  const scale = new Array(dim).fill(0)
  for (const row of X) for (let j = 0; j < dim; j += 1) scale[j] += (row[j] - mean[j]) ** 2 / X.length
  for (let j = 0; j < dim; j += 1) scale[j] = Math.sqrt(scale[j]) || 1
  const Z = X.map((row) => row.map((value, j) => (value - mean[j]) / scale[j]))
  const positives = y.filter((value) => value === 1).length
  const negatives = y.length - positives
  const sampleWeights = weights ?? y.map((value) => (value === 1 ? (positives === 0 ? 1 : negatives / positives) : 1))

  const params = new Array(dim + 1).fill(0)
  let iterations = 0
  for (; iterations < maxIter; iterations += 1) {
    const gradient = new Array(dim + 1).fill(0)
    const hessian = Array.from({ length: dim + 1 }, () => new Array(dim + 1).fill(0))
    for (let i = 0; i < Z.length; i += 1) {
      const row = Z[i]
      let linear = params[dim]
      for (let j = 0; j < dim; j += 1) linear += params[j] * row[j]
      const probability = sigmoid(linear)
      const weight = sampleWeights[i]
      const error = weight * (probability - y[i])
      const curvature = weight * probability * (1 - probability)
      for (let j = 0; j < dim; j += 1) {
        gradient[j] += error * row[j]
        for (let k = 0; k < dim; k += 1) hessian[j][k] += curvature * row[j] * row[k]
      }
      gradient[dim] += error
      for (let j = 0; j < dim; j += 1) {
        hessian[j][dim] += curvature * row[j]
        hessian[dim][j] += curvature * row[j]
      }
      hessian[dim][dim] += curvature
    }
    for (let j = 0; j < dim; j += 1) {
      gradient[j] += l2 * params[j]
      hessian[j][j] += l2
    }
    const delta = solveLinear(hessian, gradient)
    let maxDelta = 0
    for (let j = 0; j <= dim; j += 1) {
      params[j] -= delta[j]
      maxDelta = Math.max(maxDelta, Math.abs(delta[j]))
    }
    if (maxDelta < tol) break
  }
  return {
    mean,
    scale,
    coef: params.slice(0, dim),
    intercept: params[dim],
    iterations: iterations + 1,
  }
}

/** Метрики guard при пороге вероятности. */
export function evaluateGuard({ X, y, model, threshold = model.threshold ?? 0.5 }) {
  let truePos = 0
  let falsePos = 0
  let positives = 0
  let negatives = 0
  for (let i = 0; i < X.length; i += 1) {
    const accepted = guardProbability(model, X[i]) >= threshold
    if (y[i] === 1) {
      positives += 1
      if (accepted) truePos += 1
    } else {
      negatives += 1
      if (accepted) falsePos += 1
    }
  }
  return {
    positives,
    negatives,
    truePos,
    falsePos,
    recall: positives === 0 ? 0 : Number((truePos / positives).toFixed(3)),
    falsePositiveRate: negatives === 0 ? 0 : Number((falsePos / negatives).toFixed(3)),
    precision: truePos + falsePos === 0 ? 0 : Number((truePos / (truePos + falsePos)).toFixed(3)),
  }
}

/** Свип порога вероятности guard. */
export function sweepGuardThreshold({ X, y, model, thresholds = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9] }) {
  return thresholds.map((threshold) => ({ threshold, ...evaluateGuard({ X, y, model, threshold }) }))
}

/** Свип порога «только косинус» (baseline e5 без guard). */
export function sweepCosine({ X, y, thresholds = [0.7, 0.75, 0.8, 0.85, 0.9] }) {
  const scoreIndex = GUARD_FEATURE_NAMES.indexOf('score')
  return thresholds.map((threshold) => {
    let truePos = 0
    let falsePos = 0
    let positives = 0
    let negatives = 0
    for (let i = 0; i < X.length; i += 1) {
      const accepted = X[i][scoreIndex] >= threshold
      if (y[i] === 1) {
        positives += 1
        if (accepted) truePos += 1
      } else {
        negatives += 1
        if (accepted) falsePos += 1
      }
    }
    return {
      threshold,
      positives,
      negatives,
      truePos,
      falsePos,
      recall: positives === 0 ? 0 : Number((truePos / positives).toFixed(3)),
      falsePositiveRate: negatives === 0 ? 0 : Number((falsePos / negatives).toFixed(3)),
    }
  })
}

/** Разобрать аргументы. */
function parseArgs(argv) {
  const options = {
    dataset: DEFAULT_DATASET,
    out: DEFAULT_OUT,
    cache: process.env.DSH_MEMORY_MODELS ?? '~/.dsh/memory/models',
    onnxHome: process.env.DSH_MEMORY_ONNX_HOME ?? '',
    l2: 0.01,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (value === '--dataset') options.dataset = resolve(argv[++index])
    else if (value === '--out') options.out = resolve(argv[++index])
    else if (value === '--cache') options.cache = argv[++index]
    else if (value === '--onnx-home') options.onnxHome = argv[++index]
    else if (value === '--l2') options.l2 = Number(argv[++index])
    else if (value === '--help' || value === '-h') {
      console.log('node scripts/train-retrieval-guard.mjs [--dataset <json>] [--out <json>] [--l2 <0..1>] [--cache <каталог>] [--onnx-home <каталог>]')
      process.exit(0)
    } else throw new Error(`неизвестный аргумент ${value}`)
  }
  options.cache = resolve(String(options.cache).replace(/^~/u, homedir()))
  return options
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.onnxHome === '') throw new Error('нужен --onnx-home или DSH_MEMORY_ONNX_HOME (e5-кэш и рантайм; веса не скачиваются)')
  if (!existsSync(options.dataset)) throw new Error(`датасет не найден: ${options.dataset}`)
  const raw = readFileSync(options.dataset, 'utf8')
  const dataset = JSON.parse(raw)
  const sizes = validateGuardDataset(dataset)
  const datasetHash = createHash('sha256').update(raw).digest('hex')
  console.log(`датасет ${dataset.version}: answers=${sizes.answers}, paraphrases=${sizes.paraphrases}, hardNegatives=${sizes.hardNegatives}, unrelated=${sizes.unrelated}; sha256=${datasetHash.slice(0, 12)}`)
  const pairs = buildGuardPairs(dataset)
  const byId = new Map(dataset.answers.map((answer) => [answer.id, answer]))

  const { createLocalOnnxProvider } = await import('../packages/dsh-memory-embeddings/lib/providers/local-onnx.js')
  const provider = createLocalOnnxProvider({
    model: E5_MODEL,
    cache_dir: options.cache,
    allow_download: false,
    home: options.onnxHome,
    timeoutMs: 120_000,
  })
  let model
  try {
    // Уникальные тексты: вопросы + title/text/combined ответов.
    const texts = new Set()
    for (const pair of pairs) texts.add(pair.query)
    for (const answer of dataset.answers) {
      texts.add(answer.title)
      texts.add(answer.text)
      texts.add(`${answer.title}\n${answer.text}`)
    }
    const list = [...texts]
    const { vectors } = await provider.embed(list)
    const emb = new Map(list.map((text, index) => [text, vectors[index]]))
    const rows = pairs.map((pair) => {
      const answer = byId.get(pair.candidateId)
      const score = cosine(emb.get(pair.query), emb.get(`${answer.title}\n${answer.text}`))
      return {
        split: pair.split,
        label: pair.label,
        source: pair.source,
        query: pair.query,
        candidateId: pair.candidateId,
        features: extractGuardFeatures({ query: pair.query, title: answer.title, text: answer.text, score }),
      }
    })
    const train = rows.filter((row) => row.split === 'train')
    const test = rows.filter((row) => row.split === 'test')
    const X = train.map((row) => row.features)
    const y = train.map((row) => row.label)
    const learned = trainLogistic({ X, y, l2: options.l2 })
    let rawModel = {
      kind: 'retrieval-guard',
      version: 1,
      features: [...GUARD_FEATURE_NAMES],
      mean: learned.mean,
      scale: learned.scale,
      coef: learned.coef,
      intercept: learned.intercept,
      threshold: 0.5,
      meta: {
        e5_model: E5_MODEL,
        dataset: 'retrieval-guard-v1',
        dataset_version: dataset.version,
        dataset_sha256: datasetHash,
        train_rows: train.length,
        test_rows: test.length,
        iterations: learned.iterations,
      },
    }
    model = parseGuardModel(rawModel)
    // Калибровка порога по train: минимальный порог, при котором на train нет
    // ложных срабатываний (FPR=0), с максимальным recall; если такого нет —
    // лучший balance по F1.
    const trainX = train.map((row) => row.features)
    const thresholdGrid = Array.from({ length: 95 }, (_, index) => Number(((index + 1) / 100).toFixed(2)))
    const trainSweep = sweepGuardThreshold({ X: trainX, y, model, thresholds: thresholdGrid })
    const safe = trainSweep.filter((row) => row.falsePos === 0)
    const chosen = safe.length > 0
      ? safe.reduce((best, row) => (row.recall > best.recall || (row.recall === best.recall && row.threshold > best.threshold) ? row : best))
      : trainSweep.reduce((best, row) => ((row.recall + (1 - row.falsePositiveRate)) > (best.recall + (1 - best.falsePositiveRate)) ? row : best))
    rawModel = { ...rawModel, threshold: chosen.threshold, meta: { ...rawModel.meta, calibration: { threshold: chosen.threshold, train: { recall: chosen.recall, falsePositiveRate: chosen.falsePositiveRate } } } }
    model = parseGuardModel(rawModel)

    const testX = test.map((row) => row.features)
    const testY = test.map((row) => row.label)
    const testMetrics = evaluateGuard({ X: testX, y: testY, model, threshold: model.threshold })
    const baseline = sweepCosine({ X: testX, y: testY, thresholds: [0.75, 0.8, 0.85, 0.9] })
    rawModel = { ...rawModel, meta: { ...rawModel.meta, metrics: { test: testMetrics, baselineCosine: baseline } } }
    model = parseGuardModel(rawModel)

    // Диагностика: ошибки на test по источникам.
    const failures = []
    for (let index = 0; index < test.length; index += 1) {
      const row = test[index]
      const probability = guardProbability(model, row.features)
      const accepted = probability >= model.threshold
      if (accepted !== (row.label === 1)) failures.push({ source: row.source, label: row.label, probability: Number(probability.toFixed(3)), candidateId: row.candidateId, query: row.query })
    }

    mkdirSync(dirname(options.out), { recursive: true })
    writeFileSync(options.out, `${JSON.stringify(rawModel, null, 2)}\n`, 'utf8')
    console.log(`\nобучено (IRLS, l2=${options.l2}): train=${train.length} (pos ${y.filter((value) => value === 1).length}), test=${test.length} (pos ${testY.filter((value) => value === 1).length}); порог=${model.threshold}`)
    console.log('\n=== guard на test (held-out ответы) ===')
    console.table([testMetrics, ...sweepGuardThreshold({ X: testX, y: testY, model, thresholds: [0.5, 0.7, 0.9] })])
    console.log('\n=== baseline: только косинус e5 (test) ===')
    console.table(baseline)
    console.log('\n=== ошибки на test ===')
    console.table(failures.slice(0, 20))
    console.log(`\nмодель: ${options.out} (вне репозитория; размер ${Buffer.byteLength(JSON.stringify(rawModel))} байт)`)
  } finally {
    provider.close?.()
  }
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  await main()
}
