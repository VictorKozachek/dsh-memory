/**
 * Дочерний процесс локальной ONNX-модели (задача 037).
 *
 * Host не импортирует @xenova/transformers/onnxruntime/sharp: только этот
 * отдельный процесс, запущенный с явным DSH_MEMORY_ONNX_HOME. На пути хода
 * модель не скачивается: загружается только уже скачанный кэш/локальный
 * артефакт; отсутствие — ошибка/fallback FTS5. Native crash/segfault дочернего
 * процесса не задевает host.
 *
 * @module dsh-memory-embeddings/providers/onnx-worker
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { isModelCached } from './local-onnx.js'

const home = process.env.DSH_MEMORY_ONNX_HOME ?? ''
const cacheDir = process.env.DSH_MEMORY_ONNX_CACHE ?? ''
const model = process.env.DSH_MEMORY_ONNX_MODEL ?? ''
const modelPath = process.env.DSH_MEMORY_ONNX_MODEL_PATH ?? ''
const allowDownload = process.env.DSH_MEMORY_ONNX_DOWNLOAD === '1'
let extractorPromise = null

/** Найти корень установленного @xenova/transformers в явном home. */
function resolveRuntime() {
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
  if (modelPath !== '') {
    if (!existsSync(modelPath)) throw new Error(`локальная модель не найдена: ${modelPath}`)
    resolveRuntime()
    return { ok: true, cached: true, runtime: 'explicit' }
  }
  if (!isModelCached(cacheDir, model) && !allowDownload) {
    throw new Error(`модель ${model} не найдена в ${cacheDir}; скачайте её через doctor/CLI (на пути хода загрузка запрещена)`)
  }
  resolveRuntime()
  return { ok: true, cached: isModelCached(cacheDir, model), runtime: 'cache' }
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
      module.env.cacheDir = cacheDir
      module.env.allowRemoteModels = allowDownload === true
      module.env.allowLocalModels = true
    }
    return pipeline('feature-extraction', modelPath === '' ? model : modelPath, {
      progress_callback: (event) => process.send?.({ type: 'progress', event }),
    })
  })()
  return extractorPromise
}

process.on('message', async (message) => {
  if (message?.type === 'download') {
    try {
      await getExtractor()
      process.send?.({ type: 'download', id: message.id, ok: true })
    } catch (error) {
      process.send?.({ type: 'download', id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (message?.type === 'preflight') {
    try {
      process.send?.({ type: 'preflight', id: message.id, ok: true, result: preflight() })
    } catch (error) {
      process.send?.({ type: 'preflight', id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) })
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
    process.send?.({ type: 'embed', id: message.id, ok: true, vectors: vectors.map((vector) => Array.from(vector)), dim: vectors[0]?.length ?? 0 })
  } catch (error) {
    process.send?.({ type: 'embed', id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) })
  }
})
