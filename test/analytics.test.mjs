/**
 * Тесты /analytics (задача 046): парсер периода, отчёт по сессии, usage,
 * инъекции/дедуп, пустая сессия и регистрация команды.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { ANALYTICS_USAGE, analyticsCommand, buildAnalytics, parseAnalyticsPeriod } from '../lib/analytics.js'
import * as plugin from '../lib/index.js'

const T1 = new Date(2026, 10, 18, 10, 0, 0).getTime()
const T2 = new Date(2026, 10, 19, 12, 0, 0).getTime()

/** Сессия с events. */
function session(events) {
  return { header: { id: 's1', cwd: '/tmp' }, events }
}

/** Synthetic event. */
const assistant = (ts, usage, model = 'deepseek-flash') => ({
  type: 'assistant/message',
  ts,
  data: { model, usage, content: [{ type: 'text', text: 'ok' }] },
})

test('parseAnalyticsPeriod: даты, диапазон, datetime и ошибки', () => {
  assert.deepEqual(parseAnalyticsPeriod(''), { from: null, to: null, error: null })
  const one = parseAnalyticsPeriod('2026-11-19')
  assert.equal(new Date(one.from).getDate(), 19)
  assert.equal(new Date(one.to).getHours(), 23)
  const two = parseAnalyticsPeriod('2026-11-18 2026-11-19')
  assert.equal(new Date(two.from).getDate(), 18)
  assert.equal(new Date(two.to).getDate(), 19)
  const exact = parseAnalyticsPeriod('2026-11-18T10:00 2026-11-19T18:30')
  assert.equal(new Date(exact.from).getHours(), 10)
  assert.equal(new Date(exact.to).getMinutes(), 30)
  assert.equal(parseAnalyticsPeriod('2026-13-40').error, ANALYTICS_USAGE)
  assert.equal(parseAnalyticsPeriod('2026-11-19 2026-11-18').error, ANALYTICS_USAGE)
  assert.equal(parseAnalyticsPeriod('a b c').error, ANALYTICS_USAGE)
})

test('buildAnalytics: usage, инъекции, tools, модели и период', () => {
  const events = [
    { type: 'turn/start', ts: T1, data: { turn: 1 } },
    assistant(T1 + 1, { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 1, totalTokens: 126 }),
    { type: 'user/message', ts: T1 + 2, data: { role: 'user', content: [{ type: 'text', text: '[memory] title — snippet' }], source: { kind: 'plugin:dsh-memory' } } },
    { type: 'tool/call', ts: T1 + 3, data: { name: 'read' } },
    { type: 'tool/call', ts: T1 + 4, data: { name: 'bash' } },
    { type: 'turn/start', ts: T2, data: { turn: 2 } },
    assistant(T2 + 1, { input: 50, output: 10, cache_read: 2, cache_write: 0, total: 62 }, 'deepseek-pro'),
  ]
  const report = buildAnalytics(session(events), '', { metrics: [{ event: 'search', payload: { deduped: true } }] })
  assert.equal(report.data.turns, 2)
  assert.equal(report.data.modelCalls, 2)
  assert.equal(report.data.usage.input, 150)
  assert.equal(report.data.usage.cacheRead, 7)
  assert.equal(report.data.injections, 1)
  assert.ok(report.data.injectedTokens > 0)
  assert.equal(report.data.deduped, 1)
  assert.equal(report.data.tools.read, 1)
  assert.equal(report.data.tools.bash, 1)
  assert.equal(report.data.models.length, 2)
  assert.match(report.text, /Память: инъекций 1/u)

  const onlyFirst = buildAnalytics(session(events), '2026-11-18')
  assert.equal(onlyFirst.data.turns, 1)
  assert.equal(onlyFirst.data.usage.input, 100)
})

test('buildAnalytics: пустая сессия и нет usage не бросают', () => {
  const empty = buildAnalytics(session([]))
  assert.equal(empty.data.turns, 0)
  assert.equal(empty.data.usage.total, 0)
  assert.match(empty.text, /usage: нет данных/u)
  const noUsage = buildAnalytics(session([{ type: 'assistant/message', ts: T1, data: { model: 'm' } }]))
  assert.equal(noUsage.data.usage.total, 0)
  assert.equal(noUsage.data.modelCalls, 1)
})

test('analyticsCommand: handler не бросает и отдаёт текст', async () => {
  const text = await analyticsCommand({ invocation: { agent: { session: session([]) } }, rawInput: '' })
  assert.match(text, /Analytics сессии/u)
  const bad = await analyticsCommand({ invocation: { agent: { session: session([]) } }, rawInput: 'bad' })
  assert.equal(bad, ANALYTICS_USAGE)
})

test('apply регистрирует /analytics, если ctx.commands доступен; handler отдаёт CommandResult', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-analytics-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const registered = []
  const ctx = {
    on: () => {},
    effect: () => () => {},
    provide: () => {},
    commands: { register(command) { registered.push(command); return () => {} } },
    logger: { debug: () => {}, info: () => {}, warn: () => {} },
  }
  plugin.apply(ctx, { db_path: dir, namespace: 'demo' })
  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, 'analytics')
  assert.equal(typeof registered[0].handler, 'function')
  const result = await registered[0].handler({
    invocation: { agent: { session: session([]) } },
    rawInput: '',
  })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /Analytics сессии/u)
  const invalid = await registered[0].handler({ invocation: { agent: { session: session([]) } }, rawInput: 'bad' })
  assert.equal(invalid.kind, 'success')
  assert.equal(invalid.text, ANALYTICS_USAGE)

  const plain = { on: () => {}, effect: () => () => {}, provide: () => {}, logger: { debug: () => {}, info: () => {}, warn: () => {} } }
  assert.doesNotThrow(() => plugin.apply(plain, { db_path: dir, namespace: 'demo' }))
})

test('отчёт на 1000 событий укладывается в 100 мс', () => {
  const events = []
  for (let index = 0; index < 500; index += 1) {
    events.push(assistant(T1 + index, { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2 }))
    events.push({ type: 'tool/call', ts: T1 + index, data: { name: 'read' } })
  }
  const started = performance.now()
  const report = buildAnalytics(session(events))
  const elapsed = performance.now() - started
  assert.equal(report.data.modelCalls, 500)
  assert.ok(elapsed < 100, `analytics ${elapsed.toFixed(1)} мс`)
})

test('analytics читает ownEvents()/snapshotEvents(), а не только session.events', () => {
  const events = [assistant(T1, { inputTokens: 7, outputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 0, totalTokens: 11 })]
  const own = buildAnalytics({ header: { id: 'own' }, ownEvents: () => events })
  assert.equal(own.data.usage.input, 7)
  assert.equal(own.data.usage.total, 11)
  const snapshot = buildAnalytics({ header: { id: 'snap' }, snapshotEvents: () => ({ events }) })
  assert.equal(snapshot.data.usage.output, 3)
  const empty = buildAnalytics({ header: { id: 'empty' }, ownEvents: () => [] })
  assert.equal(empty.data.turns, 0)
  assert.match(empty.text, /usage: нет данных/u)
  const broken = buildAnalytics({ header: { id: 'broken' }, ownEvents: () => { throw new Error('closed') }, events })
  assert.equal(broken.data.usage.total, 11)
})

test('analytics понимает реальную форму assistant/message.data.message + usage', () => {
  const event = {
    type: 'assistant/message',
    time: T1,
    data: {
      turn: 4,
      message: { role: 'assistant', content: [{ type: 'tool-call', name: 'grep' }], source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' } },
      usage: { inputTokens: 9, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 0, totalTokens: 12 },
    },
  }
  const result = buildAnalytics({ header: { id: 'real' }, ownEvents: () => [event] })
  assert.equal(result.data.turns, 1)
  assert.equal(result.data.usage.total, 12)
  assert.equal(result.data.tools.grep, 1)
  assert.equal(result.data.models[0][0], 'deepseek-flash')
})

test('счётчики инструментов не удваиваются: content tool-call + tool/call = один', () => {
  const event = {
    type: 'assistant/message',
    time: T1,
    data: {
      turn: 1,
      message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read' }, { type: 'tool-call', id: 'c2', name: 'bash' }] },
      usage: { inputTokens: 1, totalTokens: 1 },
    },
  }
  const result = buildAnalytics({ header: { id: 'x' }, ownEvents: () => [event, { type: 'tool/call', time: T1, data: { name: 'read' } }, { type: 'tool/call', time: T1, data: { name: 'bash' } }] })
  assert.equal(result.data.tools.read, 1)
  assert.equal(result.data.tools.bash, 1)
  assert.equal(result.data.tools.read + result.data.tools.bash, 2)
})
