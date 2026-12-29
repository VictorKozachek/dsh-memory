/**
 * Локальная ONNX-модель (задачи 016/032/037).
 *
 * Host **не импортирует** @xenova/transformers, onnxruntime и sharp: модель
 * считает отдельный дочерний процесс (см. `onnx-worker.js`), общение — через IPC-сообщения.
 * Рантайм берётся только из явного `DSH_MEMORY_ONNX_HOME` (путь внутри
 * app.asar/плагина отвергается); веса на пути хода не скачиваются — только
 * уже имеющийся кэш/локальный артефакт, иначе fallback FTS5. Скачивание —
 * CLI/doctor (вне хода).
 *
 * @module dsh-memory-embeddings/providers/local-onnx
 */

import { fork } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'


import { networkAllowed } from '../network.js'

/** Дефолтная модель (spec 004). */
export const DEFAULT_ONNX_MODEL = 'Xenova/multilingual-e5-small'

/** Дефолтный каталог кэша модели. */
export const DEFAULT_CACHE_DIR = '~/.dsh/memory/models'

/** Корень плагина: путь рантайма внутри него запрещён. */
const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
/** Корни основного пакета/репозитория, куда home указывать нельзя. */
const MAIN_ROOTS = [
  resolve(PLUGIN_ROOT, '..', '..'),
  resolve(PLUGIN_ROOT, '..', 'dsh-memory'),
]

/**
 * Проверить явный путь рантайма.
 *
 * @param {string} home — DSH_MEMORY_ONNX_HOME.
 * @returns {string} абсолютный путь.
 */
export function validateOnnxHome(home) {
  if (typeof home !== 'string' || home.trim() === '') {
    throw new Error('dsh-memory-embeddings: DSH_MEMORY_ONNX_HOME не задан — ONNX-рантайм не подключён, остаётся FTS5')
  }
  const resolved = resolve(expandHome(home.trim()))
  if (resolved.includes(`${join('', 'app.asar')}`) || /\.asar(?:\/|$)/u.test(resolved)) {
    throw new Error('dsh-memory-embeddings: DSH_MEMORY_ONNX_HOME не может быть внутри app.asar')
  }
  const inside = (root) => resolved === root || resolved.startsWith(`${root}${process.platform === 'win32' ? '\\' : '/'}`)
  if (inside(PLUGIN_ROOT)) {
    throw new Error('dsh-memory-embeddings: DSH_MEMORY_ONNX_HOME не может быть внутри плагина embeddings')
  }
  for (const root of MAIN_ROOTS) {
    if (inside(root)) throw new Error('dsh-memory-embeddings: DSH_MEMORY_ONNX_HOME не может быть внутри основного плагина dsh-memory')
  }
  return resolved
}

/**
 * Окружение дочернего ONNX-процесса (worker и download).
 *
 * Почему это критично (P0 092): в Electron-хосте `process.execPath` — это
 * бинарник приложения DeepSeek Harness. `child_process.fork` без
 * `ELECTRON_RUN_AS_NODE=1` запускает его как **второе приложение/второй DSH**,
 * а не как Node-воркер: тогда onnxruntime/sharp грузятся в процессе
 * «DeepSeek Harness», и падение (CPUAlloc/BFCArena/SIGTRAP) выглядит как
 * падение приложения. Явный `ELECTRON_RUN_AS_NODE=1` гарантирует, что
 * дочерний процесс — headless Node-воркер, даже если окружение хоста его не
 * выставляет (переменная хоста `0` переопределяется).
 *
 * @param {{ env?: Record<string, string | undefined>, home: string, cacheDir: string, model: string, modelPath?: string, download?: boolean }} options — параметры.
 * @returns {Record<string, string | undefined>} окружение для fork.
 */
export function buildOnnxWorkerEnv({ env = process.env, home, cacheDir, model, modelPath = '', download = false } = {}) {
  return {
    ...env,
    // Всегда 1 (после ...env): это Node-воркер, а не запуск GUI-приложения.
    ELECTRON_RUN_AS_NODE: '1',
    DSH_MEMORY_ONNX_HOME: home,
    DSH_MEMORY_ONNX_CACHE: cacheDir,
    DSH_MEMORY_ONNX_MODEL: model,
    DSH_MEMORY_ONNX_MODEL_PATH: modelPath,
    DSH_MEMORY_ONNX_DOWNLOAD: download ? '1' : '0',
  }
}

/**
 * Проверить наличие рантайма/модели без импорта натива.
 *
 * @param {{ home?: string, model?: string, model_path?: string, cache_dir?: string }} options — параметры.
 * @returns {{ ok: boolean, reason: string, home: string, cached: boolean }} статус.
 */
export function checkLocalOnnxAvailability({
  home = '',
  model = DEFAULT_ONNX_MODEL,
  model_path = '',
  cache_dir = DEFAULT_CACHE_DIR,
} = {}) {
  let resolved
  try {
    resolved = validateOnnxHome(home)
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error), home: '', cached: false }
  }
  if (!findRuntimePackage(resolved)) {
    return { ok: false, reason: `@xenova/transformers не найден в ${resolved}`, home: resolved, cached: false }
  }
  const cacheDir = expandHome(cache_dir)
  if (model_path !== '') {
    return existsSync(model_path)
      ? { ok: true, reason: '', home: resolved, cached: true }
      : { ok: false, reason: `локальная модель не найдена: ${model_path}`, home: resolved, cached: false }
  }
  if (!isModelCached(cacheDir, model)) {
    return { ok: false, reason: `модель ${model} не найдена в ${cacheDir}; на пути хода загрузка запрещена (doctor/CLI)`, home: resolved, cached: false }
  }
  return { ok: true, reason: '', home: resolved, cached: true }
}

/**
 * Создать локальный ONNX-провайдер. В production считает worker; fake
 * `embedder`/`transformers` — только для тестов.
 *
 * @param {object} [options] — параметры.
 * @param {string} [options.model] — id модели.
 * @param {string} [options.model_path] — локальный путь.
 * @param {number} [options.dim] — размерность.
 * @param {boolean} [options.allow_download] — оставлено для конфига/CLI (на ходу загрузка запрещена).
 * @param {string} [options.cache_dir] — кэш.
 * @param {string} [options.home] — DSH_MEMORY_ONNX_HOME.
 * @param {Function} [options.embedder] — тестовый embedder.
 * @param {object} [options.transformers] — тестовый модуль.
 * @param {Function} [options.workerFactory] — тестовая фабрика worker.
 * @param {number} [options.timeoutMs] — таймаут сообщения worker.
 * @param {Record<string, string | undefined>} [options.env] — окружение.
 * @param {Function} [options.log] — лог.
 * @returns {object} провайдер.
 */
export function createLocalOnnxProvider({
  model = DEFAULT_ONNX_MODEL,
  model_path = '',
  dim = 384,
  allow_download = false,
  cache_dir = DEFAULT_CACHE_DIR,
  home = process.env.DSH_MEMORY_ONNX_HOME ?? '',
  embedder,
  transformers,
  workerFactory,
  timeoutMs = 30_000,
  env = process.env,
  log = () => {},
} = {}) {
  const cacheDir = expandHome(cache_dir)
  let resolved = embedder
  let client = null
  const source = model_path || model

  async function ensureEmbedder() {
    if (typeof resolved === 'function') return resolved
    if (transformers !== undefined) {
      // Только тестовый путь: host не импортирует натив, модуль передан объектом.
      resolved = await createModuleEmbedder(transformers, {
        model,
        source,
        cacheDir,
        modelPath: model_path,
        allowRemote: allow_download === true && networkAllowed(env) && !isModelCached(cacheDir, model),
        log,
      })
      return resolved
    }
    if (client === null) {
      client = createOnnxWorkerClient({
        home: validateOnnxHome(home),
        cacheDir,
        model,
        modelPath: model_path,
        childFactory: workerFactory,
        timeoutMs,
        env,
        log,
      })
    }
    resolved = (texts) => client.embed(texts)
    return resolved
  }

  return {
    kind: 'local-onnx',
    model,
    dim,
    cacheDir,
    model_path,
    home,
    allow_download,
    async preflight() {
      if (typeof embedder === 'function') return { ok: true, cached: true, runtime: 'embedder' }
      if (transformers !== undefined) return { ok: true, cached: true, runtime: 'test-module' }
      // Preflight выполняется в дочернем процессе; host только проверяет,
      // что explicit home не внутри app.asar/плагина.
      if (client === null) {
        client = createOnnxWorkerClient({
          home: validateOnnxHome(home),
          cacheDir,
          model,
          modelPath: model_path,
          childFactory: workerFactory,
          timeoutMs,
          env,
          log,
        })
      }
      return client.preflight()
    },
    close() {
      client?.close()
      client = null
      resolved = undefined
    },
    async embed(texts) {
      const embed = await ensureEmbedder()
      const vectors = await embed(texts)
      if (!Array.isArray(vectors) || vectors.length !== texts.length) {
        throw new Error('dsh-memory-embeddings: локальная модель вернула неверное число векторов')
      }
      return {
        vectors: vectors.map((vector) => {
          const output = Float32Array.from(vector ?? [])
          if (output.length === 0) throw new Error('dsh-memory-embeddings: локальная модель вернула пустой вектор')
          return output
        }),
        dim: dim || vectors[0]?.length || 0,
      }
    },
  }
}

/**
 * Скачать веса модели в cache_dir — только CLI/doctor, вне пути хода.
 * Работает в дочернем процессе, host натив не импортирует; NO_NETWORK запрещает.
 *
 * @param {{ home: string, cacheDir?: string, model?: string, modelPath?: string, env?: object, timeoutMs?: number, log?: Function }} options — параметры.
 * @returns {Promise<{ ok: true }>} результат.
 */
export function downloadOnnxModel({
  home,
  cacheDir = expandHome(DEFAULT_CACHE_DIR),
  model = DEFAULT_ONNX_MODEL,
  modelPath = '',
  env = process.env,
  timeoutMs = 10 * 60_000,
  log = () => {},
} = {}) {
  const resolvedCacheDir = expandHome(cacheDir)
  return new Promise((resolvePromise, reject) => {
    if (!networkAllowed(env)) {
      reject(new Error('dsh-memory-embeddings: DSH_MEMORY_NO_NETWORK=1 запрещает скачивание модели'))
      return
    }
    let resolved
    try {
      resolved = validateOnnxHome(home)
    } catch (error) {
      reject(error)
      return
    }
    const child = fork(fileURLToPath(new URL('./onnx-worker.js', import.meta.url)), [], {
      execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: buildOnnxWorkerEnv({
        env,
        home: resolved,
        cacheDir: resolvedCacheDir,
        model,
        modelPath,
        download: true,
      }),
    })
    const id = 1
    let timer
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.kill('SIGKILL')
      if (error === null) resolvePromise({ ok: true, cacheDir: resolvedCacheDir })
      else reject(error)
    }
    timer = setTimeout(() => finish(new Error(`скачивание модели не завершилось за ${timeoutMs} мс`)), timeoutMs)
    timer.unref?.()
    child.on('message', (message) => {
      if (message?.type === 'progress') log('info', `скачивание модели: ${Math.round(Number(message.event?.progress) || 0)}%`)
      if (message?.id !== id) return
      if (message.type === 'download') {
        if (message.ok === true) finish(null)
        else finish(new Error(message.error ?? 'скачивание модели не удалось'))
      }
    })
    child.on('error', finish)
    child.on('exit', (code) => {
      if (!settled && code !== 0) finish(new Error(`дочерний процесс скачивания завершился с кодом ${code}`))
    })
    child.send({ type: 'download', id })
  })
}

/** Worker-клиент: host общается сообщениями, натив не импортирует. */
function createOnnxWorkerClient({ home, cacheDir, model, modelPath, childFactory, timeoutMs = 30_000, env = process.env, log = () => {} }) {
  const factory = childFactory ?? ((url) => fork(fileURLToPath(url), [], {
    execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    // Turn-child никогда не получает download-режим, даже если переменная
    // случайно выставлена в окружении пользователя; ELECTRON_RUN_AS_NODE=1
    // не даёт Electron-хосту превратить fork в запуск второго приложения.
    env: buildOnnxWorkerEnv({ env, home, cacheDir, model, modelPath, download: false }),
  }))
  let worker = null
  let sequence = 0

  const ensureWorker = () => {
    if (worker !== null) return worker
    worker = factory(new URL('./onnx-worker.js', import.meta.url))
    worker.on('message', (message) => {
      if (message?.type === 'progress') log('debug', `загрузка модели: ${Math.round(Number(message.event?.progress) || 0)}%`)
    })
    worker.on('error', () => { worker = null })
    worker.on('exit', () => { worker = null })
    return worker
  }

  const request = (message, requestTimeout = timeoutMs) => new Promise((resolvePromise, reject) => {
    const current = ensureWorker()
    const id = ++sequence
    let timer
    const cleanup = () => {
      clearTimeout(timer)
      current.off('message', onMessage)
      current.off('error', onError)
      current.off('exit', onExit)
    }
    const onMessage = (reply) => {
      if (reply?.id !== id) return
      cleanup()
      if (reply.ok === true) resolvePromise(reply)
      else reject(new Error(reply?.error ?? 'ONNX worker error'))
    }
    const onError = (error) => { cleanup(); worker = null; reject(error) }
    const onExit = (code) => { cleanup(); worker = null; reject(new Error(`ONNX worker завершился с кодом ${code}`)) }
    current.on('message', onMessage)
    current.on('error', onError)
    current.on('exit', onExit)
    timer = setTimeout(() => {
      cleanup()
      worker?.kill('SIGKILL')
      worker = null
      reject(new Error(`ONNX worker не ответил за ${requestTimeout} мс`))
    }, requestTimeout)
    timer.unref?.()
    current.send({ ...message, id })
  })

  return {
    close() {
      worker?.kill('SIGKILL')
      worker = null
    },
    async preflight() {
      const reply = await request({ type: 'preflight' })
      return reply.result
    },
    async embed(texts) {
      const reply = await request({ type: 'embed', texts })
      if (!Array.isArray(reply.vectors)) throw new Error('ONNX worker не вернул векторы')
      return reply.vectors
    },
  }
}

/** Тестовый прямой модуль (никогда не используется в production). */
async function createModuleEmbedder(module, { model, source, cacheDir, modelPath, allowRemote, log }) {
  const pipeline = module.pipeline ?? module.default?.pipeline
  if (typeof pipeline !== 'function') throw new Error('@xenova/transformers не экспортирует pipeline')
  if (module.env !== undefined) {
    module.env.cacheDir = cacheDir
    module.env.allowRemoteModels = allowRemote === true
    module.env.allowLocalModels = true
  }
  const extractor = await pipeline('feature-extraction', modelPath || source, {
    progress_callback: (event) => {
      if (event?.status === 'progress') log('debug', `загрузка модели ${model}: ${Math.round(Number(event.progress) || 0)}%`)
    },
  })
  return async (texts) => {
    const output = await extractor(texts, { pooling: 'mean', normalize: true })
    const data = output?.data ?? output
    if (!Array.isArray(data) && !(data instanceof Float32Array)) throw new Error('локальная модель вернула неожиданный формат')
    const values = Array.from(data)
    const size = Math.max(1, Math.floor(values.length / texts.length))
    return texts.map((_, index) => Float32Array.from(values.slice(index * size, (index + 1) * size)))
  }
}

/** Найти package.json @xenova/transformers в home. */
export function findRuntimePackage(home) {
  for (const candidate of [join(home, 'node_modules', '@xenova', 'transformers'), join(home, '@xenova', 'transformers'), home]) {
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
  return null
}

/** Есть ли модель в кэше @xenova (типичные раскладки). */
export function isModelCached(cacheDir, model) {
  if (typeof cacheDir !== 'string' || typeof model !== 'string') return false
  for (const candidate of [join(cacheDir, ...model.split('/')), join(cacheDir, model.replaceAll('/', '--'))]) {
    try {
      if (existsSync(candidate) && (requireDirectoryNonEmpty(candidate))) return true
    } catch {
      // битый кэш — считаем отсутствующим
    }
  }
  return false
}

import { readdirSync } from 'node:fs'
function requireDirectoryNonEmpty(path) {
  return readdirSync(path).length > 0
}

/** Развернуть `~/`. */
function expandHome(path) {
  if (typeof path !== 'string' || path.trim() === '') return resolve(homedir(), '.dsh', 'memory', 'models')
  return resolve(path.trim().replace(/^~(?=$|\/)/u, homedir()))
}
