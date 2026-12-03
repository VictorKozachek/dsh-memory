/**
 * Квота memory_write 200/24ч (задача 066).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { memoryStats } from '../lib/metrics.js'
import { QUOTA_CODE, quotaStatus } from '../lib/quota.js'
import { openStore } from '../lib/store.js'
import { verifyMemory } from '../lib/verify.js'
import { writeMemory } from '../lib/write.js'

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0)

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-quota-'))
  const store = openStore({ dbPath: dir, namespace: 'demo', now: () => NOW })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  return { dir, store }
}

function write(store, index, now = NOW, options = {}) {
  return writeMemory(store, {
    kind: 'fact',
    title: `Запись ${index}`,
    text: `текст ${index}`,
    sources: [{ ref: `task/${index}` }],
    author: 'session-1',
  }, { now: () => now, ...options })
}

test('199/200 проходят, 201-я → memory/quota-exceeded, строки нет', (t) => {
  const { store } = setup(t)
  for (let index = 0; index < 200; index += 1) write(store, index)
  assert.equal(store.countEntries(), 200)
  assert.throws(() => write(store, 201), (error) => {
    assert.equal(error.code, QUOTA_CODE)
    assert.equal(error.limit, 200)
    assert.equal(error.remaining, 0)
    assert.ok(Number.isFinite(error.resetAt))
    return true
  })
  assert.equal(store.countEntries(), 200)
  const stats = memoryStats(store, { now: NOW })
  assert.equal(stats.writes_24h, 200)
  assert.equal(stats.quota_limit, 200)
  assert.equal(stats.quota_remaining, 0)
  assert.ok(store.listMetrics({ event: 'write_quota_exceeded' }).length >= 1)
})

test('update/dedup/verify/search не расходуют квоту', (t) => {
  const { store } = setup(t)
  const first = write(store, 1)
  write(store, 1) // dedup
  verifyMemory(store, { id: first.id, verified_by: 'reviewer:1' })
  assert.equal(quotaStatus(store, { limit: 200, now: NOW }).writes_24h, 1)
})

test('скользящее окно 24ч и restart', (t) => {
  const { dir, store } = setup(t)
  for (let index = 0; index < 200; index += 1) write(store, index, NOW - 25 * 60 * 60 * 1_000)
  assert.equal(quotaStatus(store, { limit: 200, now: NOW }).writes_24h, 0)
  write(store, 300, NOW)
  store.close()
  const reopened = openStore({ dbPath: dir, namespace: 'demo', now: () => NOW })
  t.after(() => reopened.close())
  assert.equal(quotaStatus(reopened, { limit: 200, now: NOW }).writes_24h, 1)
})

test('две store на одной БД видят общий счёт', (t) => {
  const { dir, store } = setup(t)
  const second = openStore({ dbPath: dir, namespace: 'demo', now: () => NOW })
  t.after(() => second.close())
  for (let index = 0; index < 150; index += 1) write(store, index)
  for (let index = 150; index < 200; index += 1) write(second, index)
  assert.equal(quotaStatus(store, { limit: 200, now: NOW }).writes_24h, 200)
  assert.throws(() => write(second, 201), /memory\/quota-exceeded/u)
})

test('quotaKey workspace: лимиты независимы, metrics и cleanup', (t) => {
  const { store } = setup(t)
  const opts = { now: () => NOW, quotaLimit: 2 }
  write(store, 1, NOW, { ...opts, quotaKey: '/ws-a' })
  write(store, 2, NOW, { ...opts, quotaKey: '/ws-a' })
  write(store, 3, NOW, { ...opts, quotaKey: '/ws-b' })
  assert.throws(() => write(store, 4, NOW, { ...opts, quotaKey: '/ws-a' }), (error) => {
    assert.equal(error.code, QUOTA_CODE)
    const metric = store.listMetrics({ event: 'write_quota_exceeded' }).at(-1)
    assert.equal(metric.payload.remaining, 0)
    assert.ok(Number.isFinite(metric.payload.reset_at))
    assert.equal(metric.payload.key, '/ws-a')
    return true
  })
  assert.equal(quotaStatus(store, { limit: 2, key: '/ws-b', now: NOW }).writes_24h, 1)
  store.recordQuotaWrite('/ws-a', NOW - 25 * 60 * 60 * 1_000)
  assert.equal(quotaStatus(store, { limit: 2, key: '/ws-a', now: NOW }).writes_24h, 2)
})
