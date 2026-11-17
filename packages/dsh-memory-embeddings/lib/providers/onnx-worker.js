/**
 * Worker-процесс локальной ONNX-модели (задача 037).
 *
 * Host никогда не импортирует @xenova/transformers/onnxruntime/sharp: только
 * этот worker, запущенный с явным DSH_MEMORY_ONNX_HOME. На пути хода модель не
 * скачивается: worker загружает только уже скачанный кэш/локальный артефакт и
 * сообщает host'у ошибку при отсутствии. Скачивание — CLI/doctor (вне хода).
 *
 * @module dsh-memory-embeddings/providers/onnx-worker
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parentPort, workerData } from 'node:worker_threads'

import { isModelCached } from './local-onnx.js'

let extractorPromise = null

/** Найти корень установленного @xenova/transformers в явном home. */
function resolveRuntime() {
  const home = workerData.home
  const candidates = [
    join(home, 'node_modules', '@xenova', 'transformers'),
    join(home, '@xenova', 'transformers'),
    home,
  ]
  for (const candidate of candidates) {
    const packageFile = join(candidate, 'package.json')
    if (!existsSync(packageFile)) continue
    try {
      const pkg = JSON.parse(readFileSync(packageFile, 'utf8'))
      if (pkg?.name !== '@xenova/transformers') continue
      const entry = pkg.exports?.['.']?.import ?? pkg.module ?? pkg.main ?? 'lib/index.js'
      return { packageFile, entry: join(candidate, entry) }
    } catch {
      // битый package.json — пробуем следующий кандидат
    }
  }
  throw new Error(`@xenova/transformers не найден в DSH_MEMORY_ONNX_HOME=${home}`)
}

/** Проверить локальную модель без загрузки (preflight в дочернем процессе). */
function preflight() {
  if (workerData.modelPath !== '') {
    if (!existsSync(workerData.modelPath)) throw new Error(`локальная модель не найдена: ${workerData.modelPath}`)
    resolveRuntime()
    return { ok: true, cached: true, runtime: 'explicit' }
  }
  if (!isModelCached(workerData.cacheDir, workerData.model)) {
    throw new Error(`модель ${workerData.model} не найдена в ${workerData.cacheDir}; скачайте её через doctor/CLI (на пути хода загрузка запрещена)`)
  }
  resolveRuntime()
  return { ok: true, cached: true, runtime: 'cache' }
}

/** Загрузить pipeline (только локальный кэш/артефакт, без egress). */
async function getExtractor() {
  if (extractorPromise !== null) return extractorPromise
  extractorPromise = (async () => {
    preflight()
    const runtime = resolveRuntime()
    const module = await import(pathToFileURL(runtime.entry).href)
    const pipeline = module.pipeline ?? module.default?.pipeline
    if (typeof pipeline !== 'function') throw new Error('@xenova/transformers не экспортирует pipeline')
    if (module.env !== undefined) {
      module.env.cacheDir = workerData.cacheDir
      module.env.allowRemoteModels = false
      module.env.allowLocalModels = true
    }
    const source = workerData.modelPath === '' ? workerData.model : workerData.modelPath
    return pipeline('feature-extraction', source, {
      progress_callback: (event) => {
        parentPort.postMessage({ type: 'progress', event })
      },
    })
  })()
  return extractorPromise
}

parentPort.on('message', async (message) => {
  if (message?.type === 'preflight') {
    try {
      parentPort.postMessage({ type: 'preflight', id: message.id, ok: true, result: preflight() })
    } catch (error) {
      parentPort.postMessage({ type: 'preflight', id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (message?.type !== 'embed') return
  try {
    const extractor = await getExtractor()
    const output = await extractor(message.texts, { pooling: 'mean', normalize: true })
    const data = output?.data ?? output
    if (!Array.isArray(data) && !(data instanceof Float32Array)) throw new Error('локальная модель вернула неожиданный формат')
    const values = Array.from(data)
    const size = Math.max(1, Math.floor(values.length / message.texts.length))
    const vectors = message.texts.map((_, index) => Float32Array.from(values.slice(index * size, (index + 1) * size)))
    parentPort.postMessage({ type: 'embed', id: message.id, ok: true, vectors, dim: vectors[0]?.length ?? 0 })
  } catch (error) {
    parentPort.postMessage({ type: 'embed', id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) })
  }
})
