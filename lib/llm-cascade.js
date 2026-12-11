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

/**
 * Таймаут L2 по умолчанию (078): кодовый ответ с hint и thinking укладывается в
 * 3–4.5 с, 5 с было впритык и давало provider-error → L3. Настраивается
 * `cascade.timeout_ms`.
 */
export const CASCADE_L2_TIMEOUT_MS = 15_000

/** Сколько символов L1-кандидата максимум уходит в промпт L2 (078). */
export const MAX_HINT_CHARS = 1_200

/**
 * Создать L2-провайдера для `runCascade`.
 *
 * @param {object} options — параметры.
 * @param {{ stream: Function }} options.llm — host LLM service.
 * @param {number} [options.timeoutMs] — таймаут одного L2-вызова.
 * @param {Function} [options.log] — лог.
 * @param {Function} [options.onDebug] — диагностика потока (chunk_count/text_len/finish).
 * @returns {(input: { query: string, preset: object, contract?: object, signal?: AbortSignal, hint?: string }) => Promise<{ answer: string, tokensSavedEstimate: number }>} провайдер.
 */
export function createLlmL2Provider({ llm, timeoutMs = CASCADE_L2_TIMEOUT_MS, log = () => {}, onDebug = () => {} } = {}) {
  if (!llm || typeof llm.stream !== 'function') {
    throw new TypeError('dsh-memory: для live L2 нужен llm.stream (сервис host)')
  }
  return async function l2({ query, preset, contract, signal, hint }) {
    const provider = String(preset?.provider ?? '').trim()
    const model = String(preset?.model ?? '').trim()
    if (provider === '' || model === '') throw new Error('dsh-memory: у L2-пресета нет provider/model')
    const marker = contract?.answer ?? 'ANSWER'
    const noAnswer = contract?.noAnswer ?? 'NO_ANSWER'
    // 078 (режим b): L1 уже содержит verified-ответ — передаём его кандидатом,
    // но не отдаём молча: L2 сам решает, отвечает ли кандидат на вопрос (та же
    // задача/язык/формат), иначе отвечает сам или NO_ANSWER → L3.
    const candidate = typeof hint === 'string' ? hint.trim().slice(0, MAX_HINT_CHARS) : ''
    const prompt = [
      'Ты — дешёвая модель L2. Отвечай только если уверен и можешь ответить коротко.',
      `Формат ответа строго: "${marker}: <ответ>" или "${noAnswer}".`,
      'Не добавляй пояснений к NO_ANSWER.',
      ...(candidate === '' ? [] : [
        'В памяти уже есть проверенный ответ-кандидат.',
        'Используй его, только если он полностью и верно отвечает на вопрос (та же задача, язык и формат).',
        'Если кандидат отвечает на другую задачу (например, суммирование вместо сортировки) — не используй его: ответь сам или NO_ANSWER.',
        `Кандидат: ${candidate}`,
      ]),
      `Вопрос: ${query}`,
    ].join('\n')
    const text = await collectStream(llm, {
      provider,
      model,
      maxTokens: preset?.maxTokens,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      signal,
    }, { timeoutMs, log, onDebug })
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
 * @param {{ timeoutMs: number, log: Function, onDebug?: Function }} control — контроль.
 * @returns {Promise<string>} текст ответа.
 */
async function collectStream(llm, options, { timeoutMs, log, onDebug = () => {} }) {
  const debug = { llm_found: true, has_stream: true, provider_created: true, chunk_count: 0, text_len: 0, finish: [], error: null }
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
      debug.chunk_count += 1
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
        text += chunk.text
        debug.text_len = text.length
      }
      if (chunk?.type === 'finish') {
        const reason = chunk.reason ?? {}
        debug.finish.push(reason.kind ?? 'unknown')
        if (reason.kind === 'aborted') throw Object.assign(new Error('L2 отменён'), { name: 'AbortError' })
        if (reason.kind === 'error') throw new Error(reason.failure?.message ?? 'L2 stream завершился ошибкой')
        // 078: `max-tokens` — ответ обрезан, `tool-calls` — модель не ответила
        // текстом. Это не ANSWER: не отдаём частичный ответ и не пишем по нему
        // draft, ход уходит в L3 (fallback). Полный ответ L3 и станет draft.
        if (reason.kind !== 'stop') {
          const what = reason.kind === 'max-tokens'
            ? 'L2 ответ обрезан по max-tokens (неполный)'
            : `L2 stream без текстового ответа: reason=${reason.kind ?? 'unknown'}`
          throw Object.assign(new Error(what), { name: 'IncompleteError' })
        }
      }
    }
    return text
  }
  try {
    const text = await Promise.race([collect(), timeout])
    log('debug', `L2 ответил: ${text.length} символов`)
    return text
  } catch (error) {
    debug.error = { name: error?.name ?? 'Error', message: error instanceof Error ? error.message : String(error), stack: String(error?.stack ?? '').slice(0, 400) }
    throw error
  } finally {
    try {
      onDebug(debug)
    } catch {
      // диагностика не должна ломать L2
    }
    clearTimeout(timer)
    options.signal?.removeEventListener?.('abort', forward)
    controller.abort()
  }
}
