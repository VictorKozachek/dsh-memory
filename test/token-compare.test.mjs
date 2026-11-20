/**
 * Тесты CLI token-compare (задача 045): zstd-фикстуры, usage, классификация
 * с/без инъекции, дельта, цены, битая строка и фильтры.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const CLI = new URL('../bin/token-compare.mjs', import.meta.url).pathname
const T1 = new Date(2026, 10, 19, 12, 0, 0).getTime()

/** Записать сессию и сжать zstd. */
function writeSession(root, workspace, name, events) {
  const dir = join(root, workspace, name)
  mkdirSync(dir, { recursive: true })
  const jsonl = [JSON.stringify({ type: 'session', version: 4, id: name, cwd: `/tmp/${workspace}` }), ...events.map((event) => JSON.stringify(event))].join('\n')
  const plain = join(dir, 'session.v4.jsonl')
  writeFileSync(plain, `${jsonl}\n`)
  const compressed = `${plain}.zstd`
  const result = spawnSync('zstd', ['-q', '-f', plain, '-o', compressed], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`zstd: ${result.stderr}`)
  return compressed
}

/** Assistant event real shape. */
function assistant(turn, usage, time = T1) {
  return { type: 'assistant/message', time, data: { turn, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, usage } }
}

test('token-compare: usage, классификация, дельта, цены и битая строка', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-token-compare-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeSession(root, 'ws-a', 's-with', [
    assistant(1, { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 1, totalTokens: 126 }),
    { type: 'user/message', time: T1, data: { role: 'user', content: [{ type: 'text', text: '[memory] x' }], source: { kind: 'plugin:dsh-memory' } } },
    { type: 'tool/call', time: T1, data: { name: 'read' } },
    assistant(2, { inputTokens: 50, outputTokens: 10, cacheReadTokens: 2, cacheWriteTokens: 0, totalTokens: 62 }, T1 + 1),
  ])
  writeSession(root, 'ws-b', 's-without', [
    assistant(1, { inputTokens: 200, outputTokens: 40, cacheReadTokens: 10, cacheWriteTokens: 0, totalTokens: 250 }),
    { type: 'tool/call', time: T1, data: { name: 'bash' } },
  ])
  // Битая строка не должна валить отчёт.
  const broken = join(root, 'ws-b', 's-without', 'session.v4.jsonl')
  writeFileSync(broken, `${execFileSync('zstd', ['-dc', `${broken}.zstd`], { encoding: 'utf8' })}\n{broken json\n`)
  execFileSync('zstd', ['-q', '-f', broken, '-o', `${broken}.zstd`])

  const prices = join(root, 'prices.json')
  writeFileSync(prices, JSON.stringify({ input: 1, output: 2, cacheRead: 0.5 }))

  const output = execFileSync(process.execPath, [CLI, '--sessions', root, '--prices', prices, '--json'], { encoding: 'utf8' })
  const parsed = JSON.parse(output)
  assert.equal(parsed.report.withMemory.sessions, 1)
  assert.equal(parsed.report.without.sessions, 1)
  assert.equal(parsed.report.withMemory.turns, 2)
  assert.equal(parsed.report.withMemory.usage.input, 150)
  assert.equal(parsed.report.withMemory.usage.total, 188)
  assert.equal(parsed.report.without.usage.total, 250)
  assert.ok(parsed.report.delta < 0)
  assert.ok(parsed.report.withMemory.cost > 0)
  assert.ok(parsed.report.withMemory.tools.read === 1)

  const markdown = execFileSync(process.execPath, [CLI, '--sessions', root], { encoding: 'utf8' })
  assert.match(markdown, /С памятью/u)
  assert.match(markdown, /43|1/u)
})

test('token-compare: исполняемый bin и --since/--workspace', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-token-compare-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const direct = execFileSync(CLI, ['--help'], { encoding: 'utf8' })
  assert.match(direct, /token-compare/u)
  writeSession(root, 'ws-a', 's1', [assistant(1, { inputTokens: 10, totalTokens: 10 }, T1)])
  writeSession(root, 'ws', 's0', [assistant(1, { inputTokens: 5, totalTokens: 5 }, T1)])
  writeSession(root, 'ws2', 's2', [assistant(1, { inputTokens: 20, totalTokens: 20 }, T1 - 48 * 60 * 60 * 1000)])
  const now = execFileSync(process.execPath, [CLI, '--sessions', root, '--since', '2026-11-19', '--json'], { encoding: 'utf8' })
  assert.equal(JSON.parse(now).report.withMemory.usage.total, 0)
  assert.equal(JSON.parse(now).report.without.usage.total, 15)
  const filtered = execFileSync(process.execPath, [CLI, '--sessions', root, '--workspace', '/tmp/ws2', '--json'], { encoding: 'utf8' })
  assert.equal(JSON.parse(filtered).report.without.sessions, 1)
  const exact = execFileSync(process.execPath, [CLI, '--sessions', root, '--workspace', '/tmp/ws', '--json'], { encoding: 'utf8' })
  assert.equal(JSON.parse(exact).report.withMemory.sessions + JSON.parse(exact).report.without.sessions, 1)

  const failed = spawnSync(process.execPath, [CLI, '--sessions', root], { encoding: 'utf8', env: { ...process.env, PATH: '/nonexistent' } })
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /zstd/u)
})
