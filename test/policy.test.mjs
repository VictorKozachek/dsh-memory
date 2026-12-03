/**
 * Тесты policy v1 и source-фильтра (задача 065).
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { indexWorkspace, walkMarkdown } from '../lib/indexer.js'
import { MemoryPolicyError, isExcludedPath, loadPolicy, matchPath, sourceNotCanonical } from '../lib/policy.js'
import { openStore } from '../lib/store.js'
import { writeMemory } from '../lib/write.js'

function temp(t, prefix = 'dsh-memory-policy-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('policy: default, base+workspace merge, invalid warns', (t) => {
  const home = temp(t)
  const workspace = temp(t)
  writeFileSync(join(home, 'memory-policy.json'), JSON.stringify({ version: 1, canonical: ['BASE.md'], exclude: ['base/**'], quota: { writes_per_day: 10 } }))
  writeFileSync(join(workspace, '.memory-policy.json'), JSON.stringify({ version: 1, canonical: ['WORK.md'], exclude: ['work/**'], quota: { writes_per_day: 5 } }))
  const loaded = loadPolicy(workspace, { dshHome: home })
  assert.equal(loaded.policy.quota.writes_per_day, 5)
  assert.ok(loaded.policy.canonical.includes('BASE.md'))
  assert.ok(loaded.policy.canonical.includes('WORK.md'))
  assert.ok(loaded.policy.exclude.includes('base/**'))
  assert.ok(loaded.policy.exclude.includes('work/**'))
  assert.equal(loaded.warnings.length, 0)

  writeFileSync(join(workspace, '.memory-policy.json'), '{ not json')
  const warnings = []
  const invalid = loadPolicy(workspace, { dshHome: home, warn: (message) => warnings.push(message) })
  assert.ok(warnings.some((message) => message.includes('policy')))
  assert.equal(invalid.policy.version, 1)
})

test('sourceNotCanonical: debug/exclude reject, canonical/backend pass', (t) => {
  const policy = loadPolicy(temp(t), { dshHome: temp(t) }).policy
  assert.equal(sourceNotCanonical(policy, '_tmp-k8s8/foo'), 'debug')
  assert.equal(sourceNotCanonical(policy, 'worktrees/1'), 'debug')
  assert.equal(sourceNotCanonical(policy, 'docs/guide.md'), 'excluded')
  assert.equal(sourceNotCanonical(policy, 'backend/x'), null)
  assert.equal(sourceNotCanonical(policy, 'docs/specs/a.md'), null)
  assert.equal(isExcludedPath(policy, 'docs/specs/a.md'), false)
  assert.equal(matchPath('docs/specs/a.md', 'docs/specs/**'), true)
})

test('memory_write: source_not_canonical для excluded/debug, backend pass', (t) => {
  const store = openStore({ dbPath: temp(t), namespace: 'demo' })
  t.after(() => store.close())
  const policy = loadPolicy(temp(t), { dshHome: temp(t) }).policy
  for (const source of ['_tmp-k8s8/foo.md', 'worktrees/1/a.md', 'docs/guide.md']) {
    assert.throws(() => writeMemory(store, { kind: 'fact', title: 'x', text: 'ok', sources: [{ path: source }] }, { policy }), (error) => {
      assert.ok(error instanceof MemoryPolicyError)
      assert.equal(error.code, 'source_not_canonical')
      assert.equal(error.sourcePath, source)
      return true
    })
  }
  assert.ok(writeMemory(store, { kind: 'fact', title: 'b', text: 'ok', sources: [{ path: 'backend/x.md' }] }, { policy }).id > 0)
  assert.ok(store.listMetrics({ event: 'write_blocked' }).some((row) => row.payload.reason === 'source_not_canonical'))
})

test('indexer применяет exclude/canonical', (t) => {
  const workspace = temp(t)
  mkdirSync(join(workspace, 'docs', 'specs'), { recursive: true })
  writeFileSync(join(workspace, 'docs', 'specs', 'a.md'), '# A\n\nspec')
  writeFileSync(join(workspace, 'docs', 'guide.md'), '# Guide\n\nguide')
  writeFileSync(join(workspace, 'AGENTS.md'), '# AGENTS\n\nagents')
  const store = openStore({ dbPath: temp(t), namespace: 'demo' })
  t.after(() => store.close())
  const policy = loadPolicy(workspace, { dshHome: temp(t) }).policy
  const summary = indexWorkspace({ workspace, store, policy, now: () => 1_000 })
  assert.ok(summary.indexed >= 2)
  const paths = store.database.prepare('SELECT DISTINCT source_path FROM entries ORDER BY source_path').all().map((row) => row.source_path)
  assert.ok(paths.includes('AGENTS.md'))
  assert.ok(paths.includes('docs/specs/a.md'))
  assert.equal(paths.includes('docs/guide.md'), false)
})

test('workspace merge сохраняет base quota/stale без default-сброса', (t) => {
  const home = temp(t)
  const workspace = temp(t)
  writeFileSync(join(home, 'memory-policy.json'), JSON.stringify({ version: 1, quota: { writes_per_day: 10 }, stale_after_days: { 'cards/*': 30 } }))
  writeFileSync(join(workspace, '.memory-policy.json'), JSON.stringify({ version: 1, canonical: ['WORK.md'] }))
  const loaded = loadPolicy(workspace, { dshHome: home })
  assert.equal(loaded.policy.quota.writes_per_day, 10)
  assert.equal(loaded.policy.stale_after_days['cards/*'], 30)
})

test('schema validation: неверные типы warn и не ломают base', (t) => {
  const home = temp(t)
  const workspace = temp(t)
  writeFileSync(join(workspace, '.memory-policy.json'), JSON.stringify({ version: 1, quota: { writes_per_day: 'x' }, stale_after_days: { 'cards/*': 'x' }, dedup: { enabled: 'yes' } }))
  const warnings = []
  const loaded = loadPolicy(workspace, { dshHome: home, warn: (message) => warnings.push(message) })
  assert.ok(warnings.some((message) => message.includes('quota.writes_per_day')))
  assert.ok(warnings.some((message) => message.includes('stale_after_days')))
  assert.ok(warnings.some((message) => message.includes('dedup.enabled')))
  assert.equal(loaded.policy.quota.writes_per_day, 200)
})

test('root .cache/.worktrees/worktrees и absolute path фильтруются', (t) => {
  const workspace = temp(t)
  writeFileSync(join(workspace, 'AGENTS.md'), '# A')
  writeFileSync(join(workspace, '.memory-policy.json'), JSON.stringify({ version: 1 }))
  const policy = loadPolicy(workspace, { dshHome: temp(t) }).policy
  for (const path of ['.cache/x', '.worktrees/x', 'worktrees/x', '_tmp-k8s8/x']) {
    assert.ok(sourceNotCanonical(policy, path) !== null, path)
  }
  assert.equal(sourceNotCanonical(policy, join(workspace, 'docs', 'guide.md'), { workspace }), 'excluded')
  assert.equal(sourceNotCanonical(policy, join(workspace, 'backend', 'x.md'), { workspace }), null)
})

test('все sources.path проверяются: canonical + excluded отклоняется', (t) => {
  const store = openStore({ dbPath: temp(t), namespace: 'demo' })
  t.after(() => store.close())
  const policy = loadPolicy(temp(t), { dshHome: temp(t) }).policy
  assert.throws(() => writeMemory(store, { kind: 'fact', title: 'x', text: 'ok', sources: [{ path: 'AGENTS.md' }, { path: '_tmp-k8s8/x' }] }, { policy }), (error) => error.code === 'source_not_canonical')
})

test('path traversal и Windows absolute нормализуются', (t) => {
  const workspace = temp(t)
  const policy = loadPolicy(workspace, { dshHome: temp(t) }).policy
  assert.equal(sourceNotCanonical(policy, 'docs/../docs/guide.md', { workspace }), 'excluded')
  assert.equal(sourceNotCanonical(policy, 'docs/../_tmp-k8s8/x', { workspace }), 'debug')
  assert.equal(sourceNotCanonical(policy, 'docs/../backend/x.md', { workspace }), null)
  assert.equal(sourceNotCanonical(policy, 'target/../target/x', { workspace }), 'excluded')
  assert.equal(sourceNotCanonical(policy, `${workspace}/docs/guide.md`, { workspace }), 'excluded')
  const winWorkspace = 'C:\\work\\memory'
  assert.equal(sourceNotCanonical(policy, 'C:\\work\\memory\\docs\\guide.md', { workspace: winWorkspace }), 'excluded')
})

test('default config индексирует docs, policy exclude docs — нет, мусор не индексируется', (t) => {
  const workspace = temp(t)
  for (const dir of ['docs', '.git', 'node_modules', 'worktrees']) mkdirSync(join(workspace, dir), { recursive: true })
  writeFileSync(join(workspace, 'README.md'), '# R\n\nR')
  writeFileSync(join(workspace, 'docs', 'a.md'), '# A\n\nA')
  writeFileSync(join(workspace, '.git', 'x.md'), '# G')
  writeFileSync(join(workspace, 'node_modules', 'x.md'), '# N')
  writeFileSync(join(workspace, 'worktrees', 'x.md'), '# W')
  const store = openStore({ dbPath: temp(t), namespace: 'demo' })
  t.after(() => store.close())
  const summary = indexWorkspace({ workspace, store, now: () => 1_000 })
  assert.ok(summary.indexed >= 2)
  const paths = store.database.prepare('SELECT DISTINCT source_path FROM entries').all().map((row) => row.source_path)
  assert.ok(paths.includes('README.md'))
  assert.ok(paths.includes('docs/a.md'))
  assert.equal(paths.some((path) => path.startsWith('.git') || path.startsWith('node_modules') || path.startsWith('worktrees')), false)

  writeFileSync(join(workspace, '.memory-policy.json'), JSON.stringify({ version: 1, exclude: ['docs/**'], canonical: [] }))
  const store2 = openStore({ dbPath: temp(t), namespace: 'demo2' })
  t.after(() => store2.close())
  const loaded = loadPolicy(workspace, { dshHome: temp(t) })
  indexWorkspace({ workspace, store: store2, policy: loaded.policy, now: () => 1_000 })
  const paths2 = store2.database.prepare('SELECT DISTINCT source_path FROM entries').all().map((row) => row.source_path)
  assert.equal(paths2.includes('docs/a.md'), false)
  assert.ok(paths2.includes('README.md'))
})
