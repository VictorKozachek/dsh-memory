/**
 * Тесты worker-изоляции ONNX (задача 037): host не импортирует натив, модель
 * считается в worker из явного DSH_MEMORY_ONNX_HOME, preflight/ошибки/timeout,
 * запрет скачивания на пути хода.
 *
 * Запуск: `npm test` (это `node --test`).
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openStore } from '../lib/store.js'
import test from 'node:test'

import {
  buildOnnxWorkerEnv,
  checkLocalOnnxAvailability,
  createLocalOnnxProvider,
  downloadOnnxModel,
  isModelCached,
  validateOnnxHome,
} from '../packages/dsh-memory-embeddings/lib/providers/local-onnx.js'

const MODEL = 'Xenova/test-e5'

/** Временный каталог. */
function tempDir(t, prefix = 'dsh-memory-onnx-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Создать fake home с @xenova/transformers (без нативных библиотек). */
function makeHome(t, { fail = false, hang = false, crash = false } = {}) {
  const home = tempDir(t)
  const packageDir = join(home, 'node_modules', '@xenova', 'transformers')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
    name: '@xenova/transformers',
    version: '2.17.0',
    type: 'module',
    module: 'index.js',
  }))
  writeFileSync(join(packageDir, 'index.js'), `
    export const env = {};
    export async function pipeline() {
      ${fail ? "throw new Error('broken model file');" : ''}
      ${hang ? "await new Promise(() => {});" : ''}
      ${crash ? "process.exit(7);" : ''}
      return async (texts) => ({
        data: Float32Array.from(texts.flatMap((text) => String(text).includes('кот') ? [1, 0] : [0, 1])),
      });
    }
  `)
  return home
}

/** Положить модель в кэш. */
function makeCache(t, home) {
  const cacheDir = join(home, 'cache')
  mkdirSync(join(cacheDir, 'Xenova', 'test-e5'), { recursive: true })
  writeFileSync(join(cacheDir, 'Xenova', 'test-e5', 'model.onnx'), 'weights')
  return cacheDir
}

test('host не импортирует натив: embed считается в worker с явным home', async (t) => {
  const home = makeHome(t)
  const cacheDir = makeCache(t, home)
  const provider = createLocalOnnxProvider({ model: MODEL, home, cache_dir: cacheDir, allow_download: false, dim: 2 })
  t.after(() => provider.close())
  assert.equal(provider.home, home)
  assert.equal(isModelCached(cacheDir, MODEL), true)
  const result = await provider.embed(['кот', 'пёс'])
  assert.equal(result.vectors.length, 2)
  assert.equal(result.dim, 2)
  const shared = process.report?.getReport?.()?.sharedObjects ?? []
  assert.ok(!shared.some((file) => /onnxruntime|libvips|sharp/iu.test(file)), `натив в host: ${shared.join(', ')}`)
})

/** Fake-home, чей pipeline сообщает полученное окружение в тексте ошибки. */
function makeEnvProbeHome(t) {
  const home = tempDir(t)
  const packageDir = join(home, 'node_modules', '@xenova', 'transformers')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
    name: '@xenova/transformers',
    version: '2.17.0',
    type: 'module',
    module: 'index.js',
  }))
  writeFileSync(join(packageDir, 'index.js'), `
    export const env = {};
    export async function pipeline() {
      throw new Error('ENV:' + process.env.ELECTRON_RUN_AS_NODE + '|' + process.env.DSH_MEMORY_ONNX_DOWNLOAD + '|' + process.env.DSH_MEMORY_ONNX_MODEL);
    }
  `)
  return home
}

test('092: buildOnnxWorkerEnv — принудительный ELECTRON_RUN_AS_NODE=1 (worker и download)', () => {
  const worker = buildOnnxWorkerEnv({
    env: { ELECTRON_RUN_AS_NODE: '0', PATH: '/bin', DSH_MEMORY_ONNX_DOWNLOAD: '1' },
    home: '/h',
    cacheDir: '/c',
    model: 'm',
    modelPath: '/p/model.onnx',
  })
  assert.equal(worker.ELECTRON_RUN_AS_NODE, '1', 'хост-окружение не должно включать запуск GUI-приложения')
  assert.equal(worker.PATH, '/bin')
  assert.equal(worker.DSH_MEMORY_ONNX_HOME, '/h')
  assert.equal(worker.DSH_MEMORY_ONNX_CACHE, '/c')
  assert.equal(worker.DSH_MEMORY_ONNX_MODEL, 'm')
  assert.equal(worker.DSH_MEMORY_ONNX_MODEL_PATH, '/p/model.onnx')
  assert.equal(worker.DSH_MEMORY_ONNX_DOWNLOAD, '0', 'turn-воркер никогда не скачивает')
  const download = buildOnnxWorkerEnv({ env: {}, home: '/h', cacheDir: '/c', model: 'm', download: true })
  assert.equal(download.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(download.DSH_MEMORY_ONNX_DOWNLOAD, '1')
  assert.equal(download.DSH_MEMORY_ONNX_MODEL_PATH, '')
})

test('092: fork worker получает ELECTRON_RUN_AS_NODE=1 (env хоста = 0 не проходит)', async (t) => {
  const home = makeEnvProbeHome(t)
  const cacheDir = makeCache(t, home)
  const provider = createLocalOnnxProvider({
    model: MODEL,
    home,
    cache_dir: cacheDir,
    timeoutMs: 2_000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '0' },
  })
  t.after(() => provider.close())
  await assert.rejects(() => provider.embed(['кот']), /ENV:1\|0\|Xenova\/test-e5/u)
})

test('092: fork download тоже получает ELECTRON_RUN_AS_NODE=1 и DOWNLOAD=1', async (t) => {
  const home = makeEnvProbeHome(t)
  const cacheDir = tempDir(t)
  await assert.rejects(
    () => downloadOnnxModel({ home, cacheDir, model: MODEL, env: {}, timeoutMs: 5_000 }),
    /ENV:1\|1\|Xenova\/test-e5/u,
  )
})

test('preflight в worker: нет кэша/рантайма — ошибка, без скачивания', async (t) => {
  const home = makeHome(t)
  const emptyCache = tempDir(t)
  const provider = createLocalOnnxProvider({ model: MODEL, home, cache_dir: emptyCache, allow_download: true })
  t.after(() => provider.close())
  await assert.rejects(() => provider.preflight(), /не найдена.*скач|doctor\/CLI/u)
  await assert.rejects(() => provider.embed(['кот']), /не найдена.*скач|doctor\/CLI/u)

  const noHome = createLocalOnnxProvider({ model: MODEL, cache_dir: emptyCache })
  t.after(() => noHome.close())
  await assert.rejects(() => noHome.preflight(), /DSH_MEMORY_ONNX_HOME/u)

  assert.throws(() => validateOnnxHome('/Applications/Test.app/Contents/Resources/app.asar/onnx'), /app\.asar/u)
  assert.throws(() => validateOnnxHome(join(process.cwd(), 'packages/dsh-memory-embeddings')), /внутри плагина/u)
  for (const home of [process.cwd(), join(process.cwd(), 'runtime'), join(process.cwd(), 'node_modules')]) {
    assert.throws(() => validateOnnxHome(home), /основного плагина/u)
  }
})

test('явный home без @xenova и без модели — понятная ошибка/fallback', async (t) => {
  const home = tempDir(t)
  const cacheDir = tempDir(t)
  const availability = checkLocalOnnxAvailability({ home, model: MODEL, cache_dir: cacheDir })
  assert.equal(availability.ok, false)
  assert.match(availability.reason, /@xenova\/transformers не найден/u)

  const { createProvider } = await import('../packages/dsh-memory-embeddings/lib/index.js')
  const { resolveConfig } = await import('../packages/dsh-memory-embeddings/lib/config.js')
  const config = resolveConfig({ enabled: true, provider: 'local-onnx', model: MODEL, cache_dir: cacheDir }).config
  assert.throws(() => createProvider(config, { env: { DSH_MEMORY_ONNX_HOME: home } }), /local-onnx недоступен/u)
})

test('ошибка/таймаут worker не роняет host', async (t) => {
  const brokenHome = makeHome(t, { fail: true })
  const brokenCache = makeCache(t, brokenHome)
  const broken = createLocalOnnxProvider({ model: MODEL, home: brokenHome, cache_dir: brokenCache })
  t.after(() => broken.close())
  await assert.rejects(() => broken.embed(['кот']), /broken model file/u)

  const hangHome = makeHome(t, { hang: true })
  const hangCache = makeCache(t, hangHome)
  const slow = createLocalOnnxProvider({ model: MODEL, home: hangHome, cache_dir: hangCache, timeoutMs: 50 })
  t.after(() => slow.close())
  await assert.rejects(() => slow.embed(['кот']), /ONNX worker не ответил/u)
})

test('native/child crash не роняет host: ошибка и fallback', async (t) => {
  const home = makeHome(t, { crash: true })
  const cacheDir = makeCache(t, home)
  const provider = createLocalOnnxProvider({ model: MODEL, home, cache_dir: cacheDir, timeoutMs: 500 })
  t.after(() => provider.close())
  await assert.rejects(() => provider.embed(['кот']), /завершился|ONNX worker|worker/iu)
  // Host-процесс жив, следующий вызов снова поднимает child и снова получает ошибку.
  await assert.rejects(() => provider.embed(['кот']), /завершился|ONNX worker|worker/iu)
})

test('createProvider с home/cache не импортирует натив и готов к worker', async (t) => {
  const home = makeHome(t)
  const cacheDir = makeCache(t, home)
  const { createProvider } = await import('../packages/dsh-memory-embeddings/lib/index.js')
  const { resolveConfig } = await import('../packages/dsh-memory-embeddings/lib/config.js')
  const config = resolveConfig({ enabled: true, provider: 'local-onnx', model: MODEL, cache_dir: cacheDir }).config
  const provider = createProvider(config, { env: { DSH_MEMORY_ONNX_HOME: home } })
  assert.equal(provider.kind, 'local-onnx')
  assert.equal(typeof provider.embed, 'function')
})

test('apply без DSH_MEMORY_ONNX_HOME: warn и FTS5', async (t) => {
  const { apply } = await import('../packages/dsh-memory-embeddings/lib/index.js')
  const cacheDir = tempDir(t)
  const channels = []
  const logs = []
  const ctx = {
    memory: { registerSearchChannel: (channel) => { channels.push(channel); return () => {} } },
    logger: { debug: (line) => logs.push(line), info: (line) => logs.push(line), warn: (line) => logs.push(line) },
  }
  apply(ctx, { enabled: true, provider: 'local-onnx', model: MODEL, cache_dir: cacheDir })
  assert.equal(channels.length, 0)
  assert.ok(logs.some((line) => line.includes('DSH_MEMORY_ONNX_HOME') || line.includes('local-onnx недоступен')), logs.join('\n'))
})

test('apply + search: host не грузит натив, worker считает векторы', async (t) => {
  const home = makeHome(t)
  const cacheDir = makeCache(t, home)
  const dir = tempDir(t)
  const store = openStore({ dbPath: dir, namespace: 'demo' })
  t.after(() => store.close())
  store.insertEntry({ kind: 'fact', title: 'Кот', text: 'кот сидит на окне', status: 'verified', confidence: 1 })
  const channels = []
  const logs = []
  const effects = []
  const ctx = {
    memory: { storeFor: () => store, registerSearchChannel: (channel) => { channels.push(channel); return () => {} } },
    effect: (callback) => { effects.push(callback); return () => {} },
    logger: { debug: (line) => logs.push(line), info: (line) => logs.push(line), warn: (line) => logs.push(line) },
  }
  const previous = process.env.DSH_MEMORY_ONNX_HOME
  process.env.DSH_MEMORY_ONNX_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_MEMORY_ONNX_HOME
    else process.env.DSH_MEMORY_ONNX_HOME = previous
  })
  const { apply } = await import('../packages/dsh-memory-embeddings/lib/index.js')
  const { searchMemoryAsync } = await import('../lib/search.js')
  apply(ctx, { enabled: true, provider: 'local-onnx', model: MODEL, cache_dir: cacheDir })
  assert.equal(channels.length, 1)
  const results = await searchMemoryAsync(store, { query: 'кот' }, { channels })
  assert.ok(results.some((row) => row.title === 'Кот'))
  const shared = process.report?.getReport?.()?.sharedObjects ?? []
  assert.ok(!shared.some((file) => /onnxruntime|libvips|sharp/iu.test(file)), `натив в host: ${shared.join(', ')}`)
  // Lifecycle: cleanup эффекта плагина закрывает дочерний процесс, а не только
  // снимает канал с регистрации.
  let closed = false
  const originalClose = channels[0].close
  channels[0].close = () => { closed = true; originalClose?.() }
  for (const effect of effects) {
    const dispose = effect()
    if (typeof dispose === 'function') dispose()
  }
  assert.equal(closed, true, 'apply cleanup должен вызвать channel.close/provider.close')
})

test('doctor --download: скачивание в дочернем процессе; NO_NETWORK запрещает', async (t) => {
  const home = makeHome(t)
  const cacheDir = tempDir(t)
  const { downloadCommand } = await import('../packages/dsh-memory-embeddings/bin/doctor.js')
  const result = await downloadCommand(['--download', '--onnx-home', home, '--cache', cacheDir], {})
  assert.equal(result.code, 0, result.lines.join('\n'))
  assert.match(result.lines.join('\n'), /скачана/u)

  const blocked = await downloadCommand(['--download', '--onnx-home', home, '--cache', cacheDir], { DSH_MEMORY_NO_NETWORK: '1' })
  assert.equal(blocked.code, 1)
  assert.match(blocked.lines.join('\n'), /NO_NETWORK/u)
})


test('downloadOnnxModel раскрывает ~ в cache_dir', async (t) => {
  const home = makeHome(t)
  const result = await downloadOnnxModel({ home, cacheDir: '~/dsh-memory-test-models', env: {} })
  assert.equal(result.ok, true)
  assert.equal(result.cacheDir, resolve(homedir(), 'dsh-memory-test-models'))
})

test('DSH_MEMORY_ONNX_DOWNLOAD=1 в env не включает download на пути хода', async (t) => {
  const home = makeHome(t)
  const emptyCache = tempDir(t)
  const provider = createLocalOnnxProvider({
    model: MODEL,
    home,
    cache_dir: emptyCache,
    env: { DSH_MEMORY_ONNX_DOWNLOAD: '1' },
  })
  t.after(() => provider.close())
  await assert.rejects(() => provider.embed(['кот']), /не найдена.*doctor\/CLI/u)
})


test('установленный bin dsh-memory-embeddings: --help и --download работают', async (t) => {
  const home = makeHome(t)
  const cacheDir = tempDir(t)
  const binDir = tempDir(t)
  const bin = join(binDir, 'dsh-memory-embeddings')
  symlinkSync(join(process.cwd(), 'packages/dsh-memory-embeddings/bin/doctor.js'), bin)
  const help = execFileSync(bin, ['--help'], { encoding: 'utf8' })
  assert.match(help, /--config/u)
  const output = execFileSync(bin, ['--download', '--onnx-home', home, '--cache', cacheDir], { encoding: 'utf8' })
  assert.match(output, /скачана/u)
})
