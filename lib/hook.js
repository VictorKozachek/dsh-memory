/**
 * Per-turn хук инъекции памяти (задача 010).
 *
 * DSH даёт плагинам waterfall `agent/pre-step` (см. `packages/context/
 * time-context`): слушатель получает `{ agent, messages, turn, step, signal }`,
 * вызывает `next()` и может вернуть решение с дополнительными сообщениями.
 * Хук:
 * 1. берёт последнее **пользовательское** сообщение хода (claimed-сообщения
 *    шага, иначе — последнее `user/message` в логе сессии; свои plugin-вставки
 *    пропускаются), первые 200 символов уходят в `buildMemoryBlock`;
 * 2. открывает/переиспользует хранилище по `cwd` сессии (`session.header.cwd`)
 *    и namespace конфига (`namespace: auto` → имя каталога воркспейса);
 * 3. добавляет блок как `user`-сообщение с `source: { kind: 'plugin:<имя>',
 *    'dsh-memory', form: 'snapshot', sections: [...] }` — как это делает
 *    time-context, но без импорта `@deepseek-ai/dsh-llm`: сообщение строится
 *    по тем же полям и замораживается;
 * 4. любые ошибки (нет БД, битый индекс, отключённая инъекция) глотает — ход
 *    продолжается без памяти;
 * 5. инъекция выполняется на первом шаге хода или когда в шаг пришло новое
 *    пользовательское сообщение (steering), чтобы не вставлять один и тот же
 *    блок на каждый tool-шаг.
 *
 * Хранилища кэшируются по namespace и закрываются вместе с контекстом плагина
 * (`ctx.effect`). Успешная инъекция пишет и `route`-событие слоя L1 (задача
 * 011): оценку экономии считает `dsh-token-meter`, если сервис доступен, иначе
 * локальная эвристика (см. `lib/route.js`).
 *
 * @module dsh-memory/hook
 */

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'

import { autoindexEnabled, createAutoindexScheduler } from './autoindex.js'
import { resolveCascade, runCascade } from './cascade.js'
import { answerCompatibility } from './answer-compat.js'
import { consolidateMemory, explicitRememberRequest, provenanceFromInjection } from './consolidation.js'
import { cloudBudgetStatus, isLocalProvider, recordEconomyMetric, resolveCloudBudget } from './cloud-budget.js'
import { resolveNamespace, workspaceConfigFor } from './config.js'
import { createLlmL2Provider } from './llm-cascade.js'
import { autowriteKey, createAutowriteLimiter } from './autowrite.js'
import { estimateTokens } from './indexer.js'
import { INJECT_DEDUPE_WINDOW, buildMemoryBlockAsync, injectionEnabled, normalizeBlock } from './inject.js'
import { recordDispatchMetric, recordRouteMetric, recordSearchMetric } from './metrics.js'
import { createRouteReporter } from './route.js'
import { numberSet, sameArithmetic } from './numbers.js'
import { expandHome } from './metrics-export.js'
import { extractGuardFeatures, guardAccepts, parseGuardModel } from './retrieval-guard.js'
import { searchMemory } from './search.js'
import { isExpired } from './ttl.js'
import { databaseFile, openStore } from './store.js'
import { writeMemory } from './write.js'
import { optionalTokenMeter } from './token-meter.js'

/** Имя плагина в producer-owned kind (`plugin:<имя>`) внедрённого сообщения. */
export const PLUGIN_NAME = 'dsh-memory'

/** Имя события DSH, в которое встраивается память. */
export const PRE_STEP_EVENT = 'agent/pre-step'

/**
 * Зарегистрировать хук `agent/pre-step` в контексте плагина.
 *
 * @param {object} ctx — контекст cordis (нужен `on`; `effect` — для очистки).
 * @param {object} [options] — параметры хука.
 * @param {object} [options.config] — разрешённый конфиг плагина (см. `lib/config.js`).
 * @param {Record<string, string | undefined>} [options.env] — окружение (`DSH_MEMORY_INJECT`).
 * @param {{ enabled: boolean, dispatch: Function }} [options.dispatcher] — живой диспетчер ролей (025); disabled — не вызывается.
 * @param {(level: 'debug' | 'info' | 'warn', message: string) => void} [options.log] — лог.
 * @param {(workspace: string) => object} [options.storeFor] — общий резолвер local store (apply), чтобы не открывать дубликат соединения.
 * @param {(workspace: string) => object | null} [options.sharedStoreFor] — резолвер shared store.
 * @param {{ stream: Function } | null} [options.llm] — host LLM service для live L2.
 * @param {{ l2?: Function } | null} [options.cascadeProviders] — провайдеры L2 (тесты).
 * @returns {{ handler: Function, close: () => void } | null} зарегистрированный хук или null, если контекст не умеет `on`.
 */
export function registerMemoryInjection(ctx, { config = {}, env = process.env, log = () => {}, channels = [], dispatcher = null, autoindexer = null, indexer, storeFor = null, sharedStoreFor = null, llm = null, cascadeProviders = null } = {}) {
  if (typeof ctx?.on !== 'function') return null

  const dbPath = config.db_path ?? '~/.dsh/memory'
  const namespace = config.namespace ?? 'auto'
  const budgetMs = config.inject?.budget_ms ?? 500
  const configEnabled = config.inject?.enabled ?? true

  /** @type {Map<string, import('./store.js').MemoryStore>} */
  const stores = new Map()
  /** @type {Map<string, ReturnType<typeof createRouteReporter>>} */
  const reporters = new Map()
  /** @type {Map<string, { queries: string[], results: boolean[] }>} */
  const injectionHistory = new Map()
  /** @type {Map<number, { query: string, workspace: string }>} */
  const pendingHostL3 = new Map()
  const writeLimiter = createAutowriteLimiter({ limit: config.retention?.autowrite_per_turn ?? 3 })

  /** Ответы L2, ожидающие host-запрос L3: id/текст user-сообщения + TTL. */
  const pendingStreamAnswers = []
  /** @type {Map<string, { query: string, workspace: string, text: string, wrote: boolean }>} */
  const hostL3Attempts = new Map()
  const tokenMeter = optionalTokenMeter(ctx)
  const answerKey = (text) => String(text ?? '').trim().toLowerCase().replace(/\s+/gu, ' ')
  const l2PromptMarker = 'Ты — дешёвая модель L2.'
  // L1-ответ (075): готовым ответом считается только verified-запись kind=answer
  // (Q&A-канал). Обычные docs/facts — контекстная инъекция, после неё L2 нужен.
  // 080: L1-ответ ищется ТОЛЬКО по Q&A-каналу (заголовок verified-answer), а не
  // через searchMemory: его FTS/trigram-фолбэк на «сколько будет 47 × 19?»
  // находил answer про «1234 × 5678» по общим словам и отдавал 7006652 как
  // уверенный L1 memory hit. Плюс сверка чисел: если в вопросе есть числа
  // (операнды), множество чисел заголовка ответа должно совпадать — 47×19 не
  // равен 1234×5678, даже если заголовки похожи.
  // Semantic-канал (082): L1-ответ на смысловом парафразе доверяем только
  // эмбеддинг-каналу с косинусом ≥ cascade.semantic_threshold. Локальный
  // хэшированный провайдер помечен `semantic: false` (это лексика) и молчит:
  // иначе sort-vs-sum снова получил бы чужой скрипт (078).
  const semanticThreshold = Number.isFinite(Number(config.cascade?.semantic_threshold))
    ? Number(config.cascade.semantic_threshold)
    : 0.8
  // SAFE-BY-DEFAULT (возврат 082 из testing): на реальной e5-small безопасного
  // порога нет — «как настроить shared-память?» (0.835) и CSV-скрипт (0.820)
  // получали чужой L1-ответ, а art-парафраз (0.800) уже ниже порога 0.8. Поэтому
  // молчаливый semantic-L1-ответ включается ТОЛЬКО явным флагом
  // cascade.semantic_answers: true после калибровки модели/порога (083:
  // scripts/semantic-gate-calibration.mjs). По умолчанию semantic-хит не
  // отдаётся из L1, а уходит кандидатом в L2 (инъекция + hint, режим 078) —
  // решение остаётся за L2.
  const semanticAnswersEnabled = () => config.cascade?.semantic_answers === true
  // Каналы читаем на каждом ходе: embeddings-бандл регистрирует свой канал
  // после dsh-memory (тот же массив `channels` из index.js растёт при apply).
  const semanticChannels = () => (Array.isArray(channels) ? channels : [])
    .filter((channel) => channel?.semantic === true && typeof channel?.search === 'function')
  // 086: retrieval-guard — лёгкий классификатор «этот verified-ответ реально
  // отвечает на вопрос?» до отдачи semantic-L1-ответа. Модель обучается
  // scripts/train-retrieval-guard.mjs и лежит ВНЕ репозитория; включается
  // путём cascade.semantic_guard и работает только вместе с
  // semantic_answers:true. Ошибка загрузки — fail-closed: semantic-L1 не отдаём.
  const semanticGuardPath = typeof config.cascade?.semantic_guard === 'string' ? config.cascade.semantic_guard.trim() : ''
  let semanticGuard = null
  if (semanticGuardPath !== '') {
    try {
      semanticGuard = parseGuardModel(JSON.parse(readFileSync(expandHome(semanticGuardPath), 'utf8')))
      log('debug', `retrieval-guard загружен: ${semanticGuardPath}`)
    } catch (error) {
      semanticGuard = null
      log('warn', `retrieval-guard не загружен — semantic-L1 отключён: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Найти verified-ответ по смыслу: канал возвращает косинус (`{id, score}`),
   * запись обязана быть verified answer, живой по TTL и (при числах в вопросе)
   * с теми же операндами (080). Неуверенность → null (ход идёт в L2).
   *
   * @param {import('./store.js').MemoryStore} store — локальное хранилище.
   * @param {string} query — запрос хода.
   * @returns {Promise<Record<string, unknown> | null>} строка ответа или null.
   */
  const findSemanticAnswer = async (store, query) => {
    if (!semanticAnswersEnabled()) return null
    const activeChannels = semanticChannels()
    if (activeChannels.length === 0) return null
    const now = Date.now()
    const cardsDays = config.retention?.cards_days ?? 21
    const queryNumbers = numberSet(query)
    const hits = []
    for (const channel of activeChannels) {
      try {
        // kinds/status — чтобы verified answer не вытеснялся docs из top-N
        // (083: канал фильтрует их до limit); limit шире, чем 10.
        const found = await channel.search({ store, query, limit: 20, kinds: ['answer'], status: 'verified' })
        if (!Array.isArray(found)) continue
        for (const hit of found) hits.push({ id: Number(hit?.id), score: Number(hit?.score) })
      } catch {
        // Канал недоступен — как будто его нет: остаётся L2 с кандидатом.
      }
    }
    hits.sort((left, right) => right.score - left.score)
    for (const hit of hits) {
      if (!Number.isFinite(hit.score) || hit.score < semanticThreshold) break
      if (!Number.isSafeInteger(hit.id) || hit.id < 1) continue
      let entry = null
      try {
        entry = store.getEntry(hit.id)
      } catch {
        entry = null
      }
      if (entry === null || entry.kind !== 'answer' || entry.status !== 'verified' || entry.superseded_by) continue
      if (isExpired(entry, now, cardsDays)) continue
      // 080 + 088: при числах в вопросе чужие операнды или оператор — не
      // L1-ответ (47×19 ≠ 1234×5678; 47+19 ≠ 47×19; 19−47 ≠ 47−19).
      if (queryNumbers.size > 0 && !sameArithmetic(query, entry.title)) continue
      // 090: answer-compat — кандидат должен отвечать на вопрос, а не только
      // быть тематически близким: голый список симптомов не отвечает на
      // диагностический вопрос (и high-risk без вердикта — не L1).
      const compatibility = answerCompatibility({ query, title: entry.title, text: entry.text })
      try {
        store.recordMetric('answer-compat', {
          decision: compatibility.compatible ? 'accepted' : 'rejected',
          kind: compatibility.kind,
          risk: compatibility.risk,
          reason: compatibility.reason,
          missing: compatibility.missing.slice(0, 6),
          entry_id: Number(entry.id),
          score: Number.isFinite(hit.score) ? Number(hit.score.toFixed(4)) : null,
        })
      } catch {
        // метрика не должна ломать ход
      }
      if (!compatibility.compatible) continue
      // 086: guard до отдачи L1-ответа. Путь к модели задан, но модель не
      // загрузилась — fail-closed (не отдаём semantic-L1 молча).
      if (semanticGuardPath !== '') {
        if (semanticGuard === null) continue
        const decision = guardAccepts(semanticGuard, extractGuardFeatures({ query, title: entry.title, text: entry.text, score: hit.score }))
        if (!decision.pass) continue
      }
      return { ...entry, snippet: String(entry.text ?? ''), status: entry.status ?? 'verified', semanticScore: hit.score }
    }
    return null
  }

  const answerOnlySearch = async (store, input) => {
    const query = String(input?.query ?? '')
    // TTL: старый путь через searchMemory отсекал просроченные ответы
    // (isExpired в prepareSearch) — прямой вызов Q&A-канала обязан делать то же,
    // иначе просроченный verified-answer навсегда остаётся L1-ответом (регресс
    // 080, ревью). cards_days — из retention (дефолт 21), как у searchMemory.
    const now = typeof input?.now === 'function' ? input.now() : Date.now()
    const cardsDays = config.retention?.cards_days ?? 21
    const exact = store.searchVerifiedAnswersByTitle(query, { limit: 5 })
      // 088: тот же вопрос = те же числа И тот же оператор (порядок для − и /).
      .filter((entry) => sameArithmetic(query, entry.title))
      .filter((entry) => !isExpired(entry, now, cardsDays))
      .map((entry) => ({ ...entry, snippet: String(entry.text ?? ''), status: entry.status ?? 'verified' }))
    if (exact.length > 0) return exact
    // 082: точной/числовой формы нет — пробуем semantic-канал (парафразы).
    const semantic = await findSemanticAnswer(store, query)
    return semantic === null ? [] : [semantic]
  }
  /**
   * Verified-ответ, который уже попал в L1-инъекцию (078): смотрим entry_id из
   * `sources` блока и берём локальную запись. Релевантность здесь НЕ решается
   * лексически: похожий ответ может оказаться другой задачей (сортировка vs
   * суммирование), поэтому кандидат уходит в промпт L2, а решение — за L2
   * (режим b, согласован с оркестратором). Shared-строки (fact/decision) не
   * подходят по kind; чтобы не спутать их entry_id с локальным, сверяем
   * source_path/source_ref.
   *
   * @param {import('./store.js').MemoryStore | null} store — локальное хранилище.
   * @param {Array<Record<string, unknown>> | undefined} sources — источники инъекции.
   * @returns {Record<string, unknown> | null} verified-ответ или null.
   */
  const findInjectedVerifiedAnswer = (store, sources) => {
    if (store === null || store === undefined || !Array.isArray(sources)) return null
    for (const source of sources) {
      const id = Number(source?.entry_id)
      if (!Number.isSafeInteger(id) || id < 1) continue
      let entry = null
      try {
        entry = store.getEntry(id)
      } catch {
        entry = null
      }
      if (entry === null || entry === undefined) continue
      if (entry.kind !== 'answer' || entry.status !== 'verified') continue
      const sameSource = (source?.source_path ?? null) === (entry.source_path ?? null)
        && (source?.source_ref ?? null) === (entry.source_ref ?? null)
      if (!sameSource) continue
      return entry
    }
    return null
  }
  const userMessages = (options) => {
    const messages = Array.isArray(options?.messages) ? options.messages : []
    return messages.filter((message) => message?.role === 'user').map((message) => {
      const parts = Array.isArray(message.content) ? message.content : []
      const text = parts.filter((part) => part?.type === 'text').map((part) => part.text).join('')
      return { id: message.id, source: message.source, text, key: answerKey(text) }
    })
  }
  // llm/stream: при ANSWER L2 отдаём готовый ответ как поток ассистента,
  // не вызывая адаптер модели сессии (L3). DSH добавляет runtime-context
  // отдельным user-сообщением, поэтому ищем исходный id/текст среди всех user,
  // а не только последний.
  const onLlmStream = (options, next) => {
    const promptText = Array.isArray(options?.messages)
      ? options.messages.flatMap((message) => Array.isArray(message?.content) ? message.content : []).filter((part) => part?.type === 'text').map((part) => part.text).join('')
      : ''
    if (promptText.includes(l2PromptMarker)) return next()
    const now = Date.now()
    for (let index = pendingStreamAnswers.length - 1; index >= 0; index -= 1) {
      if (pendingStreamAnswers[index].expires <= now) pendingStreamAnswers.splice(index, 1)
    }
    const users = userMessages(options)
    const matchIndex = pendingStreamAnswers.findIndex((pending) =>
      (pending.id !== null && users.some((user) => user.id === pending.id))
      || (pending.text !== '' && users.some((user) => user.key === pending.text)))
    if (matchIndex === -1) return next()
    const [pending] = pendingStreamAnswers.splice(matchIndex, 1)
    return (async function* answerStream() {
      yield { type: 'text-delta', index: 0, text: pending.answer }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  }
  const offLlmStream = typeof ctx?.on === 'function' ? ctx.on('llm/stream', onLlmStream) : null
  const onAssistantStream = ({ frame } = {}) => {
    if (frame === undefined || frame === null) return
    if (frame.type === 'start') {
      const pending = pendingHostL3.get(frame.turn)
      if (pending !== undefined) hostL3Attempts.set(frame.attemptId, { ...pending, text: '', wrote: false })
      return
    }
    const buffer = hostL3Attempts.get(frame.attemptId)
    if (buffer === undefined) return
    if (frame.type === 'chunk') {
      if (frame.chunk?.type === 'text-delta' && typeof frame.chunk.text === 'string') buffer.text += frame.chunk.text
      return
    }
    if (frame.type !== 'end') return
    try {
      if (!buffer.wrote && buffer.text.trim() !== '') {
        const target = localStoreFor(buffer.workspace)
        const key = buffer.writeKey ?? buffer.query
        if (!writeLimiter.canWrite(key)) {
          try {
            target.recordMetric('write_rate_limited', { key: String(key).slice(0, 80), limit: writeLimiter.limit })
          } catch {
            // метрика не должна ломать ход
          }
          buffer.wrote = true
          pendingHostL3.delete(frame.turn)
          return
        }
        // 089: к write-back прикладываем проверяемый провенанс из L1-инъекции
        // (entry:<id> verified-записей) — source-backed ответ получает источник,
        // а не только синтетический cascade:L3.
        const writeSources = [
          ...(Array.isArray(buffer.sources) ? buffer.sources : []),
          { ref: 'cascade:L3' },
        ]
        const written = writeMemory(target, {
          kind: 'answer',
          title: buffer.query,
          text: buffer.text,
          sources: writeSources,
          confidence: 0.6,
          author: 'cascade:L3',
        }, { quotaKey: buffer.workspace })
        if (written.deduped !== true) writeLimiter.consume(key)
        // 089: авто-консолидация draft→verified (явное «запомни», trusted-источник,
        // консенсус L2↔L3 в low-risk; иначе draft). Ошибка не ломает write-back.
        try {
          consolidateMemory(target, {
            entryId: written.id,
            layer: 'L3',
            explicitRemember: buffer.explicitRemember === true,
            config: config.consolidation ?? null,
            retention: config.retention ?? null,
          })
        } catch (error) {
          log('warn', `консолидация L3-write-back пропущена: ${error instanceof Error ? error.message : String(error)}`)
        }
        buffer.wrote = true
        pendingHostL3.delete(frame.turn)
      }
    } catch (error) {
      log('warn', `L3 write-back пропущен: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      hostL3Attempts.delete(frame.attemptId)
      if (buffer.wrote) pendingHostL3.delete(frame.turn)
    }
  }
  const offAssistantStream = typeof ctx?.on === 'function' ? ctx.on('agent/assistant-stream', onAssistantStream) : null
  const getLlm = () => {
    if (llm !== null) return llm
    try {
      if (typeof ctx?.get === 'function') return ctx.get('llm', false) ?? null
    } catch {
      // сервис llm опционален
    }
    return ctx?.llm ?? null
  }
  const autoindex = autoindexer ?? createAutoindexScheduler({
    ...(indexer === undefined ? {} : { indexer }),
    logger: log,
  })

  const reporterForStore = (store) => {
    if (!reporters.has(store.namespace)) {
      reporters.set(store.namespace, createRouteReporter(store, { tokenMeter }))
    }
    return reporters.get(store.namespace)
  }

  /** Открыть/взять хранилище для воркспейса сессии. */
  const internalStoreFor = (workspace) => {
    const name = resolveNamespace(namespace, workspace)
    let store = stores.get(name)
    if (store === undefined) {
      store = openStore({
        dbPath,
        namespace: name,
        onChange: (change) => {
          try {
            ctx?.emit?.('memory/entries-changed', change)
          } catch {
            // подписчик не должен ломать запись
          }
        },
      })
      stores.set(name, store)
      reporterForStore(store)
      log('debug', `хранилище памяти открыто: namespace "${name}"`)
    }
    return store
  }
  // apply передаёт свой storeFor: хук и memory.* должны использовать одно
  // соединение на namespace (задача 038), а не открывать второе.
  const localStoreFor = typeof storeFor === 'function' ? storeFor : internalStoreFor

  /** Репортёр route-событий для воркспейса (см. `lib/route.js`). */
  const reporterFor = (workspace) => reporterForStore(localStoreFor(workspace))

  /** Записать dispatch-метрику (028); ошибка метрики не ломает ход. */
  const recordDispatch = (workspace, dispatched) => {
    try {
      recordDispatchMetric(localStoreFor(workspace), {
        subtopics: dispatched?.subtopics ?? 0,
        roles: dispatched?.roles ?? [],
        durationsMs: dispatched?.durationsMs ?? {},
        strategy: dispatched?.strategy ?? 'priority',
        fallback: dispatched?.fallback === true,
        reason: dispatched?.reason ?? '',
        latencyMs: dispatched?.latencyMs ?? 0,
      })
    } catch {
      // метрика вспомогательная
    }
  }

  const close = () => {
    try {
      offAssistantStream?.()
      offLlmStream?.()
    } catch {
      // выгрузка не должна падать
    }
    pendingHostL3.clear()
    pendingStreamAnswers.length = 0
    injectionHistory.clear()
    hostL3Attempts.clear()
    // Внешний store принадлежит apply: хук его не закрывает.
    if (typeof storeFor !== 'function') {
      for (const store of stores.values()) {
        try {
          store.close()
        } catch {
          // Закрытие не должно мешать выгрузке плагина.
        }
      }
    }
    stores.clear()
    reporters.clear()
  }

  const recentBlockMessages = (payload) => {
    const claimed = Array.isArray(payload?.messages) ? payload.messages : []
    const events = payload?.agent?.session?.events
    const recentEvents = Array.isArray(events)
      ? events.slice(-INJECT_DEDUPE_WINDOW).map((event) => event?.data ?? event)
      : []
    return [...claimed, ...recentEvents]
  }
  const isDuplicateBlock = (payload, block) => {
    const target = normalizeBlock(block)
    if (target === '') return false
    return recentBlockMessages(payload).some((message) => {
      const kind = message?.source?.kind
      return typeof kind === 'string' && kind.startsWith('plugin:dsh-memory')
        && normalizeBlock(messageText(message)) === target
    })
  }
  const recordL2Debug = (store, payload) => {
    try {
      const error = payload.error === null || payload.error === undefined
        ? null
        : { name: String(payload.error.name ?? 'Error'), message: String(payload.error.message ?? payload.error).slice(0, 400), stack: String(payload.error.stack ?? '').slice(0, 400) }
      store.recordMetric('L2-debug', {
        attempted: payload.attempted === true,
        layer: typeof payload.layer === 'string' ? payload.layer : null,
        reason: typeof payload.reason === 'string' ? payload.reason : null,
        llm_found: payload.llm_found === true,
        has_stream: payload.has_stream === true,
        provider_created: payload.provider_created === true,
        chunk_count: Number(payload.chunk_count) || 0,
        text_len: Number(payload.text_len) || 0,
        finish: Array.isArray(payload.finish) ? payload.finish : [],
        run_result: String(payload.run_result ?? '').slice(0, 800),
        error,
      })
    } catch (error) {
      log('debug', `L2-debug метрика не записана: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const recordL2Attempt = (store, { reason, tokensSavedEstimate = 0, latencyMs = 0, raw = '', parsedStatus = null }) => {
    try {
      recordRouteMetric(store, {
        layer: 'L2-attempt',
        reason,
        tokensSavedEstimate,
        injectedTokens: 0,
        latencyMs,
        raw,
        parsedStatus,
      })
    } catch (error) {
      log('debug', `L2-attempt метрика не записана: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const historyFor = (store) => {
    let history = injectionHistory.get(store.namespace)
    if (history === undefined) {
      history = { queries: [], results: [] }
      injectionHistory.set(store.namespace, history)
    }
    return history
  }

  const handler = async (payload, next) => {
    const decision = await next()
    if (decision?.kind === 'reject') return decision
    if (payload?.signal?.aborted) return decision
    const injectEnabled = injectionEnabled(env, configEnabled)
    try {
      const claimed = humanMessages(payload?.messages)
      // Не первый шаг и нет нового пользовательского сообщения — этот ход уже
      // получил память на первом шаге.
      if (payload?.step !== 1 && claimed.length === 0) return decision
      const claimedUser = claimed.length > 0 ? claimed[claimed.length - 1] : null
      const message = claimedUser !== null
        ? messageText(claimedUser)
        : lastUserMessageFromSession(payload?.agent)
      if (message.trim() === '') return decision
      // 089: явное пользовательское «запомни/подтверждаю» в этом ходе —
      // human-подтверждение для авто-консолидации write-back.
      const explicitRemember = explicitRememberRequest(message)

      const workspace = payload?.agent?.session?.header?.cwd ?? process.cwd()
      // При выключенной инъекции cascade всё равно должен работать: L2 — не
      // инъекция, а отдельный слой. Без cascade делать нечего.
      if (!injectEnabled && config.cascade?.enabled !== true) return decision
      // Opt-out автоиндексации не должен создавать новую БД ради поиска:
      // если БД ещё нет, ход просто идёт без памяти.
      if (injectEnabled && !autoindexEnabled(env, config)) {
        const existing = databaseFile(dbPath, resolveNamespace(namespace, workspace))
        if (!existsSync(existing)) return decision
      }
      let injectionStore = null
      let result = { block: null, hits: 0, included: 0, tokens: 0, latencyMs: 0, error: null, deduped: false, blockHash: null, adaptive: null }
      if (injectEnabled) {
        // Первый ход в пустом воркспейсе: индексация в фоне, не блокируя ход.
        try {
          autoindex.maybeSchedule({ store: localStoreFor(workspace), workspace, config, env })
        } catch (error) {
          log('warn', `автоиндексация не запланирована: ${error instanceof Error ? error.message : String(error)}`)
        }
        injectionStore = localStoreFor(workspace)
        // Per-workspace override (056): top_k/token_budget/recency/class берутся
        // из `workspaces.<namespace>`, с фолбэком на глобальные и потолками.
        const workspaceConfig = workspaceConfigFor(config, injectionStore.namespace)
        const history = historyFor(injectionStore)
        const queryKey = normalizeBlock(message).slice(0, 200).toLowerCase()
        const repeat = history.queries.slice(-5).includes(queryKey)
        const hitRate = history.results.length >= 3
          ? history.results.filter(Boolean).length / history.results.length
          : 0
        result = await buildMemoryBlockAsync(injectionStore, message, {
          topK: workspaceConfig.topK,
          tokenBudget: workspaceConfig.tokenBudget,
          snippetChars: workspaceConfig.snippetChars,
          recencyDays: workspaceConfig.recencyDays,
          classPriority: workspaceConfig.classPriority,
          env,
          configEnabled,
          synonyms: config.search?.synonyms ?? true,
          channels,
          signal: payload?.signal,
          budgetMs,
          repeat,
          hitRate,
          sharedStore: config.shared?.inject === false ? null : (sharedStoreFor?.(workspace) ?? null),
          sharedKinds: config.shared?.kinds ?? ['fact', 'decision'],
          sharedRequireVerified: config.shared?.require_verified !== false,
        })
        if (payload?.signal?.aborted) return decision
        history.queries.push(queryKey)
        history.queries = history.queries.slice(-10)
        history.results.push(result.hits > 0)
        history.results = history.results.slice(-10)
      }
      if (injectEnabled && result.block !== null && isDuplicateBlock(payload, result.block)) {
        result.block = null
        result.tokens = 0
        result.included = 0
        result.deduped = true
        log('debug', `инъекция памяти: блок ${result.blockHash ?? ''} уже есть в последних сообщениях — пропущен`)
        try {
          recordSearchMetric(injectionStore, {
            query: message,
            hits: result.hits,
            tokensSaved: 0,
            latencyMs: result.latencyMs,
            injected: false,
            deduped: true,
          })
        } catch {
          // метрика не должна ломать ход
        }
        return decision
      }
      if (result.adaptive?.reason !== undefined && result.adaptive?.reason !== null) {
        log('debug', `инъекция памяти: адаптивный бюджет (${result.adaptive.reason}), top_k=${result.adaptive.topK}, snippet=${result.adaptive.snippetChars}`)
      }

      // 084 (super memory, local-first): облачный бюджет, экономия и метрики.
      // L1-ответ (verified answer) и локальный L2 не тратят облако; облачный L3
      // (host AgentLoop) — тратит. При исчерпании бюджета ход не уходит в
      // облако, а получает явное сообщение-деградацию (без L3).
      const budgetConfig = resolveCloudBudget(config)
      let cascadePreset = null
      try {
        cascadePreset = resolveCascade(config).preset
      } catch {
        cascadePreset = null
      }
      const cloudL2 = cascadePreset !== null && !isLocalProvider(cascadePreset.provider, budgetConfig.local_providers)
      const economyTokensIn = estimateTokens(message) + (Number(result.tokens) || 0)
      const costOf = (tokensIn, tokensOut) => (tokensIn / 1000) * budgetConfig.price_in_per_1k + (tokensOut / 1000) * budgetConfig.price_out_per_1k
      /** Записать economy-событие хода (namespace = тенант); ошибка метрики не ломает ход. */
      const recordEconomy = (store, fields) => {
        try {
          recordEconomyMetric(store, {
            namespace: store.namespace,
            cloud_tokens_in: 0,
            cloud_tokens_out: 0,
            cost_usd: 0,
            cloud_calls_avoided: false,
            local_l2: false,
            l1_answer: false,
            budget_exhausted: false,
            budget_degraded: false,
            ...fields,
          })
        } catch {
          // метрика не должна ломать ход
        }
      }
      /** Ответить сообщением-деградацией в обход host L3. */
      const answerWithMessage = (text) => {
        pendingStreamAnswers.push({
          id: typeof claimedUser?.id === 'string' ? claimedUser.id : null,
          text: answerKey(message),
          answer: text,
          expires: Date.now() + 60_000,
        })
      }

      // Контекстная инъекция [memory] не зависит от каскада: при L1/L2-ответе
      // блок всё равно остаётся в сообщениях хода, при NO_ANSWER — уходит в L3.
      let injectionAttached = false
      const attachInjection = (base) => {
        if (result.block === null || injectionAttached) return base
        injectionAttached = true
        try {
          reporterFor(workspace)?.record({ layer: 'L1', reason: 'memory injection', text: result.block, sources: result.sources })
        } catch {
          // см. риск «плагин молчит при ошибке» в PLAN.md
        }
        return { ...base, messages: [...base.messages, createPluginMessage(result.block)] }
      }

      // Мягкий каскад L2 (дешёвая модель) → L3 (host AgentLoop) работает и при
      // контекстной инъекции: [memory]-блок — это контекст, а не L1-ответ.
      // Готовый L1-ответ (verified answer) по-прежнему обходит L2.
      // cascade.enabled=false сохраняет прежнее поведение.
      if (config.cascade?.enabled === true) {
        const l2Started = performance.now()
        const cascadeStore = localStoreFor(workspace)
        const writeKey = autowriteKey({
          query: message,
          sessionId: payload?.agent?.session?.header?.id ?? payload?.agent?.session?.header?.sessionId ?? '',
          turn: Number(payload?.turn) || 0,
        }).key
        const debug = { llm_found: false, has_stream: false, provider_created: false, chunk_count: 0, text_len: 0, run_result: '', error: null }
        // 084 (ревью): L1-ответ (verified answer, exact/числа) БЕСПЛАТЕН и не
        // зависит от облачного бюджета — ищем его ДО бюджетного гейта и отдаём
        // при любом состоянии бюджета. Раньше при исчерпанном бюджете и
        // облачном пресете triage хук сразу отдавал деградацию и переставал
        // отвечать даже точными verified-ответами (нарушение local-first).
        let earlyAnswer = null
        try {
          // 082 сделал answerOnlySearch async (Q&A-канал + semantic при
          // semantic_answers:true) — здесь обязательно await, иначе промис не
          // массив и L1-ответ при исчерпанном бюджете снова терялся (интеграция
          // 082/083/084, возврат из testing).
          const found = await answerOnlySearch(cascadeStore, { query: message, k: 1, status: 'verified' })
          earlyAnswer = Array.isArray(found) && found.length > 0 && String(found[0]?.snippet ?? '').trim() !== '' ? String(found[0].snippet) : null
        } catch {
          earlyAnswer = null
        }
        if (earlyAnswer !== null) {
          try {
            reporterFor(workspace)?.record({ layer: 'L1', reason: 'memory hit', tokensSavedEstimate: 0, injectedTokens: 0 })
          } catch {
            // метрика не должна ломать ход
          }
          recordL2Attempt(cascadeStore, { reason: 'not-attempted', parsedStatus: 'NOT_ATTEMPTED' })
          debug.attempted = false
          debug.layer = 'L1'
          debug.reason = 'l1-answer'
          // Форма L2-debug как у пути runCascade: run_result фиксирует L1-ответ.
          debug.run_result = JSON.stringify({ layer: 'L1', answer: earlyAnswer, wroteBack: false, status: 'verified', error: null, l2: { attempted: false, reason: 'not-attempted' } }).slice(0, 800)
          recordL2Debug(cascadeStore, debug)
          recordEconomy(cascadeStore, { layer: 'L1', l1_answer: true, cloud_calls_avoided: true })
          pendingStreamAnswers.push({
            id: typeof claimedUser?.id === 'string' ? claimedUser.id : null,
            text: answerKey(message),
            answer: earlyAnswer,
            expires: Date.now() + 60_000,
          })
          return attachInjection(decision)
        }
        // 084: бюджет облака для этого namespace (тенанта).
        const budget = budgetConfig.enabled
          ? cloudBudgetStatus(cascadeStore, { namespace: cascadeStore.namespace, max_calls: budgetConfig.max_calls, window_ms: budgetConfig.window_ms })
          : null
        /** Передать ход host L3, если бюджет позволяет; иначе — явная деградация. */
        const handOffToHostL3 = ({ cloudCalls = 0, localL2 = false } = {}) => {
          const l3Cloud = budgetConfig.l3_cloud !== false
          if (budget !== null && l3Cloud && budget.used + cloudCalls >= budget.limit) {
            recordEconomy(cascadeStore, {
              layer: 'blocked',
              cloud_calls: cloudCalls,
              cloud_tokens_in: cloudCalls > 0 ? economyTokensIn : 0,
              cost_usd: cloudCalls > 0 ? costOf(economyTokensIn, 0) : 0,
              local_l2: localL2,
              budget_exhausted: true,
              budget_degraded: true,
            })
            answerWithMessage(budgetConfig.exhausted_message)
            return false
          }
          const tokensIn = (cloudCalls > 0 ? economyTokensIn : 0) + (l3Cloud ? economyTokensIn : 0)
          recordEconomy(cascadeStore, {
            layer: 'L3',
            cloud_calls: cloudCalls + (l3Cloud ? 1 : 0),
            local_l2: localL2,
            cloud_tokens_in: tokensIn,
            cost_usd: costOf(tokensIn, 0),
          })
          if (typeof payload?.turn === 'number') {
            pendingHostL3.set(payload.turn, {
              query: message,
              workspace,
              writeKey,
              // 089: провенанс из инъекции (verified-записи, попавшие в контекст)
              // и явное «запомни» — для source-backed/human консолидации L3-ответа.
              sources: provenanceFromInjection(cascadeStore, result?.sources),
              explicitRemember,
            })
          }
          return true
        }
        if (budget !== null && cloudL2 && budget.exhausted) {
          // L1-ответ уже проверен выше (он бесплатен и отдаётся при любом
          // бюджете). Здесь облачный L2 при исчерпанном бюджете не вызываем;
          // L3 тоже нельзя — явная деградация.
          recordL2Attempt(cascadeStore, { reason: 'budget-exhausted', parsedStatus: 'NOT_ATTEMPTED' })
          debug.attempted = false
          debug.layer = null
          debug.reason = 'budget-exhausted'
          recordL2Debug(cascadeStore, debug)
          recordEconomy(cascadeStore, { layer: 'blocked', budget_exhausted: true, budget_degraded: true })
          answerWithMessage(budgetConfig.exhausted_message)
          log('debug', 'каскад: облачный бюджет исчерпан — L2/L3 пропущены')
          return attachInjection(decision)
        }
        let l2Provider = cascadeProviders?.l2
        let providerError = null
        if (typeof l2Provider !== 'function') {
          const llmService = getLlm()
          debug.llm_found = llmService !== null && llmService !== undefined
          debug.has_stream = typeof llmService?.stream === 'function'
          if (debug.has_stream) {
            try {
              l2Provider = createLlmL2Provider({
                llm: llmService,
                // 078: таймаут из конфига (cascade.timeout_ms), иначе дефолт
                // провайдера — иначе кодовый L2-ответ упирался в 5 с.
                timeoutMs: config.cascade?.timeout_ms,
                log: (level, text) => log(level, text),
                onDebug: (info) => Object.assign(debug, info),
              })
              debug.provider_created = true
            } catch (error) {
              providerError = error instanceof Error ? error.message : String(error)
              debug.error = { name: error?.name ?? 'Error', message: providerError, stack: error?.stack ?? '' }
              log('warn', `L2-провайдер не создан: ${providerError}`)
            }
          }
        } else {
          debug.llm_found = true
          debug.has_stream = true
          debug.provider_created = true
        }
        if (typeof l2Provider !== 'function') {
          const reason = providerError === null ? 'no-llm' : `provider-error:${providerError}`
          if (providerError === null) {
            log('warn', "L2: llm.stream недоступен (ctx.get('llm') не вернул сервис); ход идёт на L3")
            debug.error = { name: 'NoLlm', message: 'ctx.get(\'llm\') не вернул сервис', stack: '' }
          }
          recordL2Attempt(cascadeStore, { reason, latencyMs: performance.now() - l2Started, parsedStatus: 'ERROR' })
          recordL2Debug(cascadeStore, debug)
          if (!handOffToHostL3({})) {
            debug.layer = 'blocked'
            debug.reason = 'budget-exhausted'
            recordL2Debug(cascadeStore, debug)
          }
          return attachInjection(decision)
        }
        try {
          // 078 (режим b): verified-ответ из L1-инъекции передаём кандидатом в
          // L2 — L2 подтверждает его, отвечает сам или NO_ANSWER → L3. Молча из
          // L1 отвечаем только на точное/префиксное совпадение (077,
          // answerOnlySearch ниже): лексически близкий кандидат может быть
          // другой задачей (суммирование vs сортировка), и отдавать его без
          // проверки нельзя.
          const injectedAnswer = findInjectedVerifiedAnswer(injectionStore, result.sources)
          const hint = injectedAnswer === null ? '' : String(injectedAnswer.text ?? injectedAnswer.title ?? '')
          const l2ForCascade = hint === '' ? l2Provider : (input) => l2Provider({ ...input, hint })
          const cascaded = await runCascade({
            store: cascadeStore,
            query: message,
            providers: { l2: l2ForCascade },
            search: answerOnlySearch,
            config,
            tokenMeter,
            allowHostL3: true,
            signal: payload?.signal,
            writeLimiter,
            writeKey,
            quotaKey: workspace,
          })
          // 089: L2/L3-провайдер каскада уже сделал write-back draft — пытаемся
          // авто-консолидировать (source-backed/consensus/human); иначе draft.
          if (cascaded?.entryId !== null && cascaded?.entryId !== undefined && (cascaded.layer === 'L2' || cascaded.layer === 'L3')) {
            try {
              consolidateMemory(cascadeStore, {
                entryId: cascaded.entryId,
                layer: cascaded.layer,
                explicitRemember,
                config: config.consolidation ?? null,
                retention: config.retention ?? null,
              })
            } catch (error) {
              log('warn', `консолидация write-back пропущена: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
          debug.run_result = JSON.stringify(cascaded ?? null).slice(0, 800)
          const latencyMs = performance.now() - l2Started
          const l2 = cascaded?.l2 ?? { attempted: false, reason: 'not-attempted', error: null, tokensSavedEstimate: 0 }
          if (l2.reason === 'error' && debug.error === null) debug.error = { name: 'L2Error', message: l2.error ?? 'L2 error', stack: '' }
          // L2 не вызывался (например, собственный L1-поиск каскада нашёл запись)
          // — это отдельный исход, а не NO_ANSWER: иначе неотличимо от пустого потока.
          const l1Answer = cascaded?.layer === 'L1' && typeof cascaded.answer === 'string' && cascaded.answer.trim() !== ''
          debug.attempted = l2.attempted === true
          debug.layer = typeof cascaded?.layer === 'string' ? cascaded.layer : null
          debug.reason = l1Answer ? 'l1-answer' : l2.reason
          const reason = l2.reason === 'answer'
            ? 'answer'
            : l2.reason === 'error'
              ? `provider-error:${l2.error ?? 'unknown'}`
              : l2.reason === 'not-attempted'
                ? 'not-attempted'
                : 'no-answer'
          recordL2Attempt(cascadeStore, {
            reason,
            tokensSavedEstimate: l2.tokensSavedEstimate ?? 0,
            latencyMs: l2.latencyMs ?? latencyMs,
            raw: l2.raw ?? '',
            parsedStatus: l2.parsedStatus ?? (l2.reason === 'error' ? 'ERROR' : l2.reason === 'answer' ? 'ANSWER' : l2.reason === 'not-attempted' ? 'NOT_ATTEMPTED' : 'NO_ANSWER'),
          })
          recordL2Debug(cascadeStore, debug)
          if (payload?.signal?.aborted) return decision
          const answering = (cascaded?.layer === 'L2' || l1Answer) && typeof cascaded.answer === 'string' && cascaded.answer.trim() !== ''
          // 084: экономика хода. L1-ответ и локальный L2 не тратят облако —
          // это и есть cloud_calls_avoided; облачный L2/L3 — тратят.
          const localL2Attempted = l2.attempted === true && !cloudL2
          const cloudL2Attempted = l2.attempted === true && cloudL2
          if (answering && l1Answer) {
            recordEconomy(cascadeStore, { layer: 'L1', l1_answer: true, cloud_calls_avoided: true })
          } else if (answering) {
            if (cloudL2Attempted) {
              const tokensOut = estimateTokens(String(cascaded.answer))
              recordEconomy(cascadeStore, {
                layer: 'L2',
                cloud_calls: 1,
                cloud_tokens_in: economyTokensIn,
                cloud_tokens_out: tokensOut,
                cost_usd: costOf(economyTokensIn, tokensOut),
              })
            } else {
              recordEconomy(cascadeStore, { layer: 'L2', local_l2: true, cloud_calls_avoided: true })
            }
          }
          if (answering) {
            // Не добавляем user/plugin-сообщение: AgentLoop всё равно вызвал бы
            // основную модель. Ответ отдаст llm/stream-перехватчик как ассистента.
            // L1-ответ (verified answer) так же экономит L3, как и L2.
            pendingStreamAnswers.push({
              id: typeof claimedUser?.id === 'string' ? claimedUser.id : null,
              text: answerKey(message),
              answer: cascaded.answer,
              expires: Date.now() + 60_000,
            })
            return attachInjection(decision)
          }
          // NO_ANSWER/ошибка L2: L3 вызывает host AgentLoop (модель сессии).
          // Запоминаем ход, чтобы сохранить ответ L3 из assistant-stream как draft.
          if (!handOffToHostL3({ cloudCalls: cloudL2Attempted ? 1 : 0, localL2: localL2Attempted })) {
            debug.layer = 'blocked'
            debug.reason = 'budget-exhausted'
            recordL2Debug(cascadeStore, debug)
          }
          log('debug', `каскад: слой ${cascaded?.layer ?? 'L3'} → host L3`)
          return attachInjection(decision)
        } catch (error) {
          if (payload?.signal?.aborted || error?.name === 'AbortError') return decision
          const messageText = error instanceof Error ? error.message : String(error)
          debug.error = { name: error?.name ?? 'Error', message: messageText, stack: error?.stack ?? '' }
          recordL2Attempt(cascadeStore, { reason: `provider-error:${messageText}`, latencyMs: performance.now() - l2Started, parsedStatus: 'ERROR' })
          recordL2Debug(cascadeStore, debug)
          if (!handOffToHostL3({})) {
            debug.layer = 'blocked'
            debug.reason = 'budget-exhausted'
            recordL2Debug(cascadeStore, debug)
          }
          log('warn', `каскад L2 пропущен: ${messageText}`)
          return attachInjection(decision)
        }
      }

      // 084: бюджет облака действует и без каскада — в этом режиме ход идёт
      // прямо в host L3 (облачный вызов).
      if (config.cascade?.enabled !== true && budgetConfig.enabled) {
        const tailStore = localStoreFor(workspace)
        const tailBudget = cloudBudgetStatus(tailStore, { namespace: tailStore.namespace, max_calls: budgetConfig.max_calls, window_ms: budgetConfig.window_ms })
        const l3Cloud = budgetConfig.l3_cloud !== false
        if (l3Cloud && tailBudget.exhausted) {
          recordEconomy(tailStore, { layer: 'blocked', budget_exhausted: true, budget_degraded: true })
          answerWithMessage(budgetConfig.exhausted_message)
          log('debug', 'бюджет: облачный L3 пропущен (cascade выключен)')
          return attachInjection(decision)
        }
        recordEconomy(tailStore, {
          layer: 'L3',
          cloud_calls: l3Cloud ? 1 : 0,
          cloud_tokens_in: l3Cloud ? economyTokensIn : 0,
          cost_usd: l3Cloud ? costOf(economyTokensIn, 0) : 0,
        })
      }

      // L1 промах: если включён диспетчер, пробуем роли; иначе ход идёт на L3
      // (обычный AgentLoop). Отмена не должна уходить в L3.
      if (result.block === null && dispatcher?.enabled === true) {
        let dispatched
        try {
          dispatched = await dispatcher.dispatch({ task: message, signal: payload?.signal })
        } catch (error) {
          if (payload?.signal?.aborted || error?.name === 'AbortError') return decision
          log('warn', `dispatcher пропущен: ${error instanceof Error ? error.message : String(error)}`)
          return decision
        }
        if (payload?.signal?.aborted) return decision
        recordDispatch(workspace, dispatched)
        if (dispatched?.fallback === false && typeof dispatched.answer === 'string' && dispatched.answer.trim() !== '') {
          try {
            reporterFor(workspace)?.record({ layer: 'L2', reason: 'dispatcher', text: dispatched.answer })
          } catch {
            // метрика не должна ломать ход
          }
          return {
            ...decision,
            messages: [...decision.messages, createPluginMessage(dispatched.answer, `${PLUGIN_NAME}-dispatcher`)],
          }
        }
        log('debug', `dispatcher fallback: ${dispatched?.reason ?? 'нет ответа'}`)
        return decision
      }
      return attachInjection(decision)
    } catch (error) {
      log('warn', `инъекция памяти пропущена: ${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
  }

  try {
    ctx.on(PRE_STEP_EVENT, handler, { prepend: true })
  } catch (error) {
    log('warn', `хук инъекции не зарегистрирован: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }

  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => close)
    } catch {
      // Контекст без fiber-эффектов (моки в тестах) — закрытие не обязательно.
    }
  }

  log('debug', 'хук инъекции памяти зарегистрирован (agent/pre-step)')
  return { handler, close }
}

/**
 * Сообщение с блоком памяти — та же форма, что у `createUserMessage` из
 * `@deepseek-ai/dsh-llm` (role user, plugin-source, snapshot-секции), но без
 * импорта пакета, чтобы плагин оставался без зависимостей.
 *
 * @param {string} text — блок памяти.
 * @param {string} [plugin] — имя плагина.
 * @returns {Readonly<{ id: string, role: 'user', content: ReadonlyArray<{ type: 'text', text: string }>, source: Readonly<object> }>} сообщение.
 */
export function createPluginMessage(text, plugin = PLUGIN_NAME) {
  const sections = Object.freeze([Object.freeze({ name: plugin, text })])
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    // Формат сессии v4 запрещает `source.kind: 'plugin'`: нужен
    // производитель-владелец вида `plugin:<имя>` без поля `plugin`.
    source: Object.freeze({ kind: `plugin:${plugin}`, form: 'snapshot', sections }),
  })
}

/**
 * Текстовое содержимое сообщения (склейка text-блоков).
 *
 * @param {unknown} message — сообщение с `content`.
 * @returns {string} текст.
 */
export function messageText(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/**
 * Пользовательские (не plugin/tool) сообщения из списка.
 *
 * @param {unknown} messages — сообщения шага.
 * @returns {Array<object>} только human/user-сообщения.
 */
function humanMessages(messages) {
  if (!Array.isArray(messages)) return []
  return messages.filter((message) => message?.role === 'user' && message?.source?.kind === 'user')
}

/**
 * Последнее пользовательское сообщение в логе сессии.
 *
 * @param {object | undefined} agent — агент хода.
 * @returns {string} текст или пустая строка.
 */
export function lastUserMessageFromSession(agent) {
  const events = agent?.session?.events
  if (!Array.isArray(events)) return ''
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'user/message') continue
    if (event.data?.source?.kind !== 'user') continue
    return messageText(event.data)
  }
  return ''
}
