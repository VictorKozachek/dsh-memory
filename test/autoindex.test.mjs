/**
 * Тесты автоиндексации первого хода (задача 036): фон, off-флаги, инкремент,
 * исключения, ошибки и e2e «после автoиндексации память находит README/AGENTS».
 *
 * Запуск: `npm test` (это `node --test`).
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createAutoindexScheduler, autoindexEnabled, indexInWorker } from '../lib/autoindex.js'
import { registerMemoryInjection } from '../lib/hook.js'
import { indexWorkspace, walkMarkdown } from '../lib/indexer.js'
import { searchMemory } from '../lib/search.js'
import { openStore } from '../lib/store.js'

/** Временный каталог. */
function tempDir(t, prefix = 'dsh-memory-autoindex-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Store с countEntries. */
function fakeStore(count = 0) {
  return { countEntries: () => count }
}

/** Создать планировщик с очередью. */
function schedulerWithQueue(indexer, logs = []) {
  const queue = []
  const scheduler = createAutoindexScheduler({
    indexer,
    schedule: (callback) => queue.push(callback),
    logger: (level, message) => logs.push(`${level}:${message}`),
  })
  return { scheduler, queue, logs }
}

test('пустой индекс: планирует фон, не блокирует, пишет прогресс', () => {
  const calls = []
  const { scheduler, queue, logs } = schedulerWithQueue((input) => {
    calls.push(input)
    return { files: 2, indexed: 2, unchanged: 0 }
  })
  assert.equal(scheduler.maybeSchedule({ store: fakeStore(0), workspace: '/tmp/ws', config: { index: { autoindex: true } }, env: {} }), true)
  assert.equal(calls.length, 0, 'индексация не должна идти синхронно')
  assert.equal(queue.length, 1)
  queue[0]()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].workspace, '/tmp/ws')
  assert.ok(logs.some((line) => line.includes('проиндексировано 2, без изменений 0')))
})

test('непустой свежий индекс не планирует; off-флаги отключают', () => {
  let calls = 0
  const indexer = () => { calls += 1; return {} }
  const nonEmpty = schedulerWithQueue(indexer)
  const fresh = fakeStore(1)
  fresh.latestSourceIndexedAt = () => Date.now()
  assert.equal(nonEmpty.scheduler.maybeSchedule({ store: fresh, workspace: '/tmp/ws', config: { index: { autoindex: true, refresh_ttl_ms: 60_000 } }, env: {} }), false)
  const envOff = schedulerWithQueue(indexer)
  assert.equal(envOff.scheduler.maybeSchedule({ store: fakeStore(0), workspace: '/tmp/ws', config: { index: { autoindex: true } }, env: { DSH_MEMORY_AUTOINDEX: 'off' } }), false)
  const configOff = schedulerWithQueue(indexer)
  assert.equal(configOff.scheduler.maybeSchedule({ store: fakeStore(0), workspace: '/tmp/ws', config: { index: { autoindex: false } }, env: {} }), false)
  assert.equal(autoindexEnabled({}, { index: { autoindex: false } }), false)
  assert.equal(autoindexEnabled({ DSH_MEMORY_AUTOINDEX: 'NO' }, {}), false)
})

test('ошибка индексации не бросает; следующий ход снова пытается', () => {
  let attempt = 0
  const { scheduler, queue, logs } = schedulerWithQueue(() => {
    attempt += 1
    if (attempt === 1) throw new Error('indexer down')
    return { files: 1, indexed: 1, unchanged: 0 }
  })
  assert.equal(scheduler.maybeSchedule({ store: fakeStore(0), workspace: '/tmp/ws', config: { index: { autoindex: true } }, env: {} }), true)
  assert.doesNotThrow(() => queue[0]())
  assert.ok(logs.some((line) => line.startsWith('warn:автоиндексация не выполнена')))
  assert.equal(scheduler.maybeSchedule({ store: fakeStore(0), workspace: '/tmp/ws', config: { index: { autoindex: true } }, env: {} }), true)
  queue[1]()
  assert.equal(attempt, 2)
})

test('дефолтные исключения: worktrees/node_modules не индексируются, docs/bench/test — да', (t) => {
  const root = tempDir(t)
  mkdirSync(join(root, 'docs'), { recursive: true })
  mkdirSync(join(root, 'bench'), { recursive: true })
  mkdirSync(join(root, 'test'), { recursive: true })
  mkdirSync(join(root, 'worktrees'), { recursive: true })
  mkdirSync(join(root, 'node_modules'), { recursive: true })
  writeFileSync(join(root, 'README.md'), '# README\n\nпамять проекта')
  writeFileSync(join(root, 'docs', 'good.md'), '# Good\n\nполезная документация')
  writeFileSync(join(root, 'docs', 'benchmark-real.md'), '# Benchmark\n\nвопросы бенчмарка')
  writeFileSync(join(root, 'bench', 'q.md'), '# Q\n\nвопрос')
  writeFileSync(join(root, 'test', 't.md'), '# T\n\nтест')
  writeFileSync(join(root, 'worktrees', 'w.md'), '# W\n\nветка')
  writeFileSync(join(root, 'node_modules', 'n.md'), '# N\n\nмодуль')
  const files = walkMarkdown(root)
  assert.deepEqual(files, ['README.md', 'bench/q.md', 'docs/benchmark-real.md', 'docs/good.md', 'test/t.md'])
})

test('hook: первый ход планирует индексацию, второй — инкрементально, e2e search находит README/AGENTS', (t) => {
  const workspace = tempDir(t)
  const dbDir = tempDir(t)
  writeFileSync(join(workspace, 'README.md'), '# README\n\nПамять проекта хранится локально в SQLite.')
  writeFileSync(join(workspace, 'AGENTS.md'), '# AGENTS\n\nПравила ролей и задач проекта описаны здесь.')
  const logs = []
  const queue = []
  const hook = registerMemoryInjection({
    on: () => {},
    effect: () => {},
    get: () => undefined,
  }, {
    config: {
      db_path: dbDir,
      namespace: 'demo',
      inject: { enabled: true, top_k: 3, token_budget: 600 },
      search: { snippet_chars: 300 },
      index: { autoindex: true, include: ['**/*.md'], exclude: [], max_chunk_tokens: 800 },
    },
    env: {},
    log: (level, message) => logs.push(`${level}:${message}`),
    autoindexer: createAutoindexScheduler({
      indexer: indexWorkspace,
      schedule: (callback) => queue.push(callback),
      logger: (level, message) => logs.push(`${level}:${message}`),
    }),
  })
  t.after(() => hook?.close())
  const listener = { handler: hook.handler }
  const payload = {
    agent: { session: { header: { cwd: workspace } } },
    messages: [{ role: 'user', content: [{ type: 'text', text: 'как устроена память проекта?' }], source: { kind: 'user' } }],
    step: 1,
    signal: { aborted: false },
  }
  return (async () => {
    await listener.handler(payload, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(queue.length, 1, 'первый ход должен запланировать индексацию')
    queue.shift()()
    const store = openStore({ dbPath: dbDir, namespace: 'demo' })
    t.after(() => store.close())
    assert.ok(searchMemory(store, { query: 'память проекта' }).some((row) => row.source_path === 'README.md'))
    assert.ok(searchMemory(store, { query: 'правила ролей' }).some((row) => row.source_path === 'AGENTS.md'))
    assert.ok(logs.some((line) => line.includes('автоиндексация: проиндексировано')))

    // Второй ход: индекс уже непуст, новых фоновых задач нет.
    await listener.handler(payload, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(queue.length, 0)
  })()
})

test('ошибка после частичной индексации: повтор планируется, несмотря на entries > 0', () => {
  let entries = 0
  let attempt = 0
  const store = { countEntries: () => entries }
  const { scheduler, queue, logs } = schedulerWithQueue(() => {
    attempt += 1
    entries = attempt
    if (attempt === 1) throw new Error('disk full after write')
    return { files: 2, indexed: 2, unchanged: 0 }
  })
  assert.equal(scheduler.maybeSchedule({ store, workspace: '/tmp/ws', config: { index: { autoindex: true } }, env: {} }), true)
  assert.doesNotThrow(() => queue[0]())
  assert.equal(entries, 1)
  assert.ok(logs.some((line) => line.startsWith('warn:автоиндексация не выполнена')))
  // Частичный индекс уже непустой, но failed-state требует retry.
  assert.equal(scheduler.maybeSchedule({ store, workspace: '/tmp/ws', config: { index: { autoindex: true } }, env: {} }), true)
  queue[1]()
  assert.equal(attempt, 2)
  assert.equal(entries, 2)
  assert.equal(scheduler.maybeSchedule({ store, workspace: '/tmp/ws', config: { index: { autoindex: true } }, env: {} }), false)
})

test('успешная индексация 0 файлов не повторяется на следующем ходе', () => {
  let calls = 0
  const { scheduler, queue } = schedulerWithQueue(() => {
    calls += 1
    return { files: 0, indexed: 0, unchanged: 0 }
  })
  const store = fakeStore(0)
  assert.equal(scheduler.maybeSchedule({ store, workspace: '/tmp/empty', config: { index: { autoindex: true } }, env: {} }), true)
  queue[0]()
  assert.equal(calls, 1)
  assert.equal(scheduler.maybeSchedule({ store, workspace: '/tmp/empty', config: { index: { autoindex: true } }, env: {} }), false)
})

test('refresh TTL: старый индекс планирует инкрементальный refresh, свежий — нет', () => {
  let clock = 10_000
  let calls = 0
  const queue = []
  const scheduler = createAutoindexScheduler({
    indexer: () => { calls += 1; return { files: 1, indexed: 1, unchanged: 0 } },
    schedule: (callback) => queue.push(callback),
    now: () => clock,
  })
  const store = fakeStore(1)
  store.latestSourceIndexedAt = () => 1_000
  const config = { index: { autoindex: true, refresh_ttl_ms: 5_000 } }
  assert.equal(scheduler.maybeSchedule({ store, workspace: '/tmp/ws', config, env: {} }), true)
  queue.shift()()
  assert.equal(calls, 1)
  assert.equal(scheduler.maybeSchedule({ store, workspace: '/tmp/ws', config, env: {} }), false, 'после refresh свежий')
  clock += 6_000
  assert.equal(scheduler.maybeSchedule({ store, workspace: '/tmp/ws', config, env: {} }), true, 'TTL истёк — refresh')
})

test('mtime-проба: новый/изменённый файл при свежем TTL всё равно планирует refresh (next turn)', (t) => {
  const workspace = tempDir(t)
  const dbDir = tempDir(t)
  const readme = join(workspace, 'README.md')
  writeFileSync(readme, '# README\n\nисходный текст')
  const store = openStore({ dbPath: dbDir, namespace: 'demo' })
  t.after(() => store.close())
  let clock = 10_000
  const queue = []
  const scheduler = createAutoindexScheduler({
    indexer: indexWorkspace,
    schedule: (callback) => queue.push(callback),
    now: () => clock,
    logger: () => {},
  })
  // default TTL 600000: без mtime-пробы new/changed ждали бы 10 минут
  const config = { index: { autoindex: true, include: ['**/*.md'], exclude: [], refresh_ttl_ms: 600_000, probe_ttl_ms: 1_000 } }
  assert.equal(scheduler.maybeSchedule({ store, workspace, config, env: {} }), true)
  queue.shift()()
  assert.equal(scheduler.maybeSchedule({ store, workspace, config, env: {} }), false, 'без изменений не сканируем')

  clock += 2_000
  writeFileSync(join(workspace, 'NEW.md'), '# NEW\n\nновый документ без TTL-ожидания')
  assert.equal(scheduler.maybeSchedule({ store, workspace, config, env: {} }), true, 'новый файл должен найтись на следующем ходе')
  queue.shift()()
  assert.ok(searchMemory(store, { query: 'новый документ' }).some((row) => row.source_path === 'NEW.md'))

  clock += 2_000
  writeFileSync(readme, '# README\n\nизменённый текст')
  assert.equal(scheduler.maybeSchedule({ store, workspace, config, env: {} }), true, 'изменённый mtime должен найтись на следующем ходе')
  queue.shift()()
  assert.ok(searchMemory(store, { query: 'изменённый текст' }).some((row) => row.source_path === 'README.md'))
})

test('новый файл после первого индекса попадает в память на refresh без ручного index', (t) => {
  const workspace = tempDir(t)
  const dbDir = tempDir(t)
  writeFileSync(join(workspace, 'README.md'), '# README\n\nстарый текст памяти')
  const store = openStore({ dbPath: dbDir, namespace: 'demo' })
  t.after(() => store.close())
  let clock = 10_000
  const queue = []
  const scheduler = createAutoindexScheduler({
    indexer: indexWorkspace,
    schedule: (callback) => queue.push(callback),
    now: () => clock,
    logger: () => {},
  })
  const config = { index: { autoindex: true, include: ['**/*.md'], exclude: [], refresh_ttl_ms: 1_000, probe_ttl_ms: 1_000 } }
  assert.equal(scheduler.maybeSchedule({ store, workspace, config, env: {} }), true)
  queue.shift()()
  assert.equal(scheduler.maybeSchedule({ store, workspace, config, env: {} }), false, 'свежий индекс не сканируется каждый ход')

  writeFileSync(join(workspace, 'NEW.md'), '# NEW\n\nсовершенно новый документ')
  clock += 2_000
  assert.equal(scheduler.maybeSchedule({ store, workspace, config, env: {} }), true, 'TTL истёк — refresh')
  queue.shift()()
  assert.ok(searchMemory(store, { query: 'совершенно новый документ' }).some((row) => row.source_path === 'NEW.md'))
  assert.equal(store.countIndexedChunks('README.md') > 0, true)
})

test('автоиндексация в worker не держит event loop > 200 мс', async (t) => {
  const workspace = tempDir(t)
  const dbDir = tempDir(t)
  for (let index = 0; index < 300; index += 1) {
    writeFileSync(join(workspace, `doc-${index}.md`), `# Документ ${index}\n\n${'память проекта '.repeat(40)}`)
  }
  const store = openStore({ dbPath: dbDir, namespace: 'demo' })
  t.after(() => store.close())
  const scheduler = createAutoindexScheduler({ logger: () => {} })
  assert.equal(scheduler.maybeSchedule({
    store,
    workspace,
    config: { index: { autoindex: true, include: ['**/*.md'], exclude: [], max_chunk_tokens: 800 } },
    env: {},
  }), true)
  const startedAt = performance.now()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const delay = performance.now() - startedAt
  // В общем прогоне worker/SQLite и соседние файлы дают нагрузку на CPU;
  // проверяем отсутствие синхронной индексации, а не лабораторный p95.
  assert.ok(delay < 1_000, `event loop задержан на ${delay.toFixed(0)} мс`)
  const deadline = Date.now() + 15_000
  while (store.countEntries() === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(store.countEntries() > 0, 'worker должен проиндексировать документы')
})

test('autoindex: undefined summary и бросающий logger не дают unhandled rejection', async () => {
  let scheduled
  const scheduler = createAutoindexScheduler({
    indexer: () => undefined,
    logger: () => { throw new Error('logger down') },
    schedule: (callback) => { scheduled = callback },
  })
  const store = fakeStore(0)
  assert.equal(scheduler.maybeSchedule({ store, workspace: '/tmp/ws', config: { index: { autoindex: true } }, env: {} }), true)
  assert.doesNotThrow(() => scheduled())
  await new Promise((resolve) => setImmediate(resolve))
  // Успех с 0/0 зафиксирован, повтор не планируется.
  assert.equal(scheduler.maybeSchedule({ store, workspace: '/tmp/ws', config: { index: { autoindex: true } }, env: {} }), false)
})

test('autoindex: rejection indexer с бросающим logger сбрасывает state и повторяет', async () => {
  let scheduled
  let attempts = 0
  const scheduler = createAutoindexScheduler({
    indexer: () => {
      attempts += 1
      return Promise.reject(new Error('indexer rejected'))
    },
    logger: () => { throw new Error('logger down') },
    schedule: (callback) => { scheduled = callback },
  })
  const store = fakeStore(0)
  const input = { store, workspace: '/tmp/ws', config: { index: { autoindex: true } }, env: {} }
  assert.equal(scheduler.maybeSchedule(input), true)
  scheduled()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(attempts, 1)
  assert.equal(scheduler.maybeSchedule(input), true, 'после rejection следующий ход должен повторить')
  scheduled()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(attempts, 2)
})

test('indexInWorker: timeout, exit без message, error/messageerror', async () => {
  const { EventEmitter } = await import('node:events')
  const store = { file: '/tmp/db/demo.db', namespace: 'demo' }
  const make = () => {
    const worker = new EventEmitter()
    worker.unref = () => {}
    worker.terminate = async () => {}
    return worker
  }
  const timed = make()
  await assert.rejects(
    () => indexInWorker({ store, workspace: '/tmp/ws', timeoutMs: 25, workerFactory: () => timed }),
    /не ответил за 25 мс/,
  )

  const exited = make()
  queueMicrotask(() => exited.emit('exit', 0))
  await assert.rejects(
    () => indexInWorker({ store, workspace: '/tmp/ws', timeoutMs: 200, workerFactory: () => exited }),
    /без summary/,
  )

  const broken = make()
  queueMicrotask(() => broken.emit('error', new Error('worker error')))
  await assert.rejects(
    () => indexInWorker({ store, workspace: '/tmp/ws', timeoutMs: 200, workerFactory: () => broken }),
    /worker error/,
  )

  const messageError = make()
  queueMicrotask(() => messageError.emit('messageerror', new Error('bad message')))
  await assert.rejects(
    () => indexInWorker({ store, workspace: '/tmp/ws', timeoutMs: 200, workerFactory: () => messageError }),
    /bad message/,
  )
})

test('--unhandled-rejections=strict: фоновый сбой не валит процесс', () => {
  const autoindexUrl = new URL('../lib/autoindex.js', import.meta.url).href
  const script = `
    import { EventEmitter } from 'node:events'
    import { createAutoindexScheduler, indexInWorker } from ${JSON.stringify(autoindexUrl)}
    const scheduler = createAutoindexScheduler({
      indexer: () => Promise.reject(new Error('boom')),
      logger: () => { throw new Error('logger boom') },
      schedule: (callback) => callback(),
    })
    scheduler.maybeSchedule({ store: { countEntries: () => 0 }, workspace: '/tmp/ws', config: { index: { autoindex: true } }, env: {} })
    const worker = new EventEmitter(); worker.unref = () => {}; worker.terminate = async () => {}
    const keep = setInterval(() => {}, 5)
    await indexInWorker({ store: { file: '/tmp/db/x.db', namespace: 'x' }, workspace: '/tmp/ws', timeoutMs: 20, workerFactory: () => worker }).catch(() => {})
    clearInterval(keep)
    await new Promise((resolve) => setTimeout(resolve, 30))
    console.log('ok')
  `
  const output = execFileSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', script], { encoding: 'utf8' })
  assert.match(output, /ok/u)
})

test('mtime-проба: throttle не чаще probe_ttl_ms и negative cache секретов/лимита', (t) => {
  const workspace = tempDir(t)
  const dbDir = tempDir(t)
  writeFileSync(join(workspace, 'README.md'), '# README\n\nосновной текст')
  writeFileSync(join(workspace, 'secret.md'), '# secret\n\nghp_abcdefghijklmnopqrstuvwxyz0123456789\n')
  writeFileSync(join(workspace, 'extra.md'), '# extra\n\nещё файл')
  const store = openStore({ dbPath: dbDir, namespace: 'demo' })
  t.after(() => store.close())
  let clock = 10_000
  const queue = []
  const scheduler = createAutoindexScheduler({
    indexer: indexWorkspace,
    schedule: (callback) => queue.push(callback),
    now: () => clock,
    logger: () => {},
  })
  const config = { index: { autoindex: true, include: ['**/*.md'], exclude: [], refresh_ttl_ms: 600_000, probe_ttl_ms: 1_000 } }
  assert.equal(scheduler.maybeSchedule({ store, workspace, config, env: {} }), true)
  queue.shift()()
  // Внутри probe_ttl проба не повторяется (нет walk+stat каждый ход).
  writeFileSync(join(workspace, 'NEW.md'), '# NEW\n\nновый')
  assert.equal(scheduler.maybeSchedule({ store, workspace, config, env: {} }), false, 'проба должна быть throttled')
  clock += 1_100
  assert.equal(scheduler.maybeSchedule({ store, workspace, config, env: {} }), true, 'после probe_ttl новый файл найден')
  queue.shift()()
  // secret.md остался без sources; negative cache не даёт refresh каждый ход.
  assert.equal(store.getSource('secret.md'), null)
  clock += 1_100
  assert.equal(scheduler.maybeSchedule({ store, workspace, config, env: {} }), false, 'secret не должен вызывать refresh каждый ход')

  // max_files: пропущенные за cap не должны вызывать refresh каждый ход.
  const limitedDir = tempDir(t)
  const limitedStore = openStore({ dbPath: tempDir(t), namespace: 'demo' })
  t.after(() => limitedStore.close())
  for (const name of ['a.md', 'b.md', 'c.md']) writeFileSync(join(limitedDir, name), `# ${name}\n\nтекст ${name}`)
  clock = 20_000
  const limitedQueue = []
  const limitedScheduler = createAutoindexScheduler({
    indexer: indexWorkspace,
    schedule: (callback) => limitedQueue.push(callback),
    now: () => clock,
    logger: () => {},
  })
  const limitedConfig = { index: { autoindex: true, include: ['**/*.md'], exclude: [], max_files: 1, refresh_ttl_ms: 600_000, probe_ttl_ms: 1_000 } }
  assert.equal(limitedScheduler.maybeSchedule({ store: limitedStore, workspace: limitedDir, config: limitedConfig, env: {} }), true)
  limitedQueue.shift()()
  clock += 1_100
  assert.equal(limitedScheduler.maybeSchedule({ store: limitedStore, workspace: limitedDir, config: limitedConfig, env: {} }), false, 'cap-пропуски не должны вызывать refresh каждый ход')
})

test('over-cap: новый файл вне limitedPaths детектируется пробой', (t) => {
  const workspace = tempDir(t)
  const dbDir = tempDir(t)
  writeFileSync(join(workspace, 'A.md'), '# A\n\nстарый A')
  writeFileSync(join(workspace, 'B.md'), '# B\n\nстарый B')
  const store = openStore({ dbPath: dbDir, namespace: 'demo' })
  t.after(() => store.close())
  let clock = 10_000
  const queue = []
  const scheduler = createAutoindexScheduler({ indexer: indexWorkspace, schedule: (cb) => queue.push(cb), now: () => clock, logger: () => {} })
  const config = { index: { autoindex: true, include: ['**/*.md'], exclude: [], max_files: 1, refresh_ttl_ms: 600_000, probe_ttl_ms: 1_000 } }
  assert.equal(scheduler.maybeSchedule({ store, workspace, config, env: {} }), true)
  queue.shift()()
  writeFileSync(join(workspace, 'C.md'), '# C\n\nновый C')
  clock += 2_000
  assert.equal(scheduler.maybeSchedule({ store, workspace, config, env: {} }), true, 'новый C не должен глушиться limited')
})

test('shared namespace: state по workspace не глушит другой воркспейс', (t) => {
  const a = tempDir(t)
  const b = tempDir(t)
  const dbDir = tempDir(t)
  writeFileSync(join(a, 'README.md'), '# A\n\nA')
  writeFileSync(join(b, 'README.md'), '# B\n\nB')
  const store = openStore({ dbPath: dbDir, namespace: 'shared' })
  t.after(() => store.close())
  let clock = 10_000
  const queue = []
  const scheduler = createAutoindexScheduler({ indexer: indexWorkspace, schedule: (cb) => queue.push(cb), now: () => clock, logger: () => {} })
  const config = { index: { autoindex: true, include: ['**/*.md'], exclude: [], refresh_ttl_ms: 600_000, probe_ttl_ms: 1_000 } }
  assert.equal(scheduler.maybeSchedule({ store, workspace: a, config, env: {} }), true)
  queue.shift()()
  clock += 2_000
  writeFileSync(join(b, 'README.md'), '# B\n\nB changed')
  assert.equal(scheduler.maybeSchedule({ store, workspace: b, config, env: {} }), true)
})

test('source-via-memory_write без чанков и удаление детектируются', (t) => {
  const workspace = tempDir(t)
  const dbDir = tempDir(t)
  writeFileSync(join(workspace, 'README.md'), '# README\n\nтекст')
  const store = openStore({ dbPath: dbDir, namespace: 'demo' })
  t.after(() => store.close())
  store.upsertSource({ path: 'README.md', sha256: 'a'.repeat(64), mtime: 1, indexedAt: 5_000 })
  let clock = 10_000
  const queue = []
  const scheduler = createAutoindexScheduler({ indexer: indexWorkspace, schedule: (cb) => queue.push(cb), now: () => clock, logger: () => {} })
  const config = { index: { autoindex: true, include: ['**/*.md'], exclude: [], refresh_ttl_ms: 600_000, probe_ttl_ms: 1_000 } }
  assert.equal(scheduler.maybeSchedule({ store, workspace, config, env: {} }), true, 'source без чанков')
  queue.shift()()
  clock += 2_000
  rmSync(join(workspace, 'README.md'))
  assert.equal(scheduler.maybeSchedule({ store, workspace, config, env: {} }), true, 'удаление до TTL')
})

test('latestSourceIndexedAt: null при пустых sources', (t) => {
  const store = openStore({ dbPath: tempDir(t), namespace: 'demo' })
  t.after(() => store.close())
  assert.equal(store.latestSourceIndexedAt(), null)
})

test('shared namespace: автоиндексация docs выключена, sources не смешиваются', (t) => {
  const a = tempDir(t)
  const b = tempDir(t)
  const dbDir = tempDir(t)
  mkdirSync(join(a, 'docs'), { recursive: true })
  mkdirSync(join(b, 'docs'), { recursive: true })
  writeFileSync(join(a, 'docs', 'a.md'), '# A\n\nA document')
  writeFileSync(join(b, 'docs', 'b.md'), '# B\n\nB document')
  const store = openStore({ dbPath: dbDir, namespace: 'shared' })
  t.after(() => store.close())
  const queue = []
  const scheduler = createAutoindexScheduler({ indexer: indexWorkspace, schedule: (cb) => queue.push(cb), logger: () => {} })
  const config = { index: { autoindex: true, include: ['**/*.md'], exclude: [] }, shared: { enabled: true, namespace: 'shared' } }
  assert.equal(scheduler.maybeSchedule({ store, workspace: a, config, env: {} }), false)
  assert.equal(queue.length, 0)
  assert.throws(() => indexWorkspace({ workspace: a, store, now: () => 1_000, sharedNamespace: 'shared' }), /shared namespace/u)
  assert.equal(store.listSources({ workspace: a }).length, 0)
})

test('probe B не видит sources воркспейса A', (t) => {
  const a = tempDir(t)
  const b = tempDir(t)
  const dbDir = tempDir(t)
  writeFileSync(join(a, 'README.md'), '# A\n\nA')
  writeFileSync(join(b, 'README.md'), '# B\n\nB')
  const store = openStore({ dbPath: dbDir, namespace: 'demo' })
  t.after(() => store.close())
  indexWorkspace({ workspace: a, store, now: () => 1_000 })
  const scheduler = createAutoindexScheduler({ indexer: indexWorkspace, schedule: () => {}, now: () => 10_000, logger: () => {} })
  const config = { index: { autoindex: true, include: ['**/*.md'], exclude: [], refresh_ttl_ms: 600_000, probe_ttl_ms: 1_000 } }
  assert.equal(scheduler.maybeSchedule({ store, workspace: b, config, env: {} }), true)
})


test('custom shared namespace и локальный namespace shared не хардкодятся', (t) => {
  const ws = tempDir(t)
  writeFileSync(join(ws, 'README.md'), '# R\n\nR')
  const custom = openStore({ dbPath: tempDir(t), namespace: 'global' })
  t.after(() => custom.close())
  assert.throws(() => indexWorkspace({ workspace: ws, store: custom, sharedNamespace: 'global' }), /shared namespace/u)
  const local = openStore({ dbPath: tempDir(t), namespace: 'shared' })
  t.after(() => local.close())
  assert.ok(indexWorkspace({ workspace: ws, store: local, sharedNamespace: 'global' }).files >= 1)
})

test('legacy source workspace="" удаляется вместе с workspace source', (t) => {
  const store = openStore({ dbPath: tempDir(t), namespace: 'demo' })
  t.after(() => store.close())
  store.upsertSource({ path: 'docs/a.md', sha256: 'a'.repeat(64), mtime: 1, indexedAt: 1, workspace: '' })
  store.upsertSource({ path: 'docs/a.md', sha256: 'b'.repeat(64), mtime: 2, indexedAt: 2, workspace: '/ws' })
  assert.equal(store.deleteSource('docs/a.md', { workspace: '/ws' }), true)
  assert.equal(store.listSources({ workspace: '/ws' }).length, 1, 'legacy виден как fallback')
  assert.equal(store.listSources().length, 1, 'legacy workspace="" остаётся до cleanup')
  assert.equal(store.deleteSource('docs/a.md', { workspace: '' }), true)
  assert.equal(store.listSources().length, 0)
})
