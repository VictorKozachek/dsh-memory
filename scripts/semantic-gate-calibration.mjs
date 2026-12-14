#!/usr/bin/env node
/**
 * Калибровка порога семантического L1-ответа (задачи 082/083) на реальной
 * модели пакета: 4 домена (юридика, наука, архитектура, искусство), парафразы
 * (ожидается verified-ответ) + несвязанные вопросы (ожидается L2).
 *
 *   DSH_MEMORY_ONNX_HOME=~/dsh-onnx-runtime node scripts/semantic-gate-calibration.mjs \
 *     [--cache ~/.dsh/memory/models]
 *
 * Печатает косинусы (обычные и с e5-префиксами `query:`/`passage:`), top-1 для
 * каждого вопроса и свип порога: есть ли порог, при котором все парафразы
 * получают свой ответ и ни один несвязанный вопрос не получает L1-ответ.
 * Это измерительный инструмент (нужны рантайм и веса), в `npm test` не входит.
 *
 * Запускать ПЕРЕД включением семантического L1-гейта (082): порог по умолчанию
 * 0.8 на e5-small не безопасен — «как настроить shared-память?» (0.835) и
 * CSV-скрипт (0.820) получают чужой L1-ответ.
 */
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { createLocalOnnxProvider, DEFAULT_ONNX_MODEL } from '../packages/dsh-memory-embeddings/lib/providers/local-onnx.js'
import { cosineSimilarity } from '../packages/dsh-memory-embeddings/lib/channel.js'

/** 4 домена: verified-ответы (заголовок = вопрос, текст = ответ). */
const ANSWERS = {
  law: {
    id: 'law-105',
    title: 'по какой статье будет проводиться следственное мероприятие, если человек убил другого человека?',
    text: 'статья 105 УК РФ (убийство)',
  },
  science: {
    id: 'science-photosynthesis',
    title: 'Что такое фотосинтез?',
    text: 'Процесс, при котором растения за счёт энергии света превращают воду и углекислый газ в глюкозу и кислород.',
  },
  arch: {
    id: 'arch-repository',
    title: 'Зачем нужен слой репозиториев в архитектуре?',
    text: 'Он отделяет бизнес-логику от доступа к данным: домен не знает про SQL, источник данных заменяется без правки правил.',
  },
  art: {
    id: 'art-mona-lisa',
    title: 'Кто написал Мону Лизу?',
    text: 'Леонардо да Винчи, 1503–1519.',
  },
}

/** Вопросы: `target` — ожидаемый id ответа (парафраз) или null (несвязанный). */
const QUERIES = [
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
]

/** Разобрать аргументы. */
function parseArgs(argv) {
  const options = { cache: process.env.DSH_MEMORY_MODELS ?? '~/.dsh/memory/models', onnxHome: process.env.DSH_MEMORY_ONNX_HOME ?? '', model: DEFAULT_ONNX_MODEL }
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (value === '--cache') options.cache = argv[++index]
    else if (value === '--onnx-home') options.onnxHome = argv[++index]
    else if (value === '--model') options.model = argv[++index]
    else if (value === '--help' || value === '-h') {
      console.log('node scripts/semantic-gate-calibration.mjs [--cache <каталог>] [--onnx-home <каталог>] [--model <id>]')
      process.exit(0)
    } else throw new Error(`неизвестный аргумент ${value}`)
  }
  if (options.onnxHome === '') throw new Error('нужен --onnx-home или DSH_MEMORY_ONNX_HOME с установленным @xenova/transformers')
  options.cache = resolve(options.cache.replace(/^~/u, homedir()))
  return options
}

const options = parseArgs(process.argv.slice(2))
const model = options.model
const provider = createLocalOnnxProvider({ model, cache_dir: options.cache, allow_download: false, home: options.onnxHome, timeoutMs: 120_000 })
const answers = Object.values(ANSWERS)

/** Посчитать матрицу косинусов при выбранном формате текста. */
async function scoresFor({ prefix }) {
  const docs = await provider.embed(answers.map((answer) => `${prefix ? 'passage: ' : ''}${answer.title}\n${answer.text}`))
  const queries = await provider.embed(QUERIES.map((query) => `${prefix ? 'query: ' : ''}${query.text}`))
  const matrix = new Map()
  QUERIES.forEach((query, index) => {
    const row = docs.vectors.map((vector, answerIndex) => ({
      id: answers[answerIndex].id,
      score: cosineSimilarity(queries.vectors[index], vector),
    })).sort((left, right) => right.score - left.score)
    matrix.set(query.text, row)
  })
  return matrix
}

/** Свип порога: 100% recall на парафразах и 0 ложных L1 на несвязанных. */
function sweep(matrix) {
  const paraphrases = QUERIES.filter((query) => query.target !== null)
  const negatives = QUERIES.filter((query) => query.target === null)
  const rows = []
  for (let step = 80; step <= 98; step += 1) {
    const threshold = step / 100
    const missed = paraphrases.filter((query) => {
      const top = matrix.get(query.text)[0]
      return top.id !== query.target || top.score < threshold
    }).map((query) => query.text)
    const falsePositives = negatives.filter((query) => matrix.get(query.text)[0].score >= threshold).map((query) => query.text)
    rows.push({ threshold, recall: (paraphrases.length - missed.length) / paraphrases.length, missed, falsePositives })
  }
  return { rows, safe: rows.filter((row) => row.recall === 1 && row.falsePositives.length === 0) }
}

console.log(`модель: ${model}; кэш: ${options.cache}`)
console.log(`ответов: ${answers.length}; вопросов: ${QUERIES.length} (парафразы ${QUERIES.filter((query) => query.target !== null).length}, несвязанные ${QUERIES.filter((query) => query.target === null).length})`)

for (const variant of [{ prefix: false, label: 'без префиксов' }, { prefix: true, label: 'e5-префиксы query:/passage:' }]) {
  const matrix = await scoresFor(variant)
  console.log(`\n=== ${variant.label} ===`)
  for (const query of QUERIES) {
    const row = matrix.get(query.text)
    const target = query.target === null ? null : row.find((item) => item.id === query.target)
    const expected = query.target === null ? '— (L2)' : query.target
    console.log(
      `${query.target === null ? 'NEG' : 'POS'} ${query.text.slice(0, 58).padEnd(58)} ожид=${String(expected).padEnd(22)}`
      + ` top1=${row[0].id}:${row[0].score.toFixed(3)}`
      + (target === null ? '' : ` target=${target.score.toFixed(3)} margin=${(target.score - (row.find((item) => item.id !== query.target)?.score ?? 0)).toFixed(3)}`),
    )
  }
  const { rows, safe } = sweep(matrix)
  const best = [...rows].sort((left, right) => right.recall - left.recall || left.falsePositives.length - right.falsePositives.length)[0]
  console.log(`порог: безопасных (recall=1.0 и 0 ложных) — ${safe.length}`)
  console.log(`лучший по recall: порог ${best.threshold.toFixed(2)} — recall ${(best.recall * 100).toFixed(0)}%, промахи: ${best.missed.length ? JSON.stringify(best.missed) : 'нет'}, ложные: ${best.falsePositives.length ? JSON.stringify(best.falsePositives) : 'нет'}`)
  if (safe.length > 0) console.log(`безопасные пороги: ${safe.map((row) => row.threshold.toFixed(2)).join(', ')}`)
}

provider.close?.()
console.log('\nВывод: если безопасных порогов нет, semantic L1-ответ на этой модели включать нельзя —')
console.log('хит идёт кандидатом в L2 (safe-by-default) до валидации другой модели/реранкера.')
