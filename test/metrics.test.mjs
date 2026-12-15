/**
 * Тесты `memory.stats` и событий `metrics`: search/write/verify пишутся в
 * таблицу `metrics`, hit-rate и оценка сэкономленных токенов считаются по
 * событиям, пустая база и битые события не роняют статистику.
 *
 * Запуск: `npm test` (это `node --test`).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  METRIC_EVENTS,
  memoryStats,
  queryHash,
  recordAbMetric,
  recordDispatchMetric,
  recordRouteMetric,
  recordSearchMetric,
  estimateSavedTokens,
} from '../lib/metrics.js'
import { searchMemory } from '../lib/search.js'
import { openStore } from '../lib/store.js'
import { verifyMemory } from '../lib/verify.js'
import { writeMemory } from '../lib/write.js'

const DAY = 24 * 60 * 60 * 1_000
const NOW = Date.UTC(2026, 10, 9, 12, 0, 0)

/** Открыть хранилище на временном каталоге; закрывается после теста. */
function tempStore(t, namespace = 'demo') {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-metrics-'))
  const store = openStore({ dbPath: dir, namespace, now: () => NOW })
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return store
}

/** События типа `event` из metrics. */
function events(store, event) {
  return store.listMetrics({ event })
}

test('queryHash нормализует запрос и не пишет сам текст', () => {
  assert.equal(queryHash('  DSH-Memory   '), queryHash('dsh-memory'))
  assert.notEqual(queryHash('память'), queryHash('память проекта'))
  assert.match(queryHash('память'), /^[0-9a-f]{64}$/)
})

test('recordSearchMetric пишет query_hash, hits, latency_ms и tokens_saved', (t) => {
  const store = tempStore(t)
  recordSearchMetric(store, { query: 'Память', hits: 2, latencyMs: 3.5, tokensSaved: 120 })

  const [metric] = events(store, 'search')
  assert.equal(metric.event, 'search')
  assert.equal(metric.ts, NOW)
  assert.equal(metric.payload.query_hash, queryHash('память'))
  assert.equal(metric.payload.hits, 2)
  assert.equal(metric.payload.latency_ms, 3.5)
  assert.equal(metric.payload.tokens_saved, 120)
  // Полный текст запроса в metrics не попадает.
  assert.ok(!JSON.stringify(metric.payload).includes('Память'))
})

test('memory.write и memory.verify пишут события write и verify', (t) => {
  const store = tempStore(t)
  const input = {
    kind: 'fact',
    title: 'Метрика',
    text: 'событие записи',
    sources: [{ path: 'docs/a.md' }],
  }

  const written = writeMemory(store, input, { now: () => NOW })
  const [firstWrite] = events(store, 'write')
  assert.equal(firstWrite.payload.kind, 'fact')
  assert.equal(firstWrite.payload.status, 'draft')
  assert.equal(firstWrite.payload.deduped, false)
  assert.equal(firstWrite.payload.sources_count, 1)

  // Дубль по hash — отдельное событие с deduped: true.
  writeMemory(store, input, { now: () => NOW + 1_000 })
  const writes = events(store, 'write')
  assert.equal(writes.length, 2)
  assert.equal(writes[1].payload.deduped, true)

  verifyMemory(store, { id: written.id, verified_by: 'tester' }, { now: () => NOW + 2 * DAY })
  const [verify] = events(store, 'verify')
  assert.equal(verify.payload.id, written.id)
  assert.equal(verify.payload.verified_by, 'tester')
  assert.equal(verify.payload.days_since_created, 2)
})

test('memory.search пишет событие search с числом попаданий и экономией', (t) => {
  const store = tempStore(t)
  store.insertEntry({
    kind: 'fact',
    title: 'Память',
    text: 'память проекта на SQLite',
    status: 'verified',
    confidence: 1,
    createdAt: NOW,
    updatedAt: NOW,
  })

  const results = searchMemory(store, { query: 'память' }, { now: () => NOW })
  assert.equal(results.length, 1)

  const [metric] = events(store, 'search')
  assert.equal(metric.payload.query_hash, queryHash('память'))
  assert.equal(metric.payload.hits, 1)
  assert.ok(metric.payload.latency_ms >= 0)
  assert.equal(metric.payload.tokens_saved, estimateSavedTokens(results))
  assert.ok(metric.payload.tokens_saved > 0)

  // Поиск без попаданий — событие с hits: 0 и нулевой экономией.
  searchMemory(store, { query: 'нет-такого-слова' }, { now: () => NOW })
  const searches = events(store, 'search')
  assert.equal(searches.length, 2)
  assert.equal(searches[1].payload.hits, 0)
  assert.equal(searches[1].payload.tokens_saved, 0)
})

test('stats на пустой базе — нули, без NaN и исключений', (t) => {
  const store = tempStore(t)
  const stats = memoryStats(store)
  assert.ok(stats.db_bytes > 0, 'размер БД должен быть виден')
  assert.deepEqual({ ...stats, db_bytes: 0 }, {
    entries: 0,
    archived: 0,
    by_status: { draft: 0, verified: 0, stale: 0 },
    by_author: {},
    by_namespace: { demo: 0 },
    by_source: {},
    class_counts: {},
    indexer_chunks: 0,
    knowledge_entries: 0,
    knowledge_verified: 0,
    knowledge_draft: 0,
    drafts_aged: 0,
    writes_24h: 0,
    quota_limit: 200,
    quota_remaining: 200,
    quota_reset_at: stats.quota_reset_at,
    namespace: 'demo',
    db_bytes: 0,
    hit_rate: 0,
    search_count: 0,
    search_hits: 0,
    avg_search_ms: null,
    p50_search_ms: null,
    p95_search_ms: null,
    top_misses: [],
    injected_tokens: 0,
    by_source_tokens: {},
    saved_route_tokens: 0,
    saved_retrieval_tokens: 0,
    saved_basis: 'none',
    net_tokens: 0,
    tokens_saved_estimate: 0,
    dispatch: {
      count: 0,
      fallback_rate: 0,
      p50_ms: null,
      p95_ms: null,
      by_role: {},
    },
    economy: {
      turns: 0,
      cloud_calls: 0,
      cloud_calls_avoided: 0,
      local_l2_share: 0,
      l1_answer_share: 0,
      local_l2_turns: 0,
      l1_answer_turns: 0,
      cloud_tokens_in: 0,
      cloud_tokens_out: 0,
      cloud_tokens: 0,
      cost_usd: 0,
      cost_per_query: 0,
      budget_exhausted: 0,
      budget_degraded: 0,
    },
    consolidation: { auto_verified: 0, trusted: 0, draft: 0, rejected: 0, demoted: 0, by_rule: {} },
  })
})

test('stats считает записи и статусы', (t) => {
  const store = tempStore(t)
  const add = (status) => store.insertEntry({
    kind: 'fact',
    title: `Запись ${status} ${Math.random()}`,
    text: 'текст',
    status,
    createdAt: NOW,
    updatedAt: NOW,
  })
  add('draft')
  add('draft')
  add('verified')
  add('stale')

  const stats = memoryStats(store)
  assert.equal(stats.entries, 4)
  assert.deepEqual(stats.by_status, { draft: 2, verified: 1, stale: 1 })
})

test('hit_rate считается по событиям search и округляется', (t) => {
  const store = tempStore(t)
  recordSearchMetric(store, { query: 'a', hits: 0, latencyMs: 1, tokensSaved: 0 })
  recordSearchMetric(store, { query: 'b', hits: 2, latencyMs: 1, tokensSaved: 100 })
  recordSearchMetric(store, { query: 'c', hits: 1, latencyMs: 1, tokensSaved: 50 })

  const stats = memoryStats(store)
  assert.equal(stats.hit_rate, 0.667)
  // L1/search-инъекции — расход, а не экономия (решение диспетчера по 011).
  assert.equal(stats.tokens_saved_estimate, 0)
  assert.equal(stats.injected_tokens, 0)
  assert.equal(stats.entries, 0)
})

test('stats: net_tokens, saved_basis и top_misses честные', (t) => {
  const store = tempStore(t)
  recordRouteMetric(store, { layer: 'L1', reason: 'inject', tokensSavedEstimate: 0, injectedTokens: 60 })
  recordRouteMetric(store, { layer: 'L2', reason: 'cheap', tokensSavedEstimate: 100, injectedTokens: 40 })
  recordAbMetric(store, { savedTokens: 300, tasks: 5, source: 'AIF-216' })
  recordSearchMetric(store, { query: 'промах', hits: 0, latencyMs: 10, tokensSaved: 200 })
  recordSearchMetric(store, { query: 'попадание', hits: 1, latencyMs: 30, tokensSaved: 200 })

  const stats = memoryStats(store)
  assert.equal(stats.injected_tokens, 100)
  assert.equal(stats.saved_route_tokens, 100)
  assert.equal(stats.saved_retrieval_tokens, 300)
  assert.equal(stats.saved_basis, 'ab')
  assert.equal(stats.net_tokens, 300)
  assert.equal(stats.avg_search_ms, 20)
  assert.equal(stats.search_count, 2)
  assert.equal(stats.search_hits, 1)
  assert.equal(stats.top_misses.length, 1)
  assert.equal(stats.top_misses[0].count, 1)
  assert.match(stats.top_misses[0].query_hash, /^[0-9a-f]{64}$/)
  // сниппеты (200+200) экономией не считаются
  assert.equal(stats.tokens_saved_estimate, 100)
})

test('stats: без A/B экономия только маршрутная, net может быть отрицательным', (t) => {
  const store = tempStore(t)
  recordRouteMetric(store, { layer: 'L2', reason: 'cheap', tokensSavedEstimate: 40, injectedTokens: 100 })
  const stats = memoryStats(store)
  assert.equal(stats.saved_route_tokens, 40)
  assert.equal(stats.saved_retrieval_tokens, 0)
  assert.equal(stats.saved_basis, 'route')
  assert.equal(stats.net_tokens, -60)
})

test('stats не падает на битых и старых событиях', (t) => {
  const store = tempStore(t)
  // Ручные/старые строки: payload не JSON, NULL и событие без tokens_saved.
  store.database.prepare('INSERT INTO metrics (ts, event, payload) VALUES (?, ?, ?)').run(NOW, 'search', 'not json')
  store.database.prepare('INSERT INTO metrics (ts, event, payload) VALUES (?, ?, ?)').run(NOW, 'search', null)
  recordSearchMetric(store, { query: 'битое', hits: 1, latencyMs: 0 })

  const stats = memoryStats(store)
  assert.equal(stats.hit_rate, 0.333)
  assert.equal(stats.tokens_saved_estimate, 0)
  assert.equal(stats.injected_tokens, 0)
})

test('recordDispatchMetric: без текста запроса, роли/длительности/fallback', (t) => {
  const store = tempStore(t)
  const payload = recordDispatchMetric(store, {
    subtopics: 2,
    roles: ['developer', 'reviewer', 'developer'],
    durationsMs: { developer: 12.4, reviewer: 30, broken: 'x' },
    strategy: 'vote',
    fallback: true,
    reason: 'роли не ответили (1)',
    latencyMs: 42.6,
  })
  assert.deepEqual(payload.roles, ['developer', 'reviewer'])
  assert.deepEqual(payload.durations_ms, { developer: 12, reviewer: 30 })
  assert.equal(payload.fallback, true)
  assert.equal(payload.latency_ms, 43)
  assert.ok(!JSON.stringify(payload).includes('query'))
  const [metric] = store.listMetrics({ event: 'dispatch' })
  assert.equal(metric.event, 'dispatch')
  assert.equal(metric.payload.subtopics, 2)
  assert.equal(metric.payload.strategy, 'vote')
})

test('stats: dispatch fallback rate и p50/p95 по ролям', (t) => {
  const store = tempStore(t)
  recordDispatchMetric(store, { subtopics: 1, roles: ['developer'], durationsMs: { developer: 10 }, fallback: false, latencyMs: 10 })
  recordDispatchMetric(store, { subtopics: 1, roles: ['developer'], durationsMs: { developer: 20 }, fallback: true, latencyMs: 30 })
  recordDispatchMetric(store, { subtopics: 1, roles: ['reviewer'], durationsMs: { reviewer: 40 }, fallback: true, latencyMs: 50 })

  const stats = memoryStats(store)
  assert.equal(stats.dispatch.count, 3)
  assert.equal(stats.dispatch.fallback_rate, 0.667)
  assert.equal(stats.dispatch.p50_ms, 30)
  assert.equal(stats.dispatch.p95_ms, 48)
  assert.deepEqual(stats.dispatch.by_role.developer, { count: 2, p50_ms: 15, p95_ms: 19.5 })
  assert.deepEqual(stats.dispatch.by_role.reviewer, { count: 1, p50_ms: 40, p95_ms: 40 })
})

test('METRIC_EVENTS перечисляет события памяти', () => {
  for (const event of ['search', 'write', 'verify', 'route', 'dispatch', 'ab']) {
    assert.ok(METRIC_EVENTS.includes(event))
  }
})

test('search-событие несёт флаг injected', (t) => {
  const store = tempStore(t)
  recordSearchMetric(store, { query: 'память', hits: 1, latencyMs: 1, tokensSaved: 10, injected: true })

  const [metric] = store.listMetrics({ event: 'search' })
  assert.equal(metric.payload.injected, true)

  recordSearchMetric(store, { query: 'память', hits: 0, latencyMs: 1 })
  const metrics = store.listMetrics({ event: 'search' })
  assert.equal(metrics[1].payload.injected, false)
})

test('stats разделяет indexer_chunks и knowledge_verified, drafts_aged', (t) => {
  const store = tempStore(t)
  store.insertEntry({ kind: 'doc', title: 'Чанк', text: 'чанк', status: 'verified', author: 'indexer' })
  store.insertEntry({ kind: 'fact', title: 'Знание', text: 'знание', status: 'verified', author: 'session-1' })
  store.insertEntry({ kind: 'answer', title: 'Черновик', text: 'черновик', status: 'draft', author: 'cascade:L3', createdAt: NOW - 10 * 24 * 60 * 60 * 1_000 })
  const stats = memoryStats(store, { now: NOW })
  assert.equal(stats.indexer_chunks, 1)
  assert.equal(stats.knowledge_entries, 2)
  assert.equal(stats.knowledge_verified, 1)
  assert.equal(stats.knowledge_draft, 1)
  assert.equal(stats.drafts_aged, 1)
  assert.equal(stats.by_status.verified, 2)
})

test('stats contract: by_source counts, (none), dedup не удваивает', (t) => {
  const store = tempStore(t)
  store.insertEntry({ kind: 'doc', title: 'chunk1', text: 'a', status: 'verified', author: 'indexer', sourcePath: 'docs/a.md' })
  store.insertEntry({ kind: 'doc', title: 'chunk2', text: 'b', status: 'verified', author: 'indexer', sourcePath: 'docs/a.md' })
  store.insertEntry({ kind: 'fact', title: 'manual', text: 'c', status: 'draft', author: 'session-1', sourcePath: 'docs/b.md' })
  store.insertEntry({ kind: 'fact', title: 'nosource', text: 'd', status: 'draft', author: 'session-1' })
  writeMemory(store, { kind: 'fact', title: 'manual2', text: 'e', sources: [{ path: 'docs/e.md' }], author: 'session-1' })
  writeMemory(store, { kind: 'fact', title: 'manual2', text: 'e', sources: [{ path: 'docs/e.md' }], author: 'session-1' })
  writeMemory(store, { kind: 'answer', title: 'cascade', text: 'f', sources: [{ path: 'docs/c.md' }], author: 'cascade:L3' })
  writeMemory(store, { kind: 'answer', title: 'cascade-ref', text: 'g', sources: [{ ref: 'cascade:L3' }], author: 'cascade:L3' })
  store.insertEntry({ kind: 'fact', title: 'stale', text: 'h', status: 'stale', author: 'session-1', sourcePath: 'docs/a.md' })
  const first = memoryStats(store)
  assert.equal(first.by_source['docs/a.md'], 2)
  assert.equal(first.by_source['docs/b.md'], 1)
  assert.equal(first.by_source['docs/e.md'], 1, 'manual + повторный write (dedup) считаются одной записью')
  assert.equal(first.by_source['docs/c.md'], 1)
  assert.equal(first.by_source['(none)'], 2, 'manual nosource + cascade ref-only')
  assert.equal(first.by_namespace.demo, 7, 'stale не входит в by_namespace')
  assert.ok(first.injected_tokens !== undefined)
  assert.ok(first.by_status.verified >= 2)
  assert.deepEqual(Object.keys(first).sort(), [
    'archived', 'avg_search_ms', 'by_author', 'by_namespace', 'by_source', 'by_source_tokens', 'by_status', 'class_counts', 'consolidation', 'db_bytes',
    'dispatch', 'drafts_aged', 'economy', 'entries', 'hit_rate', 'indexer_chunks', 'injected_tokens', 'knowledge_draft',
    'knowledge_entries', 'knowledge_verified', 'namespace', 'net_tokens', 'p50_search_ms', 'p95_search_ms',
    'quota_limit', 'quota_remaining', 'quota_reset_at', 'saved_basis', 'saved_retrieval_tokens', 'saved_route_tokens',
    'search_count', 'search_hits', 'tokens_saved_estimate', 'top_misses', 'writes_24h',
  ])
})
