#!/usr/bin/env node
/**
 * `dsh-memory-embeddings doctor` — диагностика опционального пакета без
 * создания провайдера и без сетевых вызовов: печатает, включён ли канал, какой
 * провайдер выбран, есть ли ключ в env (только имя/наличие), и предупреждение
 * об отправке текста провайдеру. Команда `doctor` основного пакета — отдельная
 * задача; этот бинарь даёт проверяемую точку уже сейчас.
 *
 * @module dsh-memory-embeddings/bin/doctor
 */

import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { resolveConfig } from '../lib/config.js'
import { doctorReport } from '../lib/doctor.js'
import { downloadOnnxModel } from '../lib/providers/local-onnx.js'

/**
 * Выполнить команду.
 *
 * @param {string[]} argv — аргументы после имени команды.
 * @param {Record<string, string | undefined>} env — окружение.
 * @param {{ store?: object | null }} [options] — хранилище для числа векторов.
 * @returns {{ code: number, lines: string[] }} код и строки.
 */
export function doctorCommand(argv = [], env = process.env, { store = null, openStore = null } = {}) {
  let config = env.DSH_MEMORY_EMBEDDINGS_CONFIG ?? ''
  let db = ''
  let namespace = ''
  const lines = []
  let openedStore = false
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--config') config = argv[++index] ?? ''
    else if (argument.startsWith('--config=')) config = argument.slice('--config='.length)
    else if (argument === '--db') db = argv[++index] ?? ''
    else if (argument.startsWith('--db=')) db = argument.slice('--db='.length)
    else if (argument === '--namespace') namespace = argv[++index] ?? ''
    else if (argument.startsWith('--namespace=')) namespace = argument.slice('--namespace='.length)
    else if (argument === '--help' || argument === '-h') {
      return { code: 0, lines: ['dsh-memory-embeddings doctor [--config <файл.json>] [--db <каталог> --namespace <имя>]'] }
    } else {
      return { code: 2, lines: [`dsh-memory-embeddings: неизвестный аргумент "${argument}"`] }
    }
  }
  if (db !== '' && store === null) {
    if (typeof openStore !== 'function') {
      return { code: 1, lines: ['dsh-memory-embeddings: для --db нужен @vkozachek/dsh-memory/store (openStore)'] }
    }
    try {
      store = openStore({ dbPath: db, namespace: namespace === '' ? 'doctor' : namespace })
      openedStore = true
    } catch (error) {
      return { code: 1, lines: [`dsh-memory-embeddings: store не открыт: ${error instanceof Error ? error.message : String(error)}`] }
    }
  }

  let raw = {}
  if (config !== '') {
    try {
      raw = JSON.parse(readFileSync(config, 'utf8'))
    } catch (error) {
      return { code: 1, lines: [`dsh-memory-embeddings: конфиг не прочитан: ${config} (${error instanceof Error ? error.message : String(error)})`] }
    }
  }
  const { config: resolved, warnings } = resolveConfig(raw)
  lines.push(...warnings)
  const enabled = resolved.enabled
  const provider = enabled && resolved.provider !== '' && resolved.model !== ''
    ? {
      kind: resolved.provider,
      model: resolved.model,
      ...(resolved.provider === 'local-onnx'
        ? { cacheDir: resolved.cache_dir, model_path: resolved.model_path, dim: 384 }
        : {}),
    }
    : null
  try {
    for (const line of doctorReport(resolved, { provider, store, env })) {
      lines.push(`${line.level === 'warn' ? 'ВНИМАНИЕ: ' : ''}${line.message}`)
    }
  } finally {
    if (openedStore) {
      try { store.close() } catch { /* закрытие не должно ломать вывод */ }
    }
  }
  if (enabled && resolved.api_key_env !== '' && resolved.provider !== 'local' && resolved.provider !== 'local-onnx') {
    lines.push(env[resolved.api_key_env] ? `ключ найден в env ${resolved.api_key_env} (значение не показывается)` : `ключа нет в env ${resolved.api_key_env} — канал не включится, FTS5`)
  }
  return { code: 0, lines }
}

/**
 * Скачать веса ONNX в cache_dir (CLI/doctor, не на пути хода).
 *
 * @param {string[]} argv — аргументы после --download.
 * @param {Record<string, string | undefined>} env — окружение.
 * @returns {Promise<{ code: number, lines: string[] }>} код и строки.
 */
export async function downloadCommand(argv = [], env = process.env) {
  let config = env.DSH_MEMORY_EMBEDDINGS_CONFIG ?? ''
  let cache = ''
  let home = env.DSH_MEMORY_ONNX_HOME ?? ''
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--download') continue
    if (argument === '--config') config = argv[++index] ?? ''
    else if (argument.startsWith('--config=')) config = argument.slice('--config='.length)
    else if (argument === '--cache') cache = argv[++index] ?? ''
    else if (argument.startsWith('--cache=')) cache = argument.slice('--cache='.length)
    else if (argument === '--onnx-home') home = argv[++index] ?? ''
    else if (argument.startsWith('--onnx-home=')) home = argument.slice('--onnx-home='.length)
    else if (argument === '--help' || argument === '-h') {
      return { code: 0, lines: ['dsh-memory-embeddings doctor --download [--config <файл.json>] [--onnx-home <каталог>] [--cache <каталог>]'] }
    } else return { code: 2, lines: [`dsh-memory-embeddings: неизвестный аргумент "${argument}"`] }
  }
  let raw = {}
  if (config !== '') {
    try { raw = JSON.parse(readFileSync(config, 'utf8')) } catch (error) {
      return { code: 1, lines: [`dsh-memory-embeddings: конфиг не прочитан: ${config} (${error instanceof Error ? error.message : String(error)})`] }
    }
  }
  const { config: resolved } = resolveConfig(raw)
  if (home.trim() === '') return { code: 1, lines: ['dsh-memory-embeddings: для --download нужен DSH_MEMORY_ONNX_HOME (вне app.asar/плагина)'] }
  try {
    const result = await downloadOnnxModel({
      home,
      cacheDir: cache.trim() === '' ? resolved.cache_dir : cache,
      model: resolved.model,
      env,
      log: (level, message) => { if (level === 'info') console.log(message) },
    })
    return { code: 0, lines: [`модель ${resolved.model} скачана в ${result.cacheDir}`] }
  } catch (error) {
    return { code: 1, lines: [`скачивание не выполнено: ${error instanceof Error ? error.message : String(error)}`] }
  }
}

function invokedAsBin() {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (invokedAsBin()) {
  if (process.argv.includes('--download')) {
    const { code, lines } = await downloadCommand(process.argv.slice(2), process.env)
    console.log(lines.join('\n'))
    process.exit(code)
  }
  let openStore = null
  try {
    const module = await import('@vkozachek/dsh-memory/store')
    openStore = module.openStore
  } catch {
    openStore = null
  }
  const { code, lines } = doctorCommand(process.argv.slice(2), process.env, { openStore })
  console.log(lines.join('\n'))
  process.exit(code)
}
