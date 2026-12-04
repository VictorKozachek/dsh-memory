/**
 * Тесты retrieval-замера 058: копия БД только на чтение, попадание по
 * source, стоимость промаха (полный источник + блок) и пропуск без источника.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { indexWorkspace } from '../lib/indexer.js'
import { openStore } from '../lib/store.js'

const CLI = new URL('../scripts/live-retrieval-058.mjs', import.meta.url).pathname

test('live-retrieval-058: hit, saved и промах без источника', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-live-retrieval-058-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'ws')
  const dbDir = join(root, 'db')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'README.md'), [
    '# Память проекта',
    '',
    ...Array.from({ length: 40 }, (_, index) => `Раздел ${index}: память проекта хранит проверенные факты и решения команды, а каскад L0 L1 L2 L3 вызывает основную модель только при промахе дешёвой сабмодели.`),
    '',
  ].join('\n'))

  const store = openStore({ dbPath: dbDir, namespace: 'dsh-memory' })
  indexWorkspace({ workspace, store })
  store.close()

  const questions = join(root, 'questions.json')
  writeFileSync(questions, JSON.stringify([
    { id: 'q1', query: 'Что хранит память проекта?', source: 'README.md' },
    { id: 'q2', query: 'Где лежит отсутствующий файл?', source: 'missing.md' },
  ]))

  const output = execFileSync(process.execPath, [CLI, '--db', dbDir, '--workspace', workspace, '--questions', questions, '--limit', '2', '--json'], { encoding: 'utf8' })
  const report = JSON.parse(output)

  assert.equal(report.count, 2)
  assert.equal(report.hits, 1)
  assert.equal(report.hit_rate, 0.5)
  assert.ok(report.tokens_before > 0)
  assert.ok(report.saved_tokens > 0, 'на попадании блок должен экономить токены')
  assert.ok(report.saved_pct > 0)

  const [hit, miss] = report.rows
  assert.equal(hit.relevant, true)
  assert.ok(hit.sources.includes('README.md'))
  assert.ok(hit.blockTokens > 0 && hit.blockTokens <= hit.baseline)
  assert.equal(hit.cost, hit.blockTokens)
  assert.equal(miss.relevant, false)
  assert.match(miss.error, /missing\.md/u)
  assert.equal(miss.cost, 0)
})
