/**
 * Тест CLI сравнения двух сессий inject on/off (задача 042).
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('inject-session-compare агрегирует input/read/grep/saved и валидирует вопросы', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-inject-compare-'))
  const onFile = join(dir, 'on.json')
  const offFile = join(dir, 'off.json')
  writeFileSync(onFile, JSON.stringify({ turns: [
    { question: 'q1', input_tokens: 100, read_calls: 1, grep_calls: 0, tokens_saved_estimate: 30 },
    { question: 'q2', input_tokens: 50, read_calls: 0, grep_calls: 1, tokens_saved_estimate: 0 },
  ] }))
  writeFileSync(offFile, JSON.stringify({ turns: [
    { question: 'q1', input_tokens: 140, read_calls: 2, grep_calls: 1, tokens_saved_estimate: 0 },
    { question: 'q2', input_tokens: 70, read_calls: 1, grep_calls: 2, tokens_saved_estimate: 0 },
  ] }))
  const script = new URL('../scripts/inject-session-compare.mjs', import.meta.url)
  const output = execFileSync(process.execPath, [script.pathname, '--on', onFile, '--off', offFile], { encoding: 'utf8' })
  assert.match(output, /Входные токены \| 150 \| 210 \| -60/u)
  assert.match(output, /read-вызовы \| 1 \| 3 \| -2/u)
  assert.match(output, /grep-вызовы \| 1 \| 3 \| -2/u)
  assert.match(output, /tokens_saved_estimate \| 30 \| 0 \| 30/u)

  writeFileSync(offFile, JSON.stringify({ turns: [{ question: 'другой', input_tokens: 1 }] }))
  assert.throws(() => execFileSync(process.execPath, [script.pathname, '--on', onFile, '--off', offFile], { encoding: 'utf8', stdio: 'pipe' }), /Command failed/u)
  rmSync(dir, { recursive: true, force: true })
})
