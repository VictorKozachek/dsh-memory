/**
 * Живой L2 каскада (задача 041): host ctx.llm.stream → ANSWER/NO_ANSWER,
 * таймаут/отмена/ошибка, write-back draft и route L2/L3 без вызова L3 из плагина.
 *
 * Запуск: `npm test` (это `node --test`).
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { loadCascadePreset, runCascade } from '../lib/cascade.js'
import { CASCADE_L2_TIMEOUT_MS, createLlmL2Provider } from '../lib/llm-cascade.js'
import { openStore } from '../lib/store.js'

/** Хранилище на временном каталоге. */
function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-live-l2-'))
  const store = openStore({ dbPath: dir, namespace: 'demo' })
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return store
}

/** Fake LLM service с заданными chunks. */
function fakeLlm(chunks, calls = []) {
  return {
    stream(options) {
      calls.push(options)
      return (async function* stream() {
        for (const chunk of chunks) yield chunk
      })()
    },
  }
}

const PRESET = loadCascadePreset('triage')

test('L2 provider собирает ANSWER из host stream и оценивает savings > 0', async () => {
  const calls = []
  const provider = createLlmL2Provider({
    llm: fakeLlm([
      { type: 'text-delta', index: 0, text: 'ANSWER' },
      { type: 'text-delta', index: 0, text: ': 42' },
      { type: 'finish', reason: { kind: 'stop' } },
    ], calls),
  })
  const reply = await provider({ query: 'сколько будет 6 × 7?', preset: PRESET })
  assert.equal(reply.answer, 'ANSWER: 42')
  assert.ok(reply.tokensSavedEstimate > 0)
  assert.equal(calls[0].provider, PRESET.provider)
  assert.equal(calls[0].model, PRESET.model)
  assert.equal(calls[0].maxTokens, PRESET.maxTokens)
})

test('дефолтный таймаут L2 — 15 с: кодовый ответ с кандидатом успевает (078)', () => {
  assert.ok(CASCADE_L2_TIMEOUT_MS >= 10_000, `дефолт ${CASCADE_L2_TIMEOUT_MS} мс слишком узкий для кодовых ответов`)
})

test('hint: кандидат из L1 попадает в промпт L2 (078)', async () => {
  const calls = []
  const provider = createLlmL2Provider({
    llm: fakeLlm([
      { type: 'text-delta', index: 0, text: 'ANSWER: ok' },
      { type: 'finish', reason: { kind: 'stop' } },
    ], calls),
  })
  await provider({ query: 'напиши скрипт', preset: PRESET, hint: 'КАНДИДАТ-ТЕКСТ' })
  const prompt = calls[0].messages[0].content[0].text
  assert.match(prompt, /Кандидат: КАНДИДАТ-ТЕКСТ/u, 'кандидат должен быть в промпте')
  assert.match(prompt, /другую задачу/u, 'L2 должен быть предупреждён про другую задачу')

  calls.length = 0
  await provider({ query: 'напиши скрипт', preset: PRESET })
  assert.doesNotMatch(calls[0].messages[0].content[0].text, /Кандидат:/u, 'без hint блока кандидата нет')
})

test('finish=max-tokens: обрезанный ответ не принимается как ANSWER (078)', async () => {
  const provider = createLlmL2Provider({
    llm: fakeLlm([
      { type: 'text-delta', index: 0, text: 'ANSWER: import csv' },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ]),
  })
  await assert.rejects(
    () => provider({ query: 'напиши скрипт', preset: PRESET }),
    /max-tokens/u,
    'обрезанный поток должен считаться ошибкой, а не ответом',
  )
})

test('finish=tool-calls: без текстового ANSWER — тоже ошибка (078)', async () => {
  const provider = createLlmL2Provider({
    llm: fakeLlm([
      { type: 'text-delta', index: 0, text: 'ANSWER: частично' },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]),
  })
  await assert.rejects(() => provider({ query: 'напиши скрипт', preset: PRESET }), /tool-calls/u)
})

test('ANSWER → L2 без L3 и draft; NO_ANSWER → host L3 без draft', async (t) => {
  const store = tempStore(t)
  const answer = await runCascade({
    store,
    query: 'сколько будет 6 × 7?',
    providers: { l2: () => ({ answer: 'ANSWER: 42', tokensSavedEstimate: 5 }) },
    config: { cascade: { enabled: true } },
    allowHostL3: true,
  })
  assert.equal(answer.layer, 'L2')
  assert.equal(answer.answer, '42')
  assert.equal(answer.wroteBack, true)
  assert.equal(store.getEntry(answer.entryId).status, 'draft')
  assert.equal(store.getEntry(answer.entryId).confidence, 0.5)
  assert.equal(store.getEntry(answer.entryId).author, 'cascade:L2')
  const l2Route = store.listMetrics({ event: 'route' }).find((row) => row.payload.layer === 'L2')
  assert.ok(l2Route)
  assert.ok(l2Route.payload.tokens_saved_estimate > 0)

  const noAnswer = await runCascade({
    store,
    query: 'сложный вопрос без ответа',
    providers: { l2: () => 'NO_ANSWER' },
    config: { cascade: { enabled: true } },
    allowHostL3: true,
  })
  assert.equal(noAnswer.layer, 'L3')
  assert.equal(noAnswer.host, true)
  assert.equal(noAnswer.answer, null)
  assert.equal(store.listMetrics({ event: 'route' }).filter((row) => row.payload.layer === 'L3').length, 1)
})

test('L2 timeout/abort/error → host L3, ход не падает', async (t) => {
  const store = tempStore(t)
  const hanging = {
    stream() {
      return (async function* stream() {
        await new Promise(() => {})
      })()
    },
  }
  const provider = createLlmL2Provider({ llm: hanging, timeoutMs: 20 })
  const timeout = await runCascade({
    store,
    query: 'вопрос',
    providers: { l2: provider },
    config: { cascade: { enabled: true } },
    allowHostL3: true,
  })
  assert.equal(timeout.layer, 'L3')
  assert.equal(timeout.host, true)

  const controller = new AbortController()
  const aborting = {
    stream({ signal }) {
      return (async function* stream() {
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        yield { type: 'finish', reason: { kind: 'aborted' } }
      })()
    },
  }
  const aborted = createLlmL2Provider({ llm: aborting, timeoutMs: 5_000 })
  setTimeout(() => controller.abort(), 10)
  const cancelled = await runCascade({
    store,
    query: 'вопрос',
    providers: { l2: aborted },
    config: { cascade: { enabled: true } },
    allowHostL3: true,
    signal: controller.signal,
  })
  assert.equal(cancelled.layer, 'L3')
  assert.equal(cancelled.host, true)

  const failing = {
    stream() {
      return (async function* stream() {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'provider down' } } }
      })()
    },
  }
  const failed = await runCascade({
    store,
    query: 'вопрос',
    providers: { l2: createLlmL2Provider({ llm: failing }) },
    config: { cascade: { enabled: true } },
    allowHostL3: true,
  })
  assert.equal(failed.layer, 'L3')
  assert.equal(failed.host, true)
})

test('L2 provider без llm.stream — понятная ошибка', () => {
  assert.throws(() => createLlmL2Provider({ llm: null }), /llm\.stream/u)
})

test('strict --unhandled-rejections: timeout L2 не оставляет unhandled rejection', () => {
  const moduleUrl = new URL('../lib/llm-cascade.js', import.meta.url).href
  const script = `
    import { createLlmL2Provider } from ${JSON.stringify(moduleUrl)}
    const llm = { stream() { return (async function* () { await new Promise(() => {}) })() } }
    const provider = createLlmL2Provider({ llm, timeoutMs: 20 })
    await provider({ query: 'вопрос', preset: { provider: 'p', model: 'm' } }).catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 30))
    console.log('ok')
  `
  const output = execFileSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', script], { encoding: 'utf8' })
  assert.match(output, /ok/u)
})
