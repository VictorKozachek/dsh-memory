/**
 * Тесты CLI A/B-приёмки 058: разбор логов сессий, инъекции, usage, ретраи,
 * ошибки, метрики живой БД и `--summary` без массива ходов.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { openStore } from '../lib/store.js'

const CLI = new URL('../scripts/live-ab-058.mjs', import.meta.url).pathname
const T = new Date(2026, 11, 4, 12, 0, 0).getTime()

/** Записать JSONL-сессию. */
function writeSession(file, { id, cwd, createdAt }, events) {
  mkdirSync(dirname(file), { recursive: true })
  const lines = [
    JSON.stringify({ type: 'session', version: 4, id, cwd, createdAt }),
    ...events.map((event) => JSON.stringify(event)),
  ]
  writeFileSync(file, `${lines.join('\n')}\n`)
}

/** Ход целиком: prompt, инъекция, usage, tool-вызовы, завершение. */
function turn({ prompt, injection = '', usage, tools = [], errors = 0, endReason = 'completed', start = T, end = T + 1_000 }) {
  const events = [
    { type: 'turn/start', time: start, data: { turn: 1 } },
  ]
  if (injection !== '') events.push({ type: 'user/message', time: start + 1, data: { source: { kind: 'plugin:dsh-memory' }, content: [{ text: injection }] } })
  events.push({ type: 'user/message', time: start + 2, data: { source: { kind: 'user' }, content: [{ text: prompt }] } })
  events.push({ type: 'assistant/message', time: start + 3, data: { turn: 1, usage } })
  for (const name of tools) events.push({ type: 'tool/call', time: start + 4, data: { name, arguments: { path: 'a' } } })
  if (errors > 0) events.push({ type: 'tool/result', time: start + 5, data: { isError: true } })
  events.push({ type: 'turn/end', time: end, data: { reason: { kind: endReason } } })
  return events
}

test('live-ab-058: on/off, инъекция, ретраи, ошибки и metrics', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-live-ab-058-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'ws')
  const sessions = join(root, 'sessions')
  const dbDir = join(root, 'db')

  writeSession(join(sessions, 'ws-a', 's-on', 'session.v4.jsonl'), { id: 's-on', cwd: workspace, createdAt: 100 }, turn({
    prompt: 'Q',
    injection: 'm'.repeat(400), // 400 символов → 100 токенов по оценке chars/4
    usage: { inputTokens: 150, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 0, totalTokens: 220 },
    tools: ['read'],
    errors: 1,
  }))
  writeSession(join(sessions, 'ws-a', 's-off', 'session.v4.jsonl'), { id: 's-off', cwd: workspace, createdAt: 50 }, turn({
    prompt: 'Q',
    usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 0, totalTokens: 115 },
    tools: ['read', 'read'], // одинаковые tool+args → ретрай
  }))
  // Другой workspace не должен попасть в отчёт.
  writeSession(join(sessions, 'other', 's-other', 'session.v4.jsonl'), { id: 's-other', cwd: '/tmp/other', createdAt: 10 }, turn({
    prompt: 'Q',
    usage: { inputTokens: 1_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2_000 },
  }))
  // Битая строка не должна ронять отчёт.
  writeFileSync(join(sessions, 'ws-a', 'broken.jsonl'), '{not json\n')

  const store = openStore({ dbPath: dbDir, namespace: 'dsh-memory' })
  store.recordMetric('search', { query_hash: 'h1', hits: 2 }, T)
  store.recordMetric('search', { query_hash: 'h1', hits: 1 }, T + 1)
  store.recordMetric('search', { query_hash: 'h2', hits: 0 }, T + 2)
  store.recordMetric('route', { layer: 'L1', injected_tokens: 100, tokens_saved_estimate: 0 }, T + 3)
  store.recordMetric('route', { layer: 'L2', injected_tokens: 0, tokens_saved_estimate: 7 }, T + 4)
  store.recordMetric('ab', { saved_tokens: 50 }, T + 5)
  store.close()

  const dbFile = join(dbDir, 'dsh-memory.db')
  const output = execFileSync(process.execPath, [CLI, '--sessions', sessions, '--workspace', workspace, '--db', dbFile, '--question', 'Q', '--json'], { encoding: 'utf8' })
  const report = JSON.parse(output)

  assert.equal(report.session_count, 2, 'сессия чужого workspace не отфильтрована')
  assert.equal(report.metrics.searches, 3)
  assert.equal(report.metrics.searchHits, 2)
  assert.equal(report.metrics.hit_rate, 0.6667)
  assert.equal(report.metrics.repeated_search_events, 2)
  assert.equal(report.metrics.repeated_search_hits, 2)
  assert.equal(report.metrics.repeated_hit_rate, 1)
  assert.equal(report.metrics.injected_tokens, 100)
  assert.equal(report.metrics.saved_route_tokens, 7)
  assert.equal(report.metrics.saved_retrieval_tokens, 50)
  assert.equal(report.metrics.net_tokens, -43, 'net = saved_route + saved_retrieval - injected')
  assert.equal(report.turn_count, 2)
  assert.equal(report.injection_stats.turns_with_injection, 1)
  assert.equal(report.injection_stats.max_tokens_estimate, 100)

  assert.equal(report.cross_arm_prompts.length, 1)
  const group = report.cross_arm_prompts[0]
  assert.equal(group.prompt, 'Q')
  assert.equal(group.on.turns, 1)
  assert.equal(group.off.turns, 1)
  assert.equal(group.on.usage.total, 220)
  assert.equal(group.off.usage.total, 115)
  assert.equal(group.delta.total, 105)
  assert.equal(group.on.injectionTokens, 100)
  assert.equal(group.off.injectionTokens, 0)
  assert.equal(group.on.toolCalls, 1)
  assert.equal(group.off.toolCalls, 2)
  assert.equal(group.off.retries, 1, 'два одинаковых tool-вызова должны считаться ретраем')
  assert.equal(group.on.errors, 1)
  assert.equal(group.off.errors, 0)

  assert.equal(report.matched_prompt.on.usage.total, 220)
  assert.equal(report.turns.length, 2)

  // --summary не тащит все ходы, но агрегаты остаются.
  const summary = JSON.parse(execFileSync(process.execPath, [CLI, '--sessions', sessions, '--workspace', workspace, '--db', dbFile, '--question', 'Q', '--summary', '--json'], { encoding: 'utf8' }))
  assert.equal(summary.turns, undefined)
  assert.equal(summary.cross_arm_prompts.length, 1)
  assert.equal(summary.metrics.net_tokens, -43)
})
