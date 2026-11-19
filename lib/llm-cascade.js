/**
 * Живой L2-провайдер каскада (задача 041): дешёвая модель через host `ctx.llm`.
 *
 * Плагин не импортирует `@deepseek-ai/dsh-llm`: сервис передаётся объектом с
 * `stream(options)`. L3 не вызывается здесь — при NO_ANSWER/ошибке ход
 * возвращается host AgentLoop, который использует модель сессии.
 *
 * @module dsh-memory/llm-cascade
 */

import { estimateTokens } from './indexer.js'

/** Таймаут L2 по умолчанию: висящий провайдер не держит ход. */
export const CASCADE_L2_TIMEOUT_MS = 5_000

/**
 * Создать L2-провайдера для `runCascade`.
 *
 * @param {object} options — параметры.
 * @param {{ stream: Function }} options.llm — host LLM service.
 * @param {number} [options.timeoutMs] — таймаут одного L2-вызова.
 * @param {Function} [options.log] — лог.
 * @returns {(input: { query: string, preset: object, contract?: object, signal?: AbortSignal }) => Promise<{ answer: string, tokensSavedEstimate: number }>} провайдер.
 */
export function createLlmL2Provider({ llm, timeoutMs = CASCADE_L2_TIMEOUT_MS, log = () => {} } = {}) {
  if (!llm || typeof llm.stream !== 'function') {
    throw new TypeError('dsh-memory: для live L2 нужен llm.stream (сервис host)')
  }
  return async function l2({ query, preset, contract, signal }) {
    const provider = String(preset?.provider ?? '').trim()
    const model = String(preset?.model ?? '').trim()
    if (provider === '' || model === '') throw new Error('dsh-memory: у L2-пресета нет provider/model')
    const marker = contract?.answer ?? 'ANSWER'
    const noAnswer = contract?.noAnswer ?? 'NO_ANSWER'
    const prompt = [
      'Ты — дешёвая модель L2. Отвечай только если уверен и можешь ответить коротко.',
      `Формат ответа строго: "${marker}: <ответ>" или "${noAnswer}".`,
      'Не добавляй пояснений к NO_ANSWER.',
      `Вопрос: ${query}`,
    ].join('\n')
    const text = await collectStream(llm, {
      provider,
      model,
      maxTokens: preset?.maxTokens,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      signal,
    }, { timeoutMs, log })
    const answer = text.trim()
    if (answer === '') throw new Error('dsh-memory: L2 вернул пустой ответ')
    return {
      answer,
      tokensSavedEstimate: Math.max(1, estimateTokens(String(query))),
    }
  }
}

/**
 * Собрать текст одного stream-вызова с таймаутом/отменой.
 *
 * @param {{ stream: Function }} llm — LLM service.
 * @param {object} options — GenerateOptions.
 * @param {{ timeoutMs: number, log: Function }} control — контроль.
 * @returns {Promise<string>} текст ответа.
 */
async function collectStream(llm, options, { timeoutMs, log }) {
  const controller = new AbortController()
  const forward = () => controller.abort()
  if (options.signal?.aborted) controller.abort()
  else options.signal?.addEventListener?.('abort', forward, { once: true })
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(Object.assign(new Error(`L2 не ответил за ${timeoutMs} мс`), { name: 'TimeoutError' }))
    }, timeoutMs)
  })
  const collect = async () => {
    let text = ''
    const stream = llm.stream({ ...options, signal: controller.signal })
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') throw new Error('dsh-memory: llm.stream не вернул async iterable')
    for await (const chunk of stream) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      if (chunk?.type === 'finish') {
        const reason = chunk.reason ?? {}
        if (reason.kind === 'aborted') throw Object.assign(new Error('L2 отменён'), { name: 'AbortError' })
        if (reason.kind === 'error') throw new Error(reason.failure?.message ?? 'L2 stream завершился ошибкой')
      }
    }
    return text
  }
  try {
    const text = await Promise.race([collect(), timeout])
    log('debug', `L2 ответил: ${text.length} символов`)
    return text
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener?.('abort', forward)
    controller.abort()
  }
}
