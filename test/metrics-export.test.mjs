/**
 * Тесты экспорта метрик в файл (задача 071): схема, отсутствие текстов,
 * атомарность/права 0600/0700 (новый и существующий каталог), ротация по TTL
 * (0 — без ротации), ошибки не бросаются, workspace сессии в таймере/дебаунсе,
 * shared scope, multi-workspace агрегат (один файл не затирает воркспейсы),
 * quota parity с `memory_stats` и сравнение с CLI.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveConfig } from '../lib/config.js'
import { apply } from '../lib/index.js'
import {
  MAX_TRACKED_WORKSPACES,
  METRICS_SCHEMA,
  buildMetricsExport,
  createMetricsExporter,
  exportMetrics,
  resolveMetricsFile,
  writeMetricsFile,
} from '../lib/metrics-export.js'
import { memoryStats, recordAbMetric, recordRouteMetric, recordSearchMetric } from '../lib/metrics.js'
import { openStore } from '../lib/store.js'

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0)

/** Временный каталог + store; закрывается после теста. */
function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-metrics-export-'))
  const store = openStore({ dbPath: dir, namespace: 'demo', now: () => NOW })
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, store }
}

/** Наполнить store событиями и записями. */
function seed(store) {
  store.insertEntry({
    kind: 'fact',
    title: 'Память',
    text: 'проверенный факт проекта',
    status: 'verified',
    author: 'human',
    sourcePath: 'docs/a.md',
  })
  recordSearchMetric(store, { query: 'секретный запрос', hits: 2, latencyMs: 5 })
  recordSearchMetric(store, { query: 'секретный запрос', hits: 0, latencyMs: 7 })
  recordRouteMetric(store, { layer: 'L1', reason: 'memory injection', injectedTokens: 100, tokensSavedEstimate: 0 })
  recordRouteMetric(store, { layer: 'L2', reason: 'triage', injectedTokens: 0, tokensSavedEstimate: 7 })
  recordAbMetric(store, { savedTokens: 50, tasks: 2, source: 'AIF-216' })
}

/** Срез без служебных `scope`/`workspace` для сравнения с `memoryStats`. */
function withoutScope(row) {
  const { scope: _scope, workspace: _workspace, ...rest } = row
  return rest
}

/** Пауза для таймера/дебаунса. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('buildMetricsExport: schema:1, поля stats и никаких текстов запросов/секретов', (t) => {
  const { store } = tempStore(t)
  seed(store)

  const payload = buildMetricsExport(store, { now: NOW, dbPath: '/tmp/db' })
  assert.equal(payload.schema, METRICS_SCHEMA)
  assert.equal(payload.schema, 1)
  assert.equal(payload.db_path, '/tmp/db')
  assert.equal(payload.namespaces.length, 1)

  const stats = payload.namespaces[0]
  assert.equal(stats.scope, 'local')
  const { scope: _scope, ...numbers } = stats
  assert.deepEqual(numbers, memoryStats(store, { now: NOW }))
  assert.equal(stats.namespace, 'demo')
  assert.equal(stats.entries, 1)
  assert.deepEqual(stats.by_status, { draft: 0, verified: 1, stale: 0 })
  assert.equal(stats.by_author.human, 1)
  assert.equal(stats.by_source['docs/a.md'], 1)
  assert.equal(stats.search_count, 2)
  assert.equal(stats.search_hits, 1)
  assert.equal(stats.hit_rate, 0.5)
  assert.equal(stats.p95_search_ms, 6.9)
  assert.equal(stats.injected_tokens, 100)
  assert.equal(stats.saved_route_tokens, 7)
  assert.equal(stats.saved_retrieval_tokens, 50)
  assert.equal(stats.net_tokens, -43)
  assert.equal(stats.top_misses.length, 1)
  assert.match(stats.top_misses[0].query_hash, /^[0-9a-f]{64}$/u)
  assert.equal(stats.quota_limit, 200)

  const totals = payload.totals
  assert.equal(totals.namespaces, 1)
  assert.equal(totals.entries, 1)
  assert.equal(totals.net_tokens, -43)
  assert.deepEqual(totals.top_misses, stats.top_misses)
  assert.equal(totals.quota, undefined, 'квота — per-store, в totals её нет')

  const json = JSON.stringify(payload)
  assert.ok(!json.includes('секретный запрос'), 'текст запроса попал в экспорт')
  assert.match(json, /query_hash/u)
})

test('buildMetricsExport: local и shared раздельно, totals по обоим, секретов нет', (t) => {
  const { dir, store } = tempStore(t)
  seed(store)
  const shared = openStore({ dbPath: dir, namespace: 'shared', shared: true, now: () => NOW })
  t.after(() => shared.close())
  shared.insertEntry({
    kind: 'decision',
    title: 'Общее решение',
    text: 'секретный shared текст',
    status: 'verified',
    author: 'reviewer',
    sourcePath: 'docs/shared.md',
  })
  recordSearchMetric(shared, { query: 'общий секретный промах', hits: 0, latencyMs: 9 })

  const payload = buildMetricsExport(store, { now: NOW, dbPath: dir, sharedStore: shared })
  assert.equal(payload.namespaces.length, 2)
  const [local, sharedStats] = payload.namespaces
  assert.equal(local.scope, 'local')
  assert.equal(sharedStats.scope, 'shared')
  assert.equal(sharedStats.namespace, 'shared')
  assert.equal(sharedStats.entries, 1)
  assert.deepEqual(sharedStats.by_status, { draft: 0, verified: 1, stale: 0 })
  assert.equal(sharedStats.by_author.reviewer, 1)
  assert.equal(sharedStats.by_source['docs/shared.md'], 1)
  assert.equal(sharedStats.hit_rate, 0)
  assert.equal(sharedStats.top_misses.length, 1)
  assert.equal(sharedStats.quota_limit, 200)

  assert.equal(payload.totals.namespaces, 2)
  assert.equal(payload.totals.entries, 2)
  assert.deepEqual(payload.totals.by_author, { human: 1, reviewer: 1 })
  assert.deepEqual(payload.totals.by_namespace, { demo: 1, shared: 1 })
  assert.equal(payload.totals.search_count, 3)
  assert.equal(payload.totals.search_hits, 1)
  assert.equal(payload.totals.net_tokens, -43)
  assert.equal(sharedStats.quota_remaining, 200)
  assert.equal(local.quota_limit, 200)

  const json = JSON.stringify(payload)
  assert.ok(!json.includes('секретный shared текст'))
  assert.ok(!json.includes('общий секретный промах'))
  assert.ok(!json.includes('секретный запрос'))
})

test('writeMetricsFile: атомарная запись, JSON, права 0600 и каталог 0700', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-metrics-file-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'nested', 'metrics.json')

  const first = writeMetricsFile(file, { schema: 1, value: 'one' })
  assert.equal(first.file, file)
  assert.ok(first.bytes > 0)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(statSync(join(root, 'nested')).mode & 0o777, 0o700)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { schema: 1, value: 'one' })
  assert.deepEqual(readdirSync(join(root, 'nested')).filter((name) => name.endsWith('.tmp')), [])

  writeMetricsFile(file, { schema: 1, value: 'two' })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { schema: 1, value: 'two' })

  // Существующий каталог тоже закрывается до 0700 (если он наш).
  const legacy = join(root, 'legacy')
  mkdirSync(legacy)
  chmodSync(legacy, 0o755)
  assert.equal(statSync(legacy).mode & 0o777, 0o755)
  writeMetricsFile(join(legacy, 'metrics.json'), { schema: 1 })
  assert.equal(statSync(legacy).mode & 0o777, 0o700)
})

test('writeMetricsFile: ротация старого файла в .1 по TTL', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-metrics-rotate-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'metrics.json')
  writeMetricsFile(file, { generation: 1 })
  const old = new Date(NOW - 10 * 24 * 60 * 60 * 1_000)
  utimesSync(file, old, old)

  const result = writeMetricsFile(file, { generation: 2 }, { rotateOlderThanMs: 7 * 24 * 60 * 60 * 1_000, now: NOW })
  assert.equal(result.rotated, `${file}.1`)
  assert.ok(existsSync(`${file}.1`))
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { generation: 2 })
  assert.deepEqual(JSON.parse(readFileSync(`${file}.1`, 'utf8')), { generation: 1 })
})

test('exportMetrics: ошибка пути не бросает и не портит существующий файл', (t) => {
  const { dir, store } = tempStore(t)
  const file = join(dir, 'metrics.json')
  const first = exportMetrics(store, { file, now: NOW })
  assert.equal(first.ok, true)
  assert.equal(statSync(file).mode & 0o777, 0o600)

  // Цель — каталог: rename обязан упасть, но наружу вернётся { ok:false }.
  const bad = join(dir, 'as-directory')
  mkdirSync(bad)
  const failed = exportMetrics(store, { file: bad, now: NOW })
  assert.equal(failed.ok, false)
  assert.match(failed.error, /EISDIR|ENOTDIR|directory|каталог/iu)
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.tmp')), [], 'частичный tmp-файл остался')

  const preserved = exportMetrics(store, { file, now: NOW })
  assert.equal(preserved.ok, true)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).schema, 1)
})

test('createMetricsExporter: таймер/дебаунс получают workspace сессии, shared остаётся shared', async (t) => {
  const { dir, store } = tempStore(t)
  seed(store)
  const shared = openStore({ dbPath: dir, namespace: 'shared', shared: true, now: () => NOW })
  t.after(() => shared.close())
  shared.insertEntry({ kind: 'fact', title: 'shared', text: 'общий факт', status: 'verified', author: 'reviewer' })
  const file = join(dir, 'metrics.json')
  assert.equal(createMetricsExporter({ config: { db_path: dir, metrics_export: { enabled: false } } }), null)

  const seen = []
  const sharedSeen = []
  const exporter = createMetricsExporter({
    config: { db_path: dir, metrics_export: { enabled: true, path: file, interval_ms: 20, max_age_days: 1 } },
    storeProvider: (workspace) => { seen.push(workspace); return store },
    sharedStoreProvider: (workspace) => { sharedSeen.push(workspace); return shared },
    debounceMs: 10,
    now: () => NOW,
  })
  assert.ok(exporter !== null)
  assert.equal(exporter.file, file)
  assert.deepEqual(exporter.exportNow(), { ok: false, file, error: 'workspace не указан' })
  t.after(() => exporter.stop())

  exporter.track('/ws/session')
  assert.deepEqual(exporter.workspaces(), ['/ws/session'])
  exporter.start()
  await sleep(70)
  assert.ok(existsSync(file), 'таймер не записал файл')
  assert.ok(seen.length > 0, 'storeProvider не вызван')
  assert.ok(seen.every((workspace) => workspace === '/ws/session'), `в storeProvider попал не workspace сессии: ${JSON.stringify(seen)}`)
  assert.ok(!seen.includes(process.cwd()), 'таймер подставил process.cwd')
  assert.ok(sharedSeen.every((workspace) => workspace === '/ws/session'))

  const timerPayload = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(timerPayload.schema, 1)
  assert.equal(timerPayload.totals.net_tokens, -43)
  assert.deepEqual(timerPayload.namespaces.map((row) => row.scope), ['local', 'shared'])
  assert.equal(timerPayload.totals.entries, 2)
  exporter.stop()

  rmSync(file)
  seen.length = 0
  exporter.schedule('/ws/session')
  await sleep(40)
  assert.ok(existsSync(file), 'дебаунс после изменения не записал файл')
  assert.deepEqual(seen, ['/ws/session'])

  // schedule(null) — изменение shared: обновляем все известные воркспейсы,
  // не превращая shared-store в local.
  rmSync(file)
  seen.length = 0
  exporter.schedule(null)
  await sleep(40)
  assert.deepEqual(seen, ['/ws/session'])
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).namespaces.map((row) => row.scope), ['local', 'shared'])

  // Таймер без известных воркспейсов не трогает process.cwd.
  const idleCalls = []
  const idle = createMetricsExporter({
    config: { db_path: dir, metrics_export: { enabled: true, path: file, interval_ms: 20 } },
    storeProvider: (workspace) => { idleCalls.push(workspace); return null },
    debounceMs: 10,
    now: () => NOW,
  })
  t.after(() => idle.stop())
  idle.start()
  await sleep(50)
  idle.stop()
  assert.deepEqual(idleCalls, [], 'экспортёр без track использовал cwd')

  // Ошибка shared-провайдера не отменяет экспорт local.
  const sharedBroken = createMetricsExporter({
    config: { db_path: dir, metrics_export: { enabled: true, path: file, interval_ms: 20 } },
    storeProvider: () => store,
    sharedStoreProvider: () => { throw new Error('shared недоступен') },
    debounceMs: 10,
    now: () => NOW,
  })
  t.after(() => sharedBroken.stop())
  assert.equal(sharedBroken.exportNow('/ws/session').ok, true)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).namespaces.map((row) => row.scope), ['local'])

  const broken = createMetricsExporter({
    config: { db_path: dir, metrics_export: { enabled: true, path: join(dir, 'broken', 'metrics.json'), interval_ms: 20 } },
    storeProvider: () => { throw new Error('store недоступен') },
    debounceMs: 10,
  })
  t.after(() => broken.stop())
  assert.equal(broken.exportNow('/ws/session').ok, false)
  broken.start()
  await sleep(40)
  broken.stop()
})

test('multi-workspace: один store/namespace — одна local-строка, totals не удваиваются', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-metrics-same-ns-'))
  const store = openStore({ dbPath: root, namespace: 'same', now: () => NOW })
  t.after(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  store.insertEntry({ kind: 'fact', title: 'shared store', text: 'одна запись', status: 'verified', author: 'human', sourcePath: 'docs/a.md' })

  const file = join(root, 'metrics.json')
  const exporter = createMetricsExporter({
    config: { db_path: root, metrics_export: { enabled: true, path: file, interval_ms: 60_000, max_age_days: 1 } },
    storeProvider: () => store,
    now: () => NOW,
  })
  t.after(() => exporter.stop())
  // Разные воркспейсы с одинаковым basename дают один namespace/store.
  exporter.track('/a/project')
  exporter.track('/b/project')
  assert.equal(exporter.exportNow('/b/project').ok, true)

  const payload = JSON.parse(readFileSync(file, 'utf8'))
  const locals = payload.namespaces.filter((row) => row.scope === 'local')
  assert.equal(locals.length, 1, 'один store/namespace не должен давать две local-строки')
  const local = locals[0]
  assert.equal(local.namespace, 'same')
  assert.equal(local.entries, 1)
  assert.equal(local.workspace, '/a/project')
  assert.deepEqual(local.workspaces, ['/a/project', '/b/project'], 'воркспейсы-алиасы одного store')

  assert.equal(payload.totals.namespaces, 1)
  assert.equal(payload.totals.entries, 1, 'entries одного store посчитаны дважды')
  assert.deepEqual(payload.totals.by_namespace, { same: 1 })
  assert.equal(payload.totals.db_bytes, local.db_bytes, 'db_bytes одного store посчитан дважды')
  assert.equal(payload.totals.by_status.verified, 1)
})

test('quota: shared limit/writes из policy/workspace, как memory_stats', (t) => {
  const { dir, store } = tempStore(t)
  seed(store)
  const shared = openStore({ dbPath: dir, namespace: 'shared', shared: true, now: () => NOW })
  t.after(() => shared.close())
  const workspace = '/ws/shared-quota'
  shared.insertEntry({ kind: 'fact', title: 'shared', text: 'общий факт', status: 'verified', author: 'reviewer' })
  // Shared-запись пишет квоту под policy/workspace, а не под имя namespace.
  shared.recordQuotaWrite(workspace, NOW)

  const expected = memoryStats(shared, { now: NOW, quotaLimit: 1, quotaKey: workspace })
  const file = join(dir, 'metrics-shared-quota.json')
  const exporter = createMetricsExporter({
    config: { db_path: dir, metrics_export: { enabled: true, path: file, interval_ms: 60_000 } },
    storeProvider: () => store,
    sharedStoreProvider: () => shared,
    policyProvider: () => ({ quota: { writes_per_day: 1 } }),
    now: () => NOW,
  })
  t.after(() => exporter.stop())
  assert.equal(exporter.exportNow(workspace).ok, true)

  const payload = JSON.parse(readFileSync(file, 'utf8'))
  const sharedRow = payload.namespaces.find((row) => row.scope === 'shared')
  assert.ok(sharedRow !== undefined)
  assert.equal(sharedRow.quota_limit, 1, 'export взял дефолтные 200 вместо policy')
  assert.equal(sharedRow.writes_24h, 1)
  assert.equal(sharedRow.quota_remaining, 0)
  assert.equal(sharedRow.quota_reset_at, expected.quota_reset_at)
  assert.deepEqual(withoutScope(sharedRow), expected, 'shared-срез расходится с memoryStats')

  // Тот же контракт у одно-store фасада: quotaKey воркспейса — ключ и для shared.
  const direct = buildMetricsExport(store, { now: NOW, sharedStore: shared, quotaLimit: 1, quotaKey: workspace })
  assert.deepEqual(withoutScope(direct.namespaces.find((row) => row.scope === 'shared')), expected)
})

test('createMetricsExporter: max_age_days=0 — без ротации, а не 7 дней', (t) => {
  const { dir, store } = tempStore(t)
  const file = join(dir, 'metrics.json')
  writeMetricsFile(file, { generation: 1 })
  const old = new Date(NOW - 30 * 24 * 60 * 60 * 1_000)
  utimesSync(file, old, old)

  const exporter = createMetricsExporter({
    config: { db_path: dir, metrics_export: { enabled: true, path: file, interval_ms: 60_000, max_age_days: 0 } },
    storeProvider: () => store,
    now: () => NOW,
  })
  t.after(() => exporter.stop())
  assert.equal(exporter.exportNow('/ws/session').ok, true)
  assert.equal(existsSync(`${file}.1`), false, 'при max_age_days=0 ротация не должна включаться')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).schema, 1)
})

test('quota: экспорт совпадает с memoryStats по policy/workspace/quotaKey', (t) => {
  const { dir, store } = tempStore(t)
  seed(store)
  const workspace = '/ws/quota'
  store.recordQuotaWrite(workspace, NOW - 1_000)
  store.recordQuotaWrite(workspace, NOW)

  const expected = memoryStats(store, { now: NOW, draftAgeDays: 3, quotaLimit: 1, quotaKey: workspace })
  const payload = buildMetricsExport(store, { now: NOW, draftAgeDays: 3, quotaLimit: 1, quotaKey: workspace })
  assert.deepEqual(withoutScope(payload.namespaces[0]), expected)
  assert.equal(payload.namespaces[0].quota_limit, 1)
  assert.equal(payload.namespaces[0].quota_remaining, 0)
  assert.equal(payload.namespaces[0].writes_24h, 2)

  const file = join(dir, 'quota.json')
  const exporter = createMetricsExporter({
    config: {
      db_path: dir,
      retention: { draft_age_days: 3 },
      metrics_export: { enabled: true, path: file, interval_ms: 60_000 },
    },
    storeProvider: () => store,
    policyProvider: () => ({ quota: { writes_per_day: 1 } }),
    now: () => NOW,
  })
  t.after(() => exporter.stop())
  assert.equal(exporter.exportNow(workspace).ok, true)
  assert.deepEqual(withoutScope(JSON.parse(readFileSync(file, 'utf8')).namespaces[0]), expected)
})

test('multi-workspace: изменение A и тик не затирают B, tracked ограничен', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-metrics-multi-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const wsA = join(root, 'ws-a')
  const wsB = join(root, 'ws-b')
  mkdirSync(wsA, { recursive: true })
  mkdirSync(wsB, { recursive: true })
  const storeA = openStore({ dbPath: root, namespace: 'a', now: () => NOW })
  const storeB = openStore({ dbPath: root, namespace: 'b', now: () => NOW })
  t.after(() => {
    storeA.close()
    storeB.close()
  })
  storeA.insertEntry({ kind: 'fact', title: 'A', text: 'воркспейс A', status: 'verified', author: 'human', sourcePath: 'docs/a.md' })
  storeB.insertEntry({ kind: 'fact', title: 'B', text: 'воркспейс B', status: 'verified', author: 'human', sourcePath: 'docs/b.md' })

  const file = join(root, 'metrics.json')
  const exporter = createMetricsExporter({
    config: { db_path: root, metrics_export: { enabled: true, path: file, interval_ms: 20, max_age_days: 1 } },
    storeProvider: (workspace) => workspace === wsA ? storeA : workspace === wsB ? storeB : null,
    debounceMs: 10,
    now: () => NOW,
  })
  t.after(() => exporter.stop())
  exporter.track(wsA)
  exporter.track(wsB)
  assert.deepEqual(exporter.workspaces(), [wsA, wsB])

  // Изменение только A: дебаунс обязан сохранить и B.
  exporter.schedule(wsA)
  await sleep(40)
  let payload = JSON.parse(readFileSync(file, 'utf8'))
  let locals = payload.namespaces.filter((row) => row.scope === 'local')
  assert.deepEqual(locals.map((row) => row.workspace).sort(), [wsA, wsB].sort())
  assert.equal(payload.totals.entries, 2)
  assert.deepEqual(payload.totals.by_namespace, { a: 1, b: 1 })

  // Таймер после следующего изменения A тоже пишет оба воркспейса.
  storeA.insertEntry({ kind: 'fact', title: 'A2', text: 'ещё A', status: 'verified', author: 'human' })
  exporter.start()
  await sleep(50)
  payload = JSON.parse(readFileSync(file, 'utf8'))
  locals = payload.namespaces.filter((row) => row.scope === 'local')
  assert.deepEqual(locals.map((row) => row.workspace).sort(), [wsA, wsB].sort())
  assert.equal(locals.find((row) => row.workspace === wsA).entries, 2)
  assert.equal(locals.find((row) => row.workspace === wsB).entries, 1)
  assert.equal(payload.totals.entries, 3)
  exporter.stop()

  // tracked не растёт бесконечно: LRU вытесняет самый давний.
  for (let index = 0; index < MAX_TRACKED_WORKSPACES + 5; index += 1) exporter.track(`/ws/${index}`)
  assert.equal(exporter.workspaces().length, MAX_TRACKED_WORKSPACES)
  assert.equal(exporter.workspaces().includes('/ws/0'), false)
  assert.equal(exporter.workspaces().includes(`/ws/${MAX_TRACKED_WORKSPACES + 4}`), true)
})

test('config и CLI: metrics_export валидируется, --out пишет 0600', (t) => {
  const { config, warnings } = resolveConfig({
    db_path: '/tmp/mem',
    metrics_export: { enabled: true, path: '~/metrics.json', interval_ms: 5_000, max_age_days: 3 },
  }, { env: {} })
  assert.deepEqual(warnings, [])
  assert.deepEqual(config.metrics_export, { enabled: true, path: '~/metrics.json', interval_ms: 5_000, max_age_days: 3 })
  assert.equal(resolveMetricsFile('', '/tmp/mem'), '/tmp/mem/metrics.json')
  assert.equal(resolveMetricsFile('~/metrics.json', '/tmp/mem'), join(process.env.HOME, 'metrics.json'))

  // max_age_days=0 — валидное «без ротации», не предупреждение и не дефолт 7.
  const zero = resolveConfig({ db_path: '/tmp/mem', metrics_export: { enabled: true, max_age_days: 0 } }, { env: {} })
  assert.deepEqual(zero.warnings, [])
  assert.equal(zero.config.metrics_export.max_age_days, 0)

  const dbDir = mkdtempSync(join(tmpdir(), 'dsh-metrics-cli-'))
  t.after(() => rmSync(dbDir, { recursive: true, force: true }))
  const store = openStore({ dbPath: dbDir, namespace: 'alpha', now: () => NOW })
  seed(store)
  store.close()

  const cli = new URL('../bin/dsh-memory.js', import.meta.url).pathname
  const out = join(dbDir, 'cli-metrics.json')
  execFileSync(process.execPath, [cli, 'metrics', '--db-path', dbDir, '--json', '--out', out], { encoding: 'utf8' })
  assert.equal(statSync(out).mode & 0o777, 0o600)
  const payload = JSON.parse(readFileSync(out, 'utf8'))
  assert.equal(payload.schema, 1)
  assert.equal(payload.totals.entries, 1)
  assert.equal(payload.totals.net_tokens, -43)
})


test('apply: memory.exportMetrics пишет файл, выключенный экспорт — {ok:false}', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-metrics-apply-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'ws')
  mkdirSync(workspace, { recursive: true })
  const file = join(root, 'metrics.json')
  const services = new Map()
  const cleanups = []
  const ctx = {
    provide(name, value) { services.set(name, value); return () => services.delete(name) },
    logger: { debug() {}, info() {}, warn() {} },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanups.push(dispose) },
  }
  t.after(() => { for (const dispose of cleanups) dispose() })

  apply(ctx, {
    db_path: root,
    shared: { enabled: true },
    metrics_export: { enabled: true, path: file, interval_ms: 60_000, max_age_days: 1 },
  })
  const memory = services.get('memory')
  memory.storeFor(workspace).insertEntry({
    kind: 'fact', title: 'local', text: 'локальный факт', status: 'verified', author: 'human', sourcePath: 'docs/local.md',
  })
  memory.sharedStoreFor(workspace).insertEntry({
    kind: 'fact', title: 'shared', text: 'общий факт', status: 'verified', author: 'reviewer', sourcePath: 'docs/shared.md',
  })
  assert.deepEqual(memory.exportMetrics(), { ok: false, file, error: 'workspace не указан' })
  const result = memory.exportMetrics(workspace)
  assert.equal(result.ok, true)
  assert.equal(result.file, file)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const payload = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(payload.schema, 1)
  assert.equal(payload.namespaces.length, 2)
  assert.equal(payload.namespaces[0].namespace, 'ws')
  assert.equal(payload.namespaces[0].scope, 'local')
  assert.equal(payload.namespaces[0].entries, 1)
  assert.equal(payload.namespaces[1].scope, 'shared')
  assert.equal(payload.namespaces[1].entries, 1)
  assert.equal(payload.totals.entries, 2)
  assert.ok(!JSON.stringify(payload).includes('локальный факт'))

  const disabledServices = new Map()
  const disabledCtx = { provide(name, value) { disabledServices.set(name, value) }, logger: { debug() {}, info() {}, warn() {} } }
  apply(disabledCtx, { db_path: root })
  assert.deepEqual(disabledServices.get('memory').exportMetrics(workspace), { ok: false, error: 'disabled' })

  // Read-only/невалидный путь: экспорт возвращает {ok:false}, а ход и store живы.
  const brokenServices = new Map()
  const brokenCtx = { provide(name, value) { brokenServices.set(name, value) }, logger: { debug() {}, info() {}, warn() {} } }
  apply(brokenCtx, {
    db_path: root,
    metrics_export: { enabled: true, path: root, interval_ms: 60_000, max_age_days: 1 },
  })
  const brokenMemory = brokenServices.get('memory')
  const brokenWorkspace = join(root, 'ws-broken')
  mkdirSync(brokenWorkspace, { recursive: true })
  const failed = brokenMemory.exportMetrics(brokenWorkspace)
  assert.equal(failed.ok, false)
  assert.equal(typeof failed.error, 'string')
  const store = brokenMemory.storeFor(brokenWorkspace)
  store.insertEntry({ kind: 'fact', title: 'после ошибки', text: 'ход жив', status: 'draft', author: 'model' })
  assert.equal(store.countEntries(), 1)
})

test('apply: изменение shared не подменяет local и сохраняет scope shared', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-metrics-shared-change-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'ws')
  mkdirSync(workspace, { recursive: true })
  const file = join(root, 'metrics.json')
  const services = new Map()
  const cleanups = []
  const ctx = {
    provide(name, value) { services.set(name, value); return () => services.delete(name) },
    logger: { debug() {}, info() {}, warn() {} },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanups.push(dispose) },
  }
  t.after(() => { for (const dispose of cleanups) dispose() })

  apply(ctx, {
    db_path: root,
    shared: { enabled: true },
    metrics_export: { enabled: true, path: file, interval_ms: 60_000, max_age_days: 1 },
  })
  const memory = services.get('memory')
  const local = memory.storeFor(workspace)
  local.insertEntry({ kind: 'fact', title: 'local', text: 'локальный', status: 'verified', author: 'human', sourcePath: 'docs/local.md' })
  const shared = memory.sharedStoreFor(workspace)
  shared.insertEntry({ kind: 'fact', title: 'shared', text: 'общий', status: 'verified', author: 'reviewer', sourcePath: 'docs/shared.md' })

  // Дебаунс после onChange shared (DEFAULT_DEBOUNCE_MS = 500).
  await sleep(650)
  assert.ok(existsSync(file), 'onChange shared не обновил файл')
  const payload = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(payload.namespaces.map((row) => row.scope), ['local', 'shared'])
  const localRow = payload.namespaces.find((row) => row.scope === 'local')
  const sharedRow = payload.namespaces.find((row) => row.scope === 'shared')
  assert.equal(localRow.entries, 1)
  assert.equal(localRow.by_source['docs/local.md'], 1)
  assert.equal(sharedRow.entries, 1)
  assert.equal(sharedRow.by_source['docs/shared.md'], 1)
})
