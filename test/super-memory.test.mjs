/**
 * Тесты 084 (super memory, local-first): облачный бюджет, классификация
 * провайдеров и сводка экономии по namespace (тенанту).
 *
 * Запуск: `npm test` (это `node --test`).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  CLOUD_BUDGET_DEFAULTS,
  cloudBudgetStatus,
  economySummary,
  isLocalProvider,
  recordEconomyMetric,
  resolveCloudBudget,
} from '../lib/cloud-budget.js'
import { openStore } from '../lib/store.js'

/** Открыть временное хранилище. */
function tempStore(t, namespace = 'demo') {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-084-'))
  const store = openStore({ dbPath: dir, namespace })
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return store
}

test('resolveCloudBudget: дефолты и валидные поля, выключено по умолчанию', () => {
  const defaults = resolveCloudBudget({})
  assert.equal(defaults.enabled, false, 'бюджет не ломает поведение без явного включения')
  assert.equal(defaults.max_calls, CLOUD_BUDGET_DEFAULTS.max_calls)
  assert.ok(defaults.local_providers.includes('ollama'))
  const custom = resolveCloudBudget({ cloud_budget: { enabled: true, max_calls: 7, window_ms: 1000, local_providers: ['ollama'], l3_cloud: false, price_in_per_1k: 0.1, price_out_per_1k: 0.2, exhausted_message: 'лимит' } })
  assert.equal(custom.enabled, true)
  assert.equal(custom.max_calls, 7)
  assert.equal(custom.window_ms, 1000)
  assert.deepEqual(custom.local_providers, ['ollama'])
  assert.equal(custom.l3_cloud, false)
  assert.equal(custom.price_in_per_1k, 0.1)
  assert.equal(custom.price_out_per_1k, 0.2)
  assert.equal(custom.exhausted_message, 'лимит')
})

test('isLocalProvider: local-*/ollama — локальные, deepseek-official — облако', () => {
  assert.equal(isLocalProvider('ollama'), true)
  assert.equal(isLocalProvider('Ollama'), true)
  assert.equal(isLocalProvider('local-onnx'), true)
  assert.equal(isLocalProvider('llm-local'), true)
  assert.equal(isLocalProvider('deepseek-official'), false)
  assert.equal(isLocalProvider(''), false)
  assert.equal(isLocalProvider('deepseek-official', ['ollama']), false)
})

test('cloudBudgetStatus: считает cloud_calls по namespace за окно (тенанты изолированы)', (t) => {
  const store = tempStore(t)
  const now = 10_000_000
  recordEconomyMetric(store, { namespace: 'tenant-a', cloud_calls: 2 })
  recordEconomyMetric(store, { namespace: 'tenant-a', cloud_calls: 0 })
  recordEconomyMetric(store, { namespace: 'tenant-b', cloud_calls: 5 })
  // Событие вне окна (записано «в прошлом» явным ts).
  store.recordMetric('economy', { namespace: 'tenant-a', cloud_calls: 10 }, now - 100_000)

  // 084 (ревью): окно фильтруется в SQL (listMetrics.since), не в JS.
  const windowed = store.listMetrics({ event: 'economy', since: now - 60_000 })
  assert.equal(windowed.length, 3, 'внеоконное событие отсечено в SQL')
  assert.ok(windowed.every((row) => row.ts >= now - 60_000))
  const a = cloudBudgetStatus(store, { namespace: 'tenant-a', now, max_calls: 3, window_ms: 60_000 })
  assert.equal(a.used, 2, 'старое событие вне окна не считается')
  assert.equal(a.remaining, 1)
  assert.equal(a.exhausted, false)
  const b = cloudBudgetStatus(store, { namespace: 'tenant-b', now, max_calls: 3, window_ms: 60_000 })
  assert.equal(b.used, 5)
  assert.equal(b.exhausted, true, 'бюджет тенанта B исчерпан и не зависит от A')
  const c = cloudBudgetStatus(store, { namespace: 'tenant-c', now, max_calls: 3, window_ms: 60_000 })
  assert.equal(c.used, 0, 'новый тенант начинает с нуля')
  assert.ok(a.reset_at > now)
})

test('economySummary: доли, avoided, cloud_tokens и cost_per_query по namespace', (t) => {
  const store = tempStore(t)
  // 4 хода: L1-ответ (avoided), локальный L2-ответ (avoided), облачный L2 (1 вызов),
  // L3 fallback (1 вызов).
  recordEconomyMetric(store, { namespace: 'demo', layer: 'L1', l1_answer: true, cloud_calls_avoided: true })
  recordEconomyMetric(store, { namespace: 'demo', layer: 'L2', local_l2: true, cloud_calls_avoided: true })
  recordEconomyMetric(store, { namespace: 'demo', layer: 'L2', cloud_calls: 1, cloud_tokens_in: 100, cloud_tokens_out: 20, cost_usd: 0.02 })
  recordEconomyMetric(store, { namespace: 'demo', layer: 'L3', cloud_calls: 1, cloud_tokens_in: 200, cost_usd: 0.03 })
  recordEconomyMetric(store, { namespace: 'other', layer: 'L3', cloud_calls: 9 })

  const summary = economySummary(store, { namespace: 'demo' })
  assert.equal(summary.turns, 4)
  assert.equal(summary.cloud_calls, 2)
  assert.equal(summary.cloud_calls_avoided, 2)
  assert.equal(summary.local_l2_turns, 1)
  assert.equal(summary.local_l2_share, 0.25)
  assert.equal(summary.l1_answer_turns, 1)
  assert.equal(summary.l1_answer_share, 0.25)
  assert.equal(summary.cloud_tokens_in, 300)
  assert.equal(summary.cloud_tokens_out, 20)
  assert.equal(summary.cloud_tokens, 320)
  assert.equal(summary.cost_usd, 0.05)
  assert.equal(summary.cost_per_query, 0.0125)
  assert.equal(summary.budget_exhausted, 0)
})

test('economySummary: пустая база — нули (без NaN)', (t) => {
  const store = tempStore(t)
  const summary = economySummary(store)
  assert.equal(summary.turns, 0)
  assert.equal(summary.cloud_calls, 0)
  assert.equal(summary.local_l2_share, 0)
  assert.equal(summary.cost_per_query, 0)
})
