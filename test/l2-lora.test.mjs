/**
 * Тесты 087: датасет LoRA-L2 (парафразы/hard negatives/no-answer, split без
 * утечек), промпт L2 (совпадает с runtime 078/084), парсер контракта
 * ANSWER|NO_ANSWER, сборка диалогов и метрики.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  buildL2Conversations,
  buildL2Prompt,
  gradeAnswer,
  parseL2Reply,
  summarize,
  validateL2LoraDataset,
} from '../scripts/l2-lora-dataset.mjs'

const datasetUrl = new URL('../data/l2-lora-v1.json', import.meta.url)
const loadDataset = () => JSON.parse(readFileSync(datasetUrl, 'utf8'))

test('L2-LoRA датасет 087: домены, split, hard negatives, no-answer', () => {
  const dataset = loadDataset()
  const sizes = validateL2LoraDataset(dataset)
  assert.equal(sizes.answers, 18)
  assert.equal(sizes.paraphrases, 45)
  assert.ok(sizes.hardNegatives >= 15)
  assert.ok(sizes.noAnswer >= 10)
  assert.ok(sizes.domains >= 4)
  assert.deepEqual(dataset.contract, { answer: 'ANSWER', noAnswer: 'NO_ANSWER' })
  assert.ok(dataset.answers.some((answer) => answer.split === 'train'))
  assert.ok(dataset.answers.some((answer) => answer.split === 'test'))
  assert.ok(dataset.answers.every((answer) => Array.isArray(answer.expectAny) && answer.expectAny.length > 0))
  // sort-vs-sum и известные ложные L1 082 — в hard negatives.
  assert.ok(dataset.hardNegatives.some((item) => item.note.includes('sort-vs-sum')))
  assert.ok(dataset.hardNegatives.some((item) => item.note.includes('shared-память')))
  assert.ok(dataset.hardNegatives.some((item) => item.note.includes('CSV→repository')))
})

test('L2-LoRA: запросы train/test не пересекаются, hard negative не повторяет позитив', () => {
  const dataset = loadDataset()
  const clone = (mutate) => {
    const copy = JSON.parse(JSON.stringify(dataset))
    mutate(copy)
    return copy
  }
  // Валидный датасет проходит (проверка внутри validateL2LoraDataset).
  validateL2LoraDataset(dataset)
  // Одинаковый запрос в train и test — ошибка.
  assert.throws(() => validateL2LoraDataset(clone((copy) => {
    copy.noAnswer.push({ query: copy.answers.find((answer) => answer.split === 'train').title, split: 'test' })
  })), /встречается в train и test/u)
  // Hard negative, повторяющий позитив (тот же вопрос+кандидат), — ошибка.
  assert.throws(() => validateL2LoraDataset(clone((copy) => {
    const positive = copy.paraphrases[0]
    copy.answers.find((answer) => answer.id === positive.answerId).split = 'train'
    copy.hardNegatives.push({ query: positive.query, candidateId: positive.answerId, split: 'train', note: 'дубль позитива' })
  })), /повторяет позитив/u)
  // Секреты не принимаются.
  assert.throws(() => validateL2LoraDataset(clone((copy) => {
    copy.noAnswer.push({ query: 'api_key: sk-abcdefghijklmnop', split: 'train' })
  })), /секретный паттерн/u)
})

test('buildL2Conversations: позитивы → ANSWER, негативы/no-answer → NO_ANSWER, без утечки', () => {
  const dataset = loadDataset()
  const examples = buildL2Conversations(dataset)
  const train = examples.filter((example) => example.split === 'train')
  const test = examples.filter((example) => example.split === 'test')
  assert.ok(train.length > 100 && test.length > 50)
  for (const example of examples) {
    if (example.label === 1) {
      assert.ok(example.target.startsWith('ANSWER: '), 'позитив учит ANSWER: <ответ>')
      assert.ok(example.candidateId !== null && example.candidateText !== null)
      assert.ok(example.expectAny.length > 0)
    } else {
      assert.equal(example.target, 'NO_ANSWER', 'негатив/без кандидата учит NO_ANSWER')
      assert.deepEqual(example.expectAny, [])
    }
  }
  // Кодовые ответы — полноценные позитивы L2 (в отличие от 086-policy).
  assert.ok(examples.some((example) => example.candidateId === 'code-sum' && example.label === 1 && example.target.startsWith('ANSWER: ')))
  // sort-vs-sum (train) и shared-память (test) — негативы.
  const sort = examples.find((example) => example.query.includes('СОРТИРУЕТ') && example.candidateId === 'code-sum')
  assert.ok(sort !== undefined && sort.label === 0 && sort.split === 'train')
  const shared = examples.find((example) => example.query.includes('shared-память'))
  assert.ok(shared !== undefined && shared.label === 0 && shared.split === 'test' && shared.candidateId === 'arch-repository')
  // no-answer: без кандидата, label 0.
  const noAnswer = examples.filter((example) => example.source === 'no-answer')
  assert.ok(noAnswer.length > 0 && noAnswer.every((example) => example.candidateId === null && example.label === 0))
  // Нет пары «тот же вопрос+кандидат» с разными метками.
  const labels = new Map()
  for (const example of examples) {
    const key = `${example.query.trim().toLowerCase()}\u0000${example.candidateId ?? ''}`
    if (labels.has(key)) assert.equal(labels.get(key), example.label, `конфликт меток: ${example.query}`)
    labels.set(key, example.label)
  }
  // Тестовые запросы (title/paraphrase test-ответов) не встречаются в train.
  const testQueries = new Set()
  for (const answer of dataset.answers) {
    if (answer.split !== 'test') continue
    testQueries.add(answer.title.trim().toLowerCase())
    for (const item of dataset.paraphrases) if (item.answerId === answer.id) testQueries.add(item.query.trim().toLowerCase())
  }
  assert.ok(train.every((example) => !testQueries.has(example.query.trim().toLowerCase())))
})

test('buildL2Prompt: совпадает с runtime-промптом L2 (кандидат и без кандидата)', () => {
  const withCandidate = buildL2Prompt({ query: 'Чему равно произведение 47 и 19?', candidateText: '893' })
  assert.equal(withCandidate, [
    'Ты — дешёвая модель L2. Отвечай только если уверен и можешь ответить коротко.',
    'Формат ответа строго: "ANSWER: <ответ>" или "NO_ANSWER".',
    'Не добавляй пояснений к NO_ANSWER.',
    'В памяти уже есть проверенный ответ-кандидат.',
    'Используй его, только если он полностью и верно отвечает на вопрос (та же задача, язык и формат).',
    'Если кандидат отвечает на другую задачу (например, суммирование вместо сортировки) — не используй его: ответь сам или NO_ANSWER.',
    'Кандидат: 893',
    'Вопрос: Чему равно произведение 47 и 19?',
  ].join('\n'))
  const without = buildL2Prompt({ query: 'какая сейчас погода в Москве?' })
  assert.ok(!without.includes('Кандидат:'))
  assert.ok(without.endsWith('Вопрос: какая сейчас погода в Москве?'))
})

test('parseL2Reply: контракт ANSWER | NO_ANSWER, отказ и мусор', () => {
  assert.deepEqual(parseL2Reply('ANSWER: 893'), { contract: 'ANSWER', answer: '893' })
  assert.deepEqual(parseL2Reply('Answer: статья 105 УК РФ'), { contract: 'ANSWER', answer: 'статья 105 УК РФ' })
  assert.deepEqual(parseL2Reply('ANSWER 893'), { contract: 'ANSWER', answer: '893' })
  assert.deepEqual(parseL2Reply('NO_ANSWER'), { contract: 'NO_ANSWER', answer: null })
  assert.deepEqual(parseL2Reply('NO_ANSWER: нет уверенности'), { contract: 'NO_ANSWER', answer: null })
  assert.deepEqual(parseL2Reply('NO_ANSWER.'), { contract: 'NO_ANSWER', answer: null })
  assert.deepEqual(parseL2Reply('ANSWER: NO_ANSWER'), { contract: 'NO_ANSWER', answer: null })
  assert.deepEqual(parseL2Reply('ANSWER'), { contract: 'NO_ANSWER', answer: null })
  assert.deepEqual(parseL2Reply('просто текст'), { contract: 'INVALID', answer: null })
  assert.deepEqual(parseL2Reply(''), { contract: 'INVALID', answer: null })
})

test('gradeAnswer/summarize: correct / missed / false-answer / refusal-ok / invalid', () => {
  const positive = { label: 1, expectAny: ['893'] }
  const negative = { label: 0, expectAny: [] }
  const mk = (example, raw) => ({ example, parsed: parseL2Reply(raw), grade: gradeAnswer(example, parseL2Reply(raw)) })
  const rows = [
    mk(positive, 'ANSWER: 893'),
    mk(positive, 'ANSWER: 7006652'),
    mk(positive, 'NO_ANSWER'),
    mk(negative, 'NO_ANSWER'),
    mk(negative, 'ANSWER: 893'),
    mk(negative, 'болтовня'),
  ]
  assert.deepEqual(rows.map((row) => row.grade), ['correct', 'wrong-answer', 'missed', 'refusal-ok', 'false-answer', 'invalid'])
  const summary = summarize(rows)
  assert.equal(summary.total, 6)
  assert.equal(summary.shouldAnswer, 3)
  assert.equal(summary.shouldRefuse, 3)
  assert.equal(summary.answerRecall, 0.333)
  assert.equal(summary.falseAnswerRate, 0.333)
  assert.equal(summary.noAnswerRecall, 0.333)
  assert.equal(summary.contractAccuracy, 0.833)
  assert.equal(summary.correct, 1)
  assert.equal(summary.wrongAnswer, 1)
  assert.equal(summary.missed, 1)
  assert.equal(summary.falseAnswer, 1)
  assert.equal(summary.refusalOk, 1)
  assert.equal(summary.invalid, 1)
})
