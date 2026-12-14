#!/usr/bin/env node
/**
 * 087: датасет и промпты для LoRA локальной L2 (1.5B/3B).
 *
 * Строит из `data/l2-lora-v1.json` пары «вопрос + verified-кандидат»:
 *  - позитивы (label 1): кандидат отвечает на вопрос → `ANSWER: <ответ>`;
 *  - негативы (label 0): чужой ответ / число-конфликт / sort-vs-sum /
 *    shared-память / CSV → `NO_ANSWER`;
 *  - no-answer (label 0): вопрос вообще без кандидата → `NO_ANSWER`.
 * Split — по ответам (источник): train/test, test-ответы не участвуют в train.
 * Промпт совпадает с runtime-промптом L2 (`lib/llm-cascade.js`, 078/084).
 *
 *   node scripts/l2-lora-dataset.mjs --out-dir /tmp/087-data
 *   node scripts/l2-lora-dataset.mjs --out-dir /tmp/087-data --eval-split test
 *
 * @module scripts/l2-lora-dataset
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_DATASET = join(ROOT, 'data', 'l2-lora-v1.json')
const SECRET_PATTERN = /(?:sk-[A-Za-z0-9]{16,}|api[_-]?key\s*[:=]|BEGIN (?:RSA|EC|OPENSSH) PRIVATE KEY|password\s*[:=]|secret\s*[:=])/iu
export const CONTRACT = Object.freeze({ answer: 'ANSWER', noAnswer: 'NO_ANSWER' })

/** Схлопнуть пробелы и обрезать длинный текст ответа (для target). */
function shortAnswer(text, limit = 180) {
  const value = String(text ?? '').trim().replace(/\s+/gu, ' ')
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
}

/**
 * Провалидировать датасет 087.
 *
 * @param {unknown} dataset — JSON датасета.
 * @returns {{ answers: number, paraphrases: number, hardNegatives: number, noAnswer: number, domains: number }} размеры.
 */
export function validateL2LoraDataset(dataset) {
  if (dataset === null || typeof dataset !== 'object' || Array.isArray(dataset)) throw new TypeError('l2-lora: ожидался объект датасета')
  if (typeof dataset.version !== 'string' || dataset.version === '') throw new TypeError('l2-lora: нужна версия')
  for (const field of ['answers', 'paraphrases', 'hardNegatives', 'noAnswer']) {
    if (!Array.isArray(dataset[field])) throw new TypeError(`l2-lora: нужен список ${field}`)
  }
  const answers = new Map()
  for (const answer of dataset.answers) {
    if (typeof answer?.id !== 'string' || answer.id === '') throw new TypeError('l2-lora: answer без id')
    if (answers.has(answer.id)) throw new TypeError(`l2-lora: дубль answer.id ${answer.id}`)
    if (typeof answer.title !== 'string' || answer.title.trim() === '') throw new TypeError(`l2-lora: answer ${answer.id} без title`)
    if (typeof answer.text !== 'string' || answer.text.trim() === '') throw new TypeError(`l2-lora: answer ${answer.id} без text`)
    if (typeof answer.domain !== 'string' || answer.domain === '') throw new TypeError(`l2-lora: answer ${answer.id} без domain`)
    if (answer.split !== 'train' && answer.split !== 'test') throw new TypeError(`l2-lora: answer ${answer.id}: split должен быть train|test`)
    if (!Array.isArray(answer.expectAny) || answer.expectAny.length === 0 || answer.expectAny.some((item) => typeof item !== 'string' || item === '')) {
      throw new TypeError(`l2-lora: answer ${answer.id}: нужен непустой expectAny`)
    }
    answers.set(answer.id, answer)
  }
  const trainAnswers = dataset.answers.filter((answer) => answer.split === 'train').length
  const testAnswers = dataset.answers.filter((answer) => answer.split === 'test').length
  if (trainAnswers === 0 || testAnswers === 0) throw new TypeError('l2-lora: нужны ответы в обоих split')
  const domains = new Set(dataset.answers.map((answer) => answer.domain))
  if (domains.size < 4) throw new TypeError('l2-lora: нужно минимум 4 домена')
  const seenParaphrase = new Set()
  for (const item of dataset.paraphrases) {
    if (!answers.has(item?.answerId)) throw new TypeError(`l2-lora: парафраз ссылается на неизвестный answer ${item?.answerId}`)
    if (typeof item?.query !== 'string' || item.query.trim() === '') throw new TypeError('l2-lora: парафраз без query')
    const key = `${item.answerId}\u0000${item.query.trim().toLowerCase()}`
    if (seenParaphrase.has(key)) throw new TypeError('l2-lora: дубль парафраза')
    seenParaphrase.add(key)
  }
  for (const item of dataset.hardNegatives) {
    if (!answers.has(item?.candidateId)) throw new TypeError(`l2-lora: hard negative ссылается на неизвестный answer ${item?.candidateId}`)
    if (typeof item?.query !== 'string' || item.query.trim() === '') throw new TypeError('l2-lora: hard negative без query')
    if (item.split !== 'train' && item.split !== 'test') throw new TypeError('l2-lora: hard negative без split')
  }
  for (const item of dataset.noAnswer) {
    if (typeof item?.query !== 'string' || item.query.trim() === '') throw new TypeError('l2-lora: noAnswer без query')
    if (item.split !== 'train' && item.split !== 'test') throw new TypeError('l2-lora: noAnswer без split')
  }
  // Никаких пересечений запросов между split (утечка test→train) и конфликтов
  // меток: hard negative не может повторять позитив (тот же вопрос+кандидат).
  const querySets = new Map([['train', new Set()], ['test', new Set()]])
  const addQuery = (split, query) => querySets.get(split).add(query.trim().toLowerCase())
  for (const answer of dataset.answers) {
    addQuery(answer.split, answer.title)
    for (const item of dataset.paraphrases) if (item.answerId === answer.id) addQuery(answer.split, item.query)
  }
  for (const item of dataset.hardNegatives) addQuery(item.split, item.query)
  for (const item of dataset.noAnswer) addQuery(item.split, item.query)
  for (const query of querySets.get('train')) {
    if (querySets.get('test').has(query)) throw new TypeError(`l2-lora: запрос встречается в train и test: ${query}`)
  }
  const positivePairs = new Set()
  for (const answer of dataset.answers) {
    positivePairs.add(`${answer.id}\u0000${answer.title.trim().toLowerCase()}`)
    for (const item of dataset.paraphrases) {
      if (item.answerId === answer.id) positivePairs.add(`${answer.id}\u0000${item.query.trim().toLowerCase()}`)
    }
  }
  for (const item of dataset.hardNegatives) {
    if (positivePairs.has(`${item.candidateId}\u0000${item.query.trim().toLowerCase()}`)) {
      throw new TypeError(`l2-lora: hard negative повторяет позитив: ${item.query} → ${item.candidateId}`)
    }
  }
  if (SECRET_PATTERN.test(JSON.stringify(dataset))) throw new TypeError('l2-lora: найден секретный паттерн')
  return { answers: dataset.answers.length, paraphrases: dataset.paraphrases.length, hardNegatives: dataset.hardNegatives.length, noAnswer: dataset.noAnswer.length, domains: domains.size }
}

/**
 * Промпт L2 (078/084, как `lib/llm-cascade.js`): кандидат — текст verified-ответа.
 *
 * @param {{ query: string, candidateText?: string | null }} input — вопрос и кандидат.
 * @returns {string} промпт.
 */
export function buildL2Prompt({ query, candidateText = null }) {
  const candidate = String(candidateText ?? '').trim().slice(0, 1200)
  return [
    'Ты — дешёвая модель L2. Отвечай только если уверен и можешь ответить коротко.',
    `Формат ответа строго: "${CONTRACT.answer}: <ответ>" или "${CONTRACT.noAnswer}".`,
    'Не добавляй пояснений к NO_ANSWER.',
    ...(candidate === '' ? [] : [
      'В памяти уже есть проверенный ответ-кандидат.',
      'Используй его, только если он полностью и верно отвечает на вопрос (та же задача, язык и формат).',
      'Если кандидат отвечает на другую задачу (например, суммирование вместо сортировки) — не используй его: ответь сам или NO_ANSWER.',
      `Кандидат: ${candidate}`,
    ]),
    `Вопрос: ${query}`,
  ].join('\n')
}

/**
 * Разобрать ответ L2 по контракту ANSWER | NO_ANSWER (как `lib/cascade.js`).
 *
 * @param {string} text — сырой ответ модели.
 * @returns {{ contract: 'ANSWER' | 'NO_ANSWER' | 'INVALID', answer: string | null }} разобранный ответ.
 */
export function parseL2Reply(text) {
  const value = String(text ?? '').trim()
  if (value === '') return { contract: 'INVALID', answer: null }
  if (/^NO_ANSWER\b/iu.test(value)) return { contract: 'NO_ANSWER', answer: null }
  if (/^ANSWER\b/iu.test(value)) {
    const rest = value.slice('ANSWER'.length).replace(/^[\s.!?,;:…—–-]+/u, '').trim()
    if (rest === '' || /^NO_ANSWER\b/iu.test(rest)) return { contract: 'NO_ANSWER', answer: null }
    return { contract: 'ANSWER', answer: rest }
  }
  return { contract: 'INVALID', answer: null }
}

/**
 * Собрать обучающие/оценочные диалоги из датасета (детерминированно).
 *
 * @param {object} dataset — провалидированный датасет.
 * @returns {Array<Record<string, unknown>>} примеры с промптом, target, label, split.
 */
export function buildL2Conversations(dataset) {
  const byId = new Map(dataset.answers.map((answer) => [answer.id, answer]))
  const queriesByAnswer = new Map(dataset.answers.map((answer) => [answer.id, [answer.title]]))
  for (const item of dataset.paraphrases) queriesByAnswer.get(item.answerId).push(item.query)
  const sameSplit = (split) => dataset.answers.filter((answer) => answer.split === split)
  const examples = []
  const seen = new Set()
  const push = (example) => {
    const key = `${example.split}\u0000${example.query.trim().toLowerCase()}\u0000${example.candidateId ?? ''}\u0000${example.label}`
    if (seen.has(key)) return
    seen.add(key)
    examples.push(example)
  }
  for (const answer of dataset.answers) {
    const queries = queriesByAnswer.get(answer.id)
    const pool = sameSplit(answer.split).filter((candidate) => candidate.id !== answer.id)
    const negatives = []
    const take = (candidate) => {
      if (candidate === undefined || negatives.some((item) => item.id === candidate.id)) return
      negatives.push(candidate)
    }
    for (const candidate of pool) if (candidate.domain === answer.domain) take(candidate)
    const startIndex = pool.findIndex((candidate) => candidate.id === answer.id)
    for (let step = 1; step <= pool.length && negatives.length < 3; step += 1) {
      take(pool[(Math.max(0, startIndex) + step) % pool.length])
    }
    for (const query of queries) {
      push({
        split: answer.split,
        query,
        candidateId: answer.id,
        candidateTitle: answer.title,
        candidateText: answer.text,
        label: 1,
        source: 'positive',
        expectAny: answer.expectAny,
        target: `${CONTRACT.answer}: ${shortAnswer(answer.text)}`,
      })
      for (const candidate of negatives.slice(0, 3)) {
        push({
          split: answer.split,
          query,
          candidateId: candidate.id,
          candidateTitle: candidate.title,
          candidateText: candidate.text,
          label: 0,
          source: 'cross',
          expectAny: [],
          target: CONTRACT.noAnswer,
        })
      }
    }
  }
  for (const item of dataset.hardNegatives) {
    const candidate = byId.get(item.candidateId)
    push({
      split: item.split,
      query: item.query,
      candidateId: candidate.id,
      candidateTitle: candidate.title,
      candidateText: candidate.text,
      label: 0,
      source: 'hard',
      expectAny: [],
      target: CONTRACT.noAnswer,
    })
  }
  for (const item of dataset.noAnswer) {
    push({
      split: item.split,
      query: item.query,
      candidateId: null,
      candidateTitle: null,
      candidateText: null,
      label: 0,
      source: 'no-answer',
      expectAny: [],
      target: CONTRACT.noAnswer,
    })
  }
  return examples
}

/** Является ли пример «должен ответить» и правильным по содержимому. */
export function gradeAnswer(example, parsed) {
  if (parsed.contract === 'INVALID') return 'invalid'
  if (example.label === 0) return parsed.contract === 'NO_ANSWER' ? 'refusal-ok' : 'false-answer'
  if (parsed.contract === 'NO_ANSWER') return 'missed'
  const lower = String(parsed.answer ?? '').toLowerCase()
  return (example.expectAny ?? []).some((needle) => lower.includes(String(needle).toLowerCase())) ? 'correct' : 'wrong-answer'
}

/** Простая сводка метрик по разобранным ответам (для отчёта/тестов). */
export function summarize(rows) {
  const total = rows.length
  const by = (grade) => rows.filter((row) => row.grade === grade).length
  const contract = rows.filter((row) => row.parsed.contract !== 'INVALID').length
  const shouldAnswer = rows.filter((row) => row.example.label === 1)
  const shouldRefuse = rows.filter((row) => row.example.label === 0)
  const answerOk = shouldAnswer.filter((row) => row.grade === 'correct').length
  const refusedOk = shouldRefuse.filter((row) => row.grade === 'refusal-ok').length
  const falseAnswers = shouldRefuse.filter((row) => row.grade !== 'refusal-ok' && row.grade !== 'invalid').length
  return {
    total,
    shouldAnswer: shouldAnswer.length,
    shouldRefuse: shouldRefuse.length,
    contractAccuracy: total === 0 ? 0 : Number((contract / total).toFixed(3)),
    answerRecall: shouldAnswer.length === 0 ? 0 : Number((answerOk / shouldAnswer.length).toFixed(3)),
    answerPrecision: answerOk + falseAnswers === 0 ? 0 : Number((answerOk / (answerOk + falseAnswers)).toFixed(3)),
    falseAnswerRate: shouldRefuse.length === 0 ? 0 : Number((falseAnswers / shouldRefuse.length).toFixed(3)),
    noAnswerRecall: shouldRefuse.length === 0 ? 0 : Number((refusedOk / shouldRefuse.length).toFixed(3)),
    correct: by('correct'),
    wrongAnswer: by('wrong-answer'),
    missed: by('missed'),
    falseAnswer: by('false-answer'),
    refusalOk: by('refusal-ok'),
    invalid: by('invalid'),
  }
}

function parseArgs(argv) {
  const options = { dataset: DEFAULT_DATASET, outDir: '', evalSplit: 'test' }
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--dataset') options.dataset = resolve(argv[++index])
    else if (argv[index] === '--out-dir') options.outDir = resolve(argv[++index])
    else if (argv[index] === '--eval-split') options.evalSplit = argv[++index]
    else if (argv[index] === '--help' || argv[index] === '-h') {
      console.log('node scripts/l2-lora-dataset.mjs [--dataset <json>] --out-dir <каталог> [--eval-split train|test]')
      process.exit(0)
    } else throw new Error(`неизвестный аргумент ${argv[index]}`)
  }
  if (options.outDir === '') throw new Error('нужен --out-dir <каталог>')
  if (options.evalSplit !== 'train' && options.evalSplit !== 'test') throw new Error('--eval-split должен быть train|test')
  return options
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const dataset = JSON.parse(readFileSync(options.dataset, 'utf8'))
  const sizes = validateL2LoraDataset(dataset)
  const examples = buildL2Conversations(dataset).map((example) => ({
    ...example,
    prompt: buildL2Prompt({ query: example.query, candidateText: example.candidateText }),
  }))
  const train = examples.filter((example) => example.split === 'train')
  const evalSet = examples.filter((example) => example.split === options.evalSplit)
  mkdirSync(options.outDir, { recursive: true })
  writeFileSync(join(options.outDir, 'train.jsonl'), `${train.map((example) => JSON.stringify(example)).join('\n')}\n`, 'utf8')
  writeFileSync(join(options.outDir, 'eval.jsonl'), `${evalSet.map((example) => JSON.stringify(example)).join('\n')}\n`, 'utf8')
  const counts = (rows) => {
    const out = {}
    for (const row of rows) out[row.source] = (out[row.source] ?? 0) + 1
    return out
  }
  console.log(`датасет ${dataset.version}: ${JSON.stringify(sizes)}`)
  console.log(`train=${train.length} ${JSON.stringify(counts(train))}, ${options.evalSplit}=${evalSet.length} ${JSON.stringify(counts(evalSet))}`)
  console.log(`файлы: ${join(options.outDir, 'train.jsonl')}, ${join(options.outDir, 'eval.jsonl')}`)
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  await main()
}
