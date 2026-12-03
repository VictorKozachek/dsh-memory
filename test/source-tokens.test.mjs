/**
 * by_source_tokens и source-идентификаторы инъекции (задача 069).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { buildMemoryBlock } from '../lib/inject.js'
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
