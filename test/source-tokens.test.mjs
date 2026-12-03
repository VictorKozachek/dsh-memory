/**
 * by_source_tokens и source-идентификаторы инъекции (задача 069).
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { buildMemoryBlock } from '../lib/inject.js'
import { registerMemoryInjection } from '../lib/hook.js'
import { memoryStats, recordRouteMetric } from '../lib/metrics.js'
import { openStore } from '../lib/store.js'
import { verifyMemory } from '../lib/verify.js'
import { writeMemory } from '../lib/write.js'

function temp(t) { const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-source-tokens-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir }

test('attribution 2 источников: сумма ≤ injected, by_source_tokens, без текстов', (t) => {
  const store = openStore({ dbPath: temp(t), namespace: 'demo' })
  t.after(() => store.close())
  const first = writeMemory(store, { kind: 'fact', title: 'Alpha memory', text: 'alpha project memory', sources: [{ path: 'docs/a.md' }] })
  const second = writeMemory(store, { kind: 'fact', title: 'Beta memory', text: 'beta project memory', sources: [{ path: 'docs/b.md' }] })
  verifyMemory(store, { id: first.id, verified_by: 'reviewer:1' })
  verifyMemory(store, { id: second.id, verified_by: 'reviewer:1' })
  const block = buildMemoryBlock(store, 'project memory', { env: {}, topK: 3, tokenBudget: 600 })
  assert.ok(block.sources.length >= 2)
  assert.deepEqual(new Set(block.sources.map((item) => item.source)), new Set(['docs/a.md', 'docs/b.md']))
  const attributed = block.sources.reduce((sum, item) => sum + item.tokens, 0)
  assert.ok(attributed <= block.tokens)
  assert.ok(block.sources.every((item) => item.entry_id !== null && item.hash !== undefined))
  const serialized = JSON.stringify(block.sources)
  assert.equal(serialized.includes('alpha project memory'), false, 'текст не должен попадать в payload')
  assert.equal(serialized.includes('Beta memory'), false)
  const search = store.listMetrics({ event: 'search' }).at(-1)
  assert.ok(Array.isArray(search.payload.sources))
  assert.equal(JSON.stringify(search.payload.sources).includes('alpha project memory'), false)
  assert.equal(JSON.stringify(search.payload.sources).includes('sk-'), false)

  const payload = recordRouteMetric(store, { layer: 'L1', reason: 'memory injection', tokensSavedEstimate: 0, injectedTokens: block.tokens, sources: block.sources })
  assert.ok(Array.isArray(payload.sources))
  const stats = memoryStats(store)
  assert.ok(stats.injected_tokens >= attributed)
  assert.equal(stats.by_source_tokens['docs/a.md'] > 0, true)
  assert.equal(stats.by_source_tokens['docs/b.md'] > 0, true)
  assert.ok(Object.values(stats.by_source_tokens).reduce((sum, value) => sum + value, 0) <= stats.injected_tokens)
})

test('(none) источник и отсутствие секретов в route payload', (t) => {
  const store = openStore({ dbPath: temp(t), namespace: 'demo' })
  t.after(() => store.close())
  const noSource = writeMemory(store, { kind: 'fact', title: 'No source memory', text: 'no source text' })
  verifyMemory(store, { id: noSource.id, verified_by: 'human' }, { requireSource: false })
  const block = buildMemoryBlock(store, 'no source', { env: {}, topK: 3 })
  assert.equal(block.sources[0].source, '(none)')
  const payload = recordRouteMetric(store, { layer: 'L1', reason: 'memory injection', tokensSavedEstimate: 0, injectedTokens: block.tokens, sources: block.sources })
  assert.equal(/sk-[A-Za-z0-9]{10,}/u.test(JSON.stringify(payload)), false)
  assert.equal(JSON.stringify(payload).includes('no source text'), false)
  const stats = memoryStats(store)
  assert.ok(stats.by_source_tokens['(none)'] > 0)
})


test('CLI metrics totals.by_source_tokens', (t) => {
  const dbDir = temp(t)
  const store = openStore({ dbPath: dbDir, namespace: 'demo' })
  store.recordMetric('route', { layer: 'L1', reason: 'memory injection', tokens_saved_estimate: 0, injected_tokens: 10, sources: [{ source: 'docs/a.md', tokens: 7 }, { source: '(none)', tokens: 3 }] })
  store.close()
  const stdout = execFileSync(process.execPath, [join(process.cwd(), 'bin/dsh-memory.js'), 'metrics', '--db-path', dbDir, '--json'], { encoding: 'utf8' })
  const payload = JSON.parse(stdout)
  assert.deepEqual(payload.totals.by_source_tokens, { 'docs/a.md': 7, '(none)': 3 })
})


test('hook L1 → route payload sources → memoryStats', async (t) => {
  const dbDir = temp(t)
  const store = openStore({ dbPath: dbDir, namespace: 'demo' })
  store.insertEntry({ kind: 'fact', title: 'Память проекта', text: 'память проекта — долговременное хранилище', status: 'verified', confidence: 1, sourcePath: 'docs/a.md' })
  store.close()
  const listeners = []
  const ctx = { on: (event, handler) => { listeners.push({ event, handler }); return () => {} }, effect: () => () => {}, get: () => undefined }
  const dispose = registerMemoryInjection(ctx, { config: { db_path: dbDir, namespace: 'demo', inject: { enabled: true, top_k: 3, token_budget: 600 }, search: { snippet_chars: 300 } }, env: {}, log: () => {} })
  t.after(() => dispose?.close?.())
  const payload = { agent: { session: { header: { cwd: dbDir }, events: [] } }, messages: [{ role: 'user', content: [{ type: 'text', text: 'память проекта' }], source: { kind: 'user' } }], turn: 1, step: 1, signal: { aborted: false } }
  const preStep = listeners.find((item) => item.event === 'agent/pre-step')
  await preStep.handler(payload, async () => ({ kind: 'enter', messages: [] }))
  const opened = openStore({ dbPath: dbDir, namespace: 'demo' })
  const routes = opened.listMetrics({ event: 'route' })
  assert.ok(routes.some((route) => route.payload.layer === 'L1' && Array.isArray(route.payload.sources) && route.payload.sources[0].source_path === 'docs/a.md'))
  const stats = memoryStats(opened)
  opened.close()
  assert.ok(Object.keys(stats.by_source_tokens).includes('docs/a.md'))
})
