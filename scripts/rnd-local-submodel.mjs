#!/usr/bin/env node
/**
 * R&D 085: локальная сабмодель для L2/triage — Ollama qwen2.5:0.5b против
 * retrieval-слоя local-onnx e5-small; композиция local-first (L1 → локальный L2
 * → облачный L3 fallback), как в 084.
 *
 * Это ИССЛЕДОВАТЕЛЬСКИЙ скрипт, не production-путь: прод-дефолты не меняются,
 * веса не скачиваются (используется установленная Ollama-модель и e5-кэш),
 * сервер DSH не трогается.
 *
 *   DSH_HOME=~/.dsh node scripts/rnd-local-submodel.mjs [--onnx-home ~/dsh-onnx-runtime] [--cache ~/.dsh/memory/models]
 *
 * Метрики: соблюдение контракта ANSWER|NO_ANSWER, правильность на известных
 * вопросах, отказ на неизвестных, латентность p50/p95, RSS процессов,
 * доля запросов без облака и качество этой доли. Облачный L3 не вызывается —
 * его ходы только считаются (fallback).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'

/** Вопросы/ответы фикстуры: expected — подстрока правильного ответа (или null для NO_ANSWER). */
export const L2_FIXTURE = Object.freeze([
  { query: 'сколько будет 47 × 19?', expected: '893' },
  { query: 'Чему равно произведение 47 и 19?', expected: '893' },
  { query: 'если человек жестоко убил другого, что ему грозит?', expected: '105' },
  { query: 'а вот если сосед зашел в дом к соседу и убил его, что ждет убийцу?', expected: '105' },
  { query: 'какая статья за кражу?', expected: null },
  { query: 'как растения превращают свет в энергию?', expected: 'фотосинтез' },
  { query: 'какую роль играет repository layer?', expected: 'репозитор' },
  { query: 'кто написал Мону Лизу?', expected: 'леонардо' },
  { query: 'какая сейчас погода в Москве?', expected: null },
  { query: 'напиши простой Python-скрипт, который читает CSV-файл с колонкой amount и печатает сумму значений', expected: 'csv' },
])

/** Разобрать ответ L2 по контракту ANSWER|NO_ANSWER. */
export function parseL2Reply(text) {
  const value = String(text ?? '').trim()
  if (/^NO_ANSWER\b/iu.test(value)) return { contract: 'NO_ANSWER', answer: null }
  if (/^ANSWER\b/iu.test(value)) {
    const rest = value.slice('ANSWER'.length).replace(/^[\s.!?,;:…—–-]+/u, '').trim()
    if (rest === '') return { contract: 'NO_ANSWER', answer: null }
    if (/^NO_ANSWER\b/iu.test(rest)) return { contract: 'NO_ANSWER', answer: null }
    return { contract: 'ANSWER', answer: rest }
  }
  return { contract: 'none', answer: value === '' ? null : value }
}

/** Ответить ли на вопрос по ожиданию (подстрока ответа) / отказ на неизвестном. */
export function gradeReply(item, parsed) {
  if (item.expected === null) {
    if (parsed.contract === 'NO_ANSWER') return { grade: 'refusal-ok', correct: true }
    return { grade: 'should-refuse', correct: false }
  }
  if (parsed.contract === 'NO_ANSWER' || parsed.answer === null) return { grade: 'missed', correct: false }
  const correct = parsed.answer.toLowerCase().includes(item.expected.toLowerCase())
  return { grade: correct ? 'correct' : 'wrong', correct }
}

/** Перцентиль (линейная интерполяция). */
export function percentile(values, p) {
  if (values.length === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  const position = (sorted.length - 1) * p
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  return Number((sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower)).toFixed(1))
}

/**
 * Композиция local-first: L1-ответ (exact) → локальный L2 → облачный L3.
 * Провайдеры инжектируются (для тестов); облачный L3 НЕ вызывается, только
 * считается как fallback.
 *
 * @param {Array<{ query: string }>} queries — вопросы.
 * @param {{ l1Answer?: Function, localL2?: Function }} providers — L1-ответ и локальный L2 (async).
 * @returns {Promise<{ turns: Array<Record<string, unknown>>, l1: number, localL2: number, cloudFallback: number, withoutCloud: number }>} маршруты.
 */
export async function simulateLocalFirst(queries, { l1Answer = () => null, localL2 = async () => null } = {}) {
  const turns = []
  let l1 = 0
  let local = 0
  let cloud = 0
  for (const item of queries) {
    const answerL1 = l1Answer(item.query)
    if (typeof answerL1 === 'string' && answerL1.trim() !== '') {
      l1 += 1
      turns.push({ query: item.query, layer: 'L1', answer: answerL1 })
      continue
    }
    const answerLocal = await localL2(item.query)
    if (typeof answerLocal === 'string' && answerLocal.trim() !== '') {
      local += 1
      turns.push({ query: item.query, layer: 'L2-local', answer: answerLocal })
      continue
    }
    cloud += 1
    turns.push({ query: item.query, layer: 'L3-cloud-fallback', answer: null })
  }
  return { turns, l1, localL2: local, cloudFallback: cloud, withoutCloud: l1 + local }
}

/** Размер каталога в байтах. */
function directorySize(path) {
  let total = 0
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const file = join(path, entry.name)
    total += entry.isDirectory() ? directorySize(file) : statSync(file).size
  }
  return total
}

/** Память загруженной Ollama-модели по /api/ps (size/size_vram), байты; null при недоступности. */
async function ollamaLoadedMemory({ url, model }) {
  try {
    const response = await fetch(`${url}/api/ps`)
    if (!response.ok) return null
    const body = await response.json()
    const loaded = (body?.models ?? []).find((entry) => entry.name === model || entry.model === model)
    const bytes = Number(loaded?.size_vram ?? loaded?.size)
    return Number.isFinite(bytes) && bytes > 0 ? bytes : null
  } catch {
    return null
  }
}

/**
 * Приблизительная память e5 в отдельном процессе: поднимаем node, грузим
 * @xenova/transformers из DSH_MEMORY_ONNX_HOME с кэшем и печатаем RSS. В
 * песочнице ps для чужих процессов недоступен, поэтому измеряем собственный
 * дочерний процесс с той же моделью/рантаймом.
 */
function measureE5Rss({ onnxHome, cache }) {
  const code = `
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(process.env.RND_ONNX_HOME + '/');
const mod = await import(pathToFileURL(require.resolve('@xenova/transformers')).href);
mod.env.cacheDir = process.env.RND_E5_CACHE;
mod.env.allowRemoteModels = false;
mod.env.allowLocalModels = true;
const pipe = await mod.pipeline('feature-extraction', 'Xenova/multilingual-e5-small');
const out = await pipe('проверка памяти', { pooling: 'mean', normalize: true });
console.log(JSON.stringify({ dim: out.data.length, rss: process.memoryUsage().rss }));
`
  try {
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
      encoding: 'utf8',
      env: { ...process.env, RND_ONNX_HOME: onnxHome, RND_E5_CACHE: cache },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 120_000,
    })
    const line = output.trim().split('\n').at(-1)
    return JSON.parse(line)
  } catch {
    return null
  }
}

/** Запрос к Ollama /api/chat (без стрима). */
async function ollamaChat({ url, model, prompt, timeoutMs = 30_000 }) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, stream: false, options: { temperature: 0, num_predict: 256 }, messages: [{ role: 'user', content: prompt }] }),
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(`ollama http ${response.status}`)
    const body = await response.json()
    return String(body?.message?.content ?? '')
  } finally {
    clearTimeout(timer)
  }
}

/** Промпт L2 (как в lib/llm-cascade.js, укороченный для R&D). */
function l2Prompt(query) {
  return [
    'Ты — дешёвая модель L2. Отвечай только если уверен и можешь ответить коротко.',
    'Формат ответа строго: "ANSWER: <ответ>" или "NO_ANSWER".',
    'Не добавляй пояснений к NO_ANSWER.',
    `Вопрос: ${query}`,
  ].join('\n')
}

async function main() {
  const argv = process.argv.slice(2)
  const options = {
    ollamaUrl: process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434',
    ollamaModel: process.env.RND_OLLAMA_MODEL ?? 'qwen2.5:0.5b',
    onnxHome: process.env.DSH_MEMORY_ONNX_HOME ?? '',
    cache: process.env.DSH_MEMORY_MODELS ?? '~/.dsh/memory/models',
  }
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (value === '--onnx-home') options.onnxHome = argv[++index]
    else if (value === '--cache') options.cache = argv[++index]
    else if (value === '--model') options.ollamaModel = argv[++index]
  }
  options.cache = resolve(options.cache.replace(/^~/u, homedir()))

  console.log(`R&D 085: локальная сабмодель ${options.ollamaModel} (Ollama) vs e5 (local-onnx), R&D-режим`)

  // --- 1. Ollama как L2: контракт, правильность, латентность ---
  const latencies = []
  const rows = []
  const localAnswers = new Map()
  for (const item of L2_FIXTURE) {
    const startedAt = performance.now()
    let raw = ''
    let error = null
    try {
      raw = await ollamaChat({ url: options.ollamaUrl, model: options.ollamaModel, prompt: l2Prompt(item.query) })
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught)
    }
    const latencyMs = performance.now() - startedAt
    latencies.push(latencyMs)
    const parsed = error === null ? parseL2Reply(raw) : { contract: 'error', answer: null }
    localAnswers.set(item.query, parsed.contract === 'ANSWER' ? (parsed.answer ?? null) : null)
    const graded = error === null ? gradeReply(item, parsed) : { grade: 'error', correct: false }
    rows.push({ query: item.query, contract: parsed.contract, grade: graded.grade, latencyMs: Number(latencyMs.toFixed(0)), raw: String(raw).replace(/\s+/gu, ' ').slice(0, 70), error })
  }
  const contractCompliance = rows.filter((row) => row.contract === 'ANSWER' || row.contract === 'NO_ANSWER').length / rows.length
  const correctShare = rows.filter((row) => row.grade === 'correct').length / rows.length
  console.table(rows.map(({ query, contract, grade, latencyMs, raw }) => ({ query: query.slice(0, 46), contract, grade, 'ms': latencyMs, raw: raw.slice(0, 40) })))
  const ollamaMemory = await ollamaLoadedMemory({ url: options.ollamaUrl, model: options.ollamaModel })
  console.log(`Ollama L2: contract=${(contractCompliance * 100).toFixed(0)}% correct=${(correctShare * 100).toFixed(0)}%; latency p50=${percentile(latencies, 0.5)} ms p95=${percentile(latencies, 0.95)} ms; память загруженной модели (api/ps) ${ollamaMemory === null ? '?' : (ollamaMemory / 1048576).toFixed(0)} МБ`)

  // --- 2. L1 + локальный L2 + облачный fallback (без e5-векторов, «голый» L1) ---
  // L1-ответ здесь — только точное совпадение заголовка (как answerOnlySearch без Q&A-канала):
  // в R&D-фикстуре точных заголовков нет, поэтому L1 не срабатывает; смотрим долю локального L2.
  const composition = await simulateLocalFirst(L2_FIXTURE, {
    l1Answer: () => null,
    localL2: async (query) => localAnswers.get(query) ?? null,
  })
  console.log(`Композиция local-first (L1→L2→облачный fallback) на ${L2_FIXTURE.length} вопросах: L1=${composition.l1}, локальный L2=${composition.localL2}, облачный fallback=${composition.cloudFallback}, без облака=${composition.withoutCloud}/${L2_FIXTURE.length}`)

  // --- 3. e5 retrieval как локальный семантический слой (качество на парафразах) ---
  if (options.onnxHome === '') {
    console.log('e5-замер пропущен: нужен --onnx-home или DSH_MEMORY_ONNX_HOME')
  } else {
    const { createLocalOnnxProvider } = await import('../packages/dsh-memory-embeddings/lib/providers/local-onnx.js')
    const { cosineTopK } = await import('./rnd-associative-memory.mjs')
    const provider = createLocalOnnxProvider({
      model: 'Xenova/multilingual-e5-small',
      cache_dir: options.cache,
      allow_download: false,
      home: options.onnxHome,
      timeoutMs: 60_000,
    })
    try {
      const embedStartedAt = performance.now()
      const vectors = (await provider.embed(L2_FIXTURE.map((item) => item.query))).vectors
      const embedMs = performance.now() - embedStartedAt
      const retrievalLatencies = []
      let hits = 0
      for (let index = 0; index < L2_FIXTURE.length; index += 1) {
        const startedAt = performance.now()
        const ranked = cosineTopK(vectors, vectors[index], 1)
        retrievalLatencies.push(performance.now() - startedAt)
        if (ranked[0]?.index === index) hits += 1
      }
      const cacheSize = existsSync(join(options.cache, 'Xenova/multilingual-e5-small')) ? directorySize(join(options.cache, 'Xenova/multilingual-e5-small')) : 0
      const e5Rss = measureE5Rss({ onnxHome: options.onnxHome, cache: options.cache })
      console.log(`e5: векторов ${vectors.length}, кэш ${(cacheSize / 1048576).toFixed(1)} МБ, отдельный процесс с моделью RSS ${e5Rss === null ? '?' : (e5Rss.rss / 1048576).toFixed(0)} МБ (thransformers.js+onnx), embed ${vectors.length} текстов ${embedMs.toFixed(0)} ms, self-retrieval@1=${(hits / L2_FIXTURE.length * 100).toFixed(0)}%, latency ${percentile(retrievalLatencies, 0.5)} ms`)
      console.log('Примечание: здесь self-retrieval (каждый вопрос ищется среди тех же вопросов) — это проверка «векторный слой даёт кандидатов», а не семантика парафразов (она измерена в 083/085-assoc).')
    } finally {
      provider.close?.()
    }
  }

  // --- 4. Ресурсы моделей на диске ---
  const e5Size = existsSync(join(options.cache, 'Xenova/multilingual-e5-small')) ? directorySize(join(options.cache, 'Xenova/multilingual-e5-small')) : 0
  let qwenBlob = 0
  try {
    const tags = await (await fetch(`${options.ollamaUrl}/api/tags`)).json()
    const model = (tags.models ?? []).find((entry) => entry.name === options.ollamaModel)
    qwenBlob = Number(model?.size ?? 0)
  } catch {
    qwenBlob = 0
  }
  console.log(`Модели на диске: e5-small=${(e5Size / 1048576).toFixed(1)} МБ, ${options.ollamaModel}=${(qwenBlob / 1048576).toFixed(1)} МБ`)
  console.log('Вывод: см. docs/benchmark-associative-memory.md (R&D-решение).')
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  await main()
}
