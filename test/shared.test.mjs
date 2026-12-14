/**
 * Тесты shared local/shared hybrid (спека 006): A/B, дедуп, утечка docs, секреты.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import * as plugin from '../lib/index.js'
import { buildMemoryBlockAsync } from '../lib/inject.js'
import { mergeSharedResults } from '../lib/shared.js'
import { quotaStatus } from '../lib/quota.js'
import { openStore } from '../lib/store.js'
import { writeMemory } from '../lib/write.js'

function setup(t) {
  const dbDir = mkdtempSync(join(tmpdir(), 'dsh-memory-shared-'))
  const a = mkdtempSync(join(tmpdir(), 'dsh-memory-a-'))
  const b = mkdtempSync(join(tmpdir(), 'dsh-memory-b-'))
  const registered = []
  const ctx = {
    on: () => {},
    effect: () => {},
    provide: (name, service) => { if (name === 'memory') ctx.memory = service },
    logger: { debug: () => {}, info: () => {}, warn: () => {} },
    tools: { register: (definition) => { registered.push(definition); return () => {} } },
  }
  plugin.apply(ctx, {
    db_path: dbDir,
    namespace: 'auto',
    shared: { enabled: true, namespace: 'shared', db_path: dbDir, kinds: ['fact', 'decision'], require_verified: true, inject: true, promote_on_verify: true },
  })
  t.after(() => {
    for (const workspace of [a, b]) { try { ctx.memory.storeFor(workspace).close() } catch {} }
    try { ctx.memory.sharedStoreFor(a)?.close() } catch {}
    for (const dir of [dbDir, a, b]) rmSync(dir, { recursive: true, force: true })
  })
  const byName = new Map(registered.map((definition) => [definition.name, definition]))
  return { memory: ctx.memory, a, b, byName }
}

test('mergeSharedResults: локальные строки без hash не теряются, дедуп по hash, лучший первым', () => {
  // searchMemory отдаёт строки без hash — раньше они молча терялись при
  // включённом shared (076).
  const local = [
    { id: 10, title: 'локальный ответ', score: -5, status: 'verified' },
    { id: 11, title: 'локальный факт', score: -2, status: 'verified' },
  ]
  const shared = [
    { id: 20, title: 'общий факт', score: -9, hash: 'shared-hash', scope: 'shared' },
    { id: 21, title: 'дубль общего', score: -1, hash: 'shared-hash', scope: 'shared' },
    { id: 22, title: 'локальный с hash', score: -3, hash: 'local-hash', scope: 'local' },
  ]
  const localWithHash = [...local, { id: 22, title: 'локальный с hash', score: -3, hash: 'local-hash' }]
  const merged = mergeSharedResults(localWithHash, shared, { limit: 10 })
  assert.deepEqual(merged.map((row) => row.id), [20, 10, 22, 11], 'все локальные на месте, дубль по hash отброшен, порядок — лучший первым')
  assert.equal(merged.find((row) => row.id === 20).scope, 'shared')
  assert.equal(merged.find((row) => row.id === 10).scope, 'local')
  assert.deepEqual(mergeSharedResults(local, shared, { limit: 2 }).map((row) => row.id), [20, 10], 'limit применяется после сортировки')
})

test('mergeSharedResults: shared-факт не тонет под локальными (ранги корпусов, 079)', () => {
  // bm25 из разных БД несравним: локальный корпус большой (score ≈ -12),
  // shared маленький (score ≈ 0). Сортировка по сырому score теряла shared.
  const local = Array.from({ length: 5 }, (_, index) => ({ id: 100 + index, score: -12 + index, title: `local ${index}` }))
  const shared = [{ id: 1, score: -0.000002, hash: 'shared-1', scope: 'shared', title: 'Shared memory smoke 2026-12-04' }]
  const merged = mergeSharedResults(local, shared, { limit: 9 })
  assert.equal(merged[0].id, 1, 'shared-ранг 0 идёт первым')
  assert.ok(merged.slice(0, 3).some((row) => row.id === 1), 'shared в top-3')
  assert.equal(merged[0].scope, 'shared')
  assert.equal(merged[0].score, -0.000002, 'сырой score своего корпуса сохраняется')
  // Ранги чередуются: shared ранг 0, local ранг 0, shared ранг 1 (нет), local ранг 1...
  assert.deepEqual(merged.map((row) => row.id).slice(0, 5), [1, 100, 101, 102, 103])
})

test('T5: shared-факт инжектится в другом воркспейсе, даже когда локальные docs сильнее', async (t) => {
  const { memory, a } = setup(t)
  const shared = memory.sharedStoreFor(a)
  const fact = writeMemory(shared, {
    kind: 'fact',
    title: 'Shared memory smoke 2026-12-04',
    text: 'Проверка общего слоя памяти: этот факт записан из воркспейса dsh-memory и должен находиться из другого воркспейса через shared.db; документы проекта в shared не попадают.',
    sources: [{ ref: 'session:shared-smoke-2026-12-04' }],
  })
  shared.updateEntry(fact.id, { status: 'verified' })
  // Локальный воркспейс B: несколько сильных локальных docs по тому же запросу.
  const localStore = memory.storeFor(a)
  for (let index = 0; index < 5; index += 1) {
    localStore.insertEntry({
      kind: 'doc',
      title: `Локальный документ ${index}`,
      text: `shared memory smoke и локальный контекст ${index} ${'shared memory smoke '.repeat(5)}`,
      status: 'verified',
      confidence: 1,
      sourcePath: `docs/local-${index}.md`,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
  }
  const question = 'Что записано в shared memory smoke?'
  const block = await buildMemoryBlockAsync(localStore, question, {
    sharedStore: shared,
    sharedKinds: ['fact', 'decision'],
    sharedRequireVerified: true,
  })
  assert.match(block.block ?? '', /Shared memory smoke 2026-12-04/u, 'shared-факт должен быть в [memory]-блоке')
  const sharedKinds = shared.database.prepare('SELECT kind, count(*) AS c FROM entries GROUP BY kind').all()
  assert.equal(sharedKinds.find((row) => row.kind === 'doc')?.c ?? 0, 0, 'проектные docs в shared не попали')
  assert.equal(sharedKinds.find((row) => row.kind === 'fact')?.c, 1, 'shared entries=1')
  // Инъекция ищет с matchMode any; у memory.search по умолчанию строгий AND,
  // поэтому тот же вопрос передаём с any.
  const found = await memory.search({ query: question }, { workspace: a, matchMode: 'any' })
  assert.ok(
    found.slice(0, 3).some((row) => row.scope === 'shared' && row.title === 'Shared memory smoke 2026-12-04'),
    'memory.search тоже видит shared в top-3',
  )
})

test('локальный verified answer находится вместе с shared: merge не теряет local без hash', async (t) => {
  const { memory, a, byName } = setup(t)
  const shared = memory.sharedStoreFor(a)
  const sharedFact = writeMemory(shared, { kind: 'fact', title: 'Общий факт', text: 'общий факт про sqlite', sources: [{ ref: 'task/062' }] })
  shared.updateEntry(sharedFact.id, { status: 'verified' })
  // Локальный ответ каскада: draft → verify (verified_by=human), как в живом 076.
  const localAnswer = writeMemory(memory.storeFor(a), { kind: 'answer', title: 'Локальный ответ', text: 'локальный ответ sqlite 7006652', sources: [{ path: 'docs/live.md' }] })
  await byName.get('memory_verify').execute({ id: localAnswer.id, verified_by: 'human' }, { agent: { session: { header: { cwd: a } } } })
  const found = await memory.search({ query: 'sqlite' }, { workspace: a })
  assert.ok(found.some((row) => row.id === localAnswer.id && row.scope === 'local'), 'локальный verified answer должен находиться рядом с shared')
  assert.ok(found.some((row) => row.id === sharedFact.id && row.scope === 'shared'), 'shared-результат тоже на месте')
  // Инъекция (L1) тоже видит локальную запись, а не только shared.
  const block = await buildMemoryBlockAsync(memory.storeFor(a), 'sqlite 7006652', { sharedStore: shared, sharedKinds: ['fact', 'decision'], sharedRequireVerified: true })
  assert.match(block.block ?? '', /7006652/u, 'локальный ответ должен попасть в L1-блок вместе с shared')
})

test('A пишет shared fact → B находит; docs A не утекают', async (t) => {
  const { memory, a, b, byName } = setup(t)
  const execA = { agent: { session: { header: { cwd: a } } } }
  const write = byName.get('memory_write')
  const fact = await write.execute({ scope: 'shared', kind: 'fact', title: 'Общий факт', text: 'общий факт про SQLite', sources: [{ ref: 'task/062' }] }, execA)
  await byName.get('memory_verify').execute({ id: fact.id, verified_by: 'reviewer:1', scope: 'shared' }, execA)
  const found = await memory.search({ query: 'общий факт' }, { workspace: b })
  assert.ok(found.some((row) => row.scope === 'shared' && row.title === 'Общий факт'))
  writeMemory(memory.storeFor(a), { kind: 'doc', title: 'Docs A', text: 'локальный документ A' })
  const leaked = await memory.search({ query: 'локальный документ A' }, { workspace: b })
  assert.equal(leaked.length, 0)
})

test('memory_write scope shared: только fact/decision, секрет отклонён, дедуп A/B; verify promoted', async (t) => {
  const { memory, a, b, byName } = setup(t)
  const execA = { agent: { session: { header: { cwd: a } } } }
  const execB = { agent: { session: { header: { cwd: b } } } }
  const write = byName.get('memory_write')
  await assert.rejects(() => write.execute({ scope: 'shared', kind: 'answer', title: 'card', text: 'card' }, execA), /fact\/decision|shared/u)
  await assert.rejects(() => write.execute({ scope: 'shared', kind: 'fact', title: 'secret', text: 'AKIAIOSFODNN7EXAMPLE' }, execA), /секрет|secret/u)

  const first = await write.execute({ scope: 'shared', kind: 'fact', title: 'A факт', text: 'одинаковый факт A', sources: [{ ref: 'a' }] }, execA)
  const second = await write.execute({ scope: 'shared', kind: 'fact', title: 'A факт', text: 'одинаковый факт A', sources: [{ ref: 'b' }] }, execB)
  assert.equal(first.id, second.id)
  assert.equal(memory.sharedStoreFor(a).listEntrySources(first.id).length, 2)

  const local = writeMemory(memory.storeFor(a), { kind: 'fact', title: 'Локальный факт', text: 'локальный факт для shared', sources: [{ path: 'docs/a.md' }], author: 'session-a' })
  await byName.get('memory_verify').execute({ id: local.id, verified_by: 'reviewer:1' }, execA)
  const sharedEntry = memory.sharedStoreFor(a).findEntryByHash(local.hash ?? memory.storeFor(a).getEntry(local.id)?.hash)
  assert.ok(sharedEntry)
  assert.equal(sharedEntry.status, 'verified')
  const stats = await byName.get('memory_stats').execute({}, execA)
  assert.ok(stats.shared !== undefined)
})

test('shared-off/битый shared → local-only, без падения', async (t) => {
  const dbDir = mkdtempSync(join(tmpdir(), 'dsh-memory-shared-off-'))
  const a = mkdtempSync(join(tmpdir(), 'dsh-memory-shared-a-'))
  const ctx = { on: () => {}, effect: () => {}, provide: (name, service) => { if (name === 'memory') ctx.memory = service }, logger: { debug: () => {}, info: () => {}, warn: () => {} } }
  plugin.apply(ctx, { db_path: dbDir, namespace: 'auto', shared: { enabled: true, namespace: 'shared', db_path: '/dev/null/no', kinds: ['fact', 'decision'] } })
  t.after(() => { try { ctx.memory.storeFor(a).close() } catch {}; for (const dir of [dbDir, a]) rmSync(dir, { recursive: true, force: true }) })
  writeMemory(ctx.memory.storeFor(a), { kind: 'fact', title: 'Local', text: 'локальный факт' })
  assert.equal(ctx.memory.sharedStoreFor(a), null)
  const found = await ctx.memory.search({ query: 'локальный факт', status: 'all' }, { workspace: a })
  assert.ok(found.some((row) => row.title === 'Local' && row.scope === 'local'))
})


test('инъекция видит shared fact', async (t) => {
  const { memory, a, b } = setup(t)
  const shared = memory.sharedStoreFor(a)
  const fact = writeMemory(shared, { kind: 'fact', title: 'Shared injection', text: 'общий факт для инъекции', sources: [{ ref: 'task/062' }] })
  shared.updateEntry(fact.id, { status: 'verified' })
  const block = await buildMemoryBlockAsync(memory.storeFor(b), 'общий факт для инъекции', { sharedStore: shared, sharedKinds: ['fact', 'decision'], sharedRequireVerified: true })
  assert.match(block.block ?? '', /Shared injection/u)
})


test('CLI share --dry-run не меняет, --apply переносит только verified fact/decision', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-share-cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = openStore({ dbPath: dir, namespace: 'src' })
  const sourceFact = source.insertEntry({ kind: 'fact', title: 'Fact', text: 'verified fact', status: 'verified', sourcePath: 'docs/a.md' })
  source.addEntrySources(sourceFact.id, [{ path: 'docs/a.md' }])
  source.insertEntry({ kind: 'doc', title: 'Doc', text: 'doc', status: 'verified', sourcePath: 'docs/b.md' })
  source.insertEntry({ kind: 'fact', title: 'Draft', text: 'draft', status: 'draft' })
  source.insertEntry({ kind: 'fact', title: 'Secret', text: 'AKIAIOSFODNN7EXAMPLE', status: 'verified', sourcePath: 'docs/secret.md' })
  source.close()
  const sharedDraft = openStore({ dbPath: dir, namespace: 'shared' })
  const draft = writeMemory(sharedDraft, { kind: 'fact', title: 'Fact', text: 'verified fact', sources: [{ path: 'docs/old.md' }], author: 'session-a' })
  sharedDraft.close()
  const cli = join(dirname(fileURLToPath(import.meta.url)), '../bin/dsh-memory.js')
  const dry = JSON.parse(execFileSync(process.execPath, [cli, 'share', '--from', 'src', '--db-path', dir, '--dry-run', '--json'], { encoding: 'utf8' }))
  assert.equal(dry.candidates, 2)
  assert.equal(existsSync(join(dir, 'shared.db')), true, 'dry-run не должен создавать новый файл (создан тестовым shared)')
  const applied = JSON.parse(execFileSync(process.execPath, [cli, 'share', '--from', 'src', '--db-path', dir, '--apply', '--json'], { encoding: 'utf8' }))
  assert.equal(applied.copied, 0)
  assert.equal(applied.merged, 1)
  const again = JSON.parse(execFileSync(process.execPath, [cli, 'share', '--from', 'src', '--db-path', dir, '--apply', '--json'], { encoding: 'utf8' }))
  assert.equal(again.copied, 0)
  assert.equal(again.merged, 1)
  const shared = openStore({ dbPath: dir, namespace: 'shared', readOnly: true })
  assert.equal(shared.countEntries(), 1)
  assert.equal(shared.getEntry(draft.id).status, 'verified')
  assert.ok(shared.listEntrySources(draft.id).some((item) => item.path === 'docs/a.md'))
  shared.close()
})

test('shared config: kinds, require_verified:false, promote_on_verify:false, class facts', async (t) => {
  const dbDir = mkdtempSync(join(tmpdir(), 'dsh-memory-shared-cfg-'))
  const a = mkdtempSync(join(tmpdir(), 'dsh-memory-cfg-a-'))
  const b = mkdtempSync(join(tmpdir(), 'dsh-memory-cfg-b-'))
  const registered = []
  const ctx = { on: () => {}, effect: () => {}, provide: (name, service) => { if (name === 'memory') ctx.memory = service }, logger: { debug: () => {}, info: () => {}, warn: () => {} }, tools: { register: (definition) => { registered.push(definition); return () => {} } } }
  plugin.apply(ctx, { db_path: dbDir, namespace: 'auto', shared: { enabled: true, namespace: 'shared', db_path: dbDir, kinds: ['decision'], require_verified: false, inject: false, promote_on_verify: false } })
  t.after(() => { for (const workspace of [a, b]) { try { ctx.memory.storeFor(workspace).close() } catch {} }; try { ctx.memory.sharedStoreFor(a)?.close() } catch {}; for (const dir of [dbDir, a, b]) rmSync(dir, { recursive: true, force: true }) })
  const byName = new Map(registered.map((definition) => [definition.name, definition]))
  const execA = { agent: { session: { header: { cwd: a } } } }
  await assert.rejects(() => byName.get('memory_write').execute({ scope: 'shared', kind: 'fact', title: 'f', text: 'f' }, execA), /fact\/decision/u)
  const decision = await byName.get('memory_write').execute({ scope: 'shared', kind: 'decision', title: 'd', text: 'd', sources: [{ ref: 'x' }] }, execA)
  assert.equal(ctx.memory.sharedStoreFor(a).getEntry(decision.id).class, 'decisions')
  const found = await ctx.memory.search({ query: 'd', status: 'all' }, { workspace: b })
  assert.ok(found.some((row) => row.scope === 'shared' && row.title === 'd'))

  const local = writeMemory(ctx.memory.storeFor(a), { kind: 'fact', title: 'local', text: 'local fact', sources: [{ path: 'docs/l.md' }] })
  await byName.get('memory_verify').execute({ id: local.id, verified_by: 'reviewer:1' }, execA)
  assert.equal(ctx.memory.sharedStoreFor(a).findEntryByHash(ctx.memory.storeFor(a).getEntry(local.id).hash), null)
})

test('shared.require_verified:false пускает draft в инъекцию', async (t) => {
  const dbDir = mkdtempSync(join(tmpdir(), 'dsh-memory-inj-'))
  const a = mkdtempSync(join(tmpdir(), 'dsh-memory-inj-a-'))
  const b = mkdtempSync(join(tmpdir(), 'dsh-memory-inj-b-'))
  const ctx = { on: () => {}, effect: () => {}, provide: (name, service) => { if (name === 'memory') ctx.memory = service }, logger: { debug: () => {}, info: () => {}, warn: () => {} } }
  plugin.apply(ctx, { db_path: dbDir, namespace: 'auto', shared: { enabled: true, namespace: 'shared', db_path: dbDir, require_verified: false } })
  t.after(() => { for (const workspace of [a, b]) { try { ctx.memory.storeFor(workspace).close() } catch {} }; try { ctx.memory.sharedStoreFor(a)?.close() } catch {}; for (const dir of [dbDir, a, b]) rmSync(dir, { recursive: true, force: true }) })
  const shared = ctx.memory.sharedStoreFor(a)
  writeMemory(shared, { kind: 'fact', title: 'Draft shared', text: 'черновик общего факта' })
  const block = await buildMemoryBlockAsync(ctx.memory.storeFor(b), 'черновик общего факта', { sharedStore: shared, sharedKinds: ['fact', 'decision'], sharedRequireVerified: false })
  assert.match(block.block ?? '', /Draft shared/u)
})

test('promote добавляет источники в существующий shared hash', async (t) => {
  const { memory, a, b, byName } = setup(t)
  const execA = { agent: { session: { header: { cwd: a } } } }
  const execB = { agent: { session: { header: { cwd: b } } } }
  const localA = writeMemory(memory.storeFor(a), { kind: 'fact', title: 'Same fact', text: 'same fact', sources: [{ path: 'docs/a.md' }], author: 'session-a' })
  const localBWrite = writeMemory(memory.storeFor(b), { kind: 'fact', title: 'Same fact', text: 'same fact', sources: [{ path: 'docs/b.md' }], author: 'session-b' })
  await byName.get('memory_verify').execute({ id: localA.id, verified_by: 'reviewer:1' }, execA)
  const localB = memory.storeFor(b).getEntry(localBWrite.id)
  await byName.get('memory_verify').execute({ id: localB.id, verified_by: 'reviewer:1' }, execB)
  const shared = memory.sharedStoreFor(a)
  const sharedEntry = shared.findEntryByHash(memory.storeFor(a).getEntry(localA.id).hash)
  const paths = shared.listEntrySources(sharedEntry.id).map((item) => item.path).sort()
  assert.deepEqual(paths, ['docs/a.md', 'docs/b.md'])
})

test('promote не копирует секрет local→shared, local verify успешен', async (t) => {
  const { memory, a, byName } = setup(t)
  const execA = { agent: { session: { header: { cwd: a } } } }
  const local = memory.storeFor(a).insertEntry({ kind: 'fact', title: 'Local secret', text: 'key AKIAIOSFODNN7EXAMPLE', status: 'draft', sourceRef: 'x', author: 'session-a' })
  const result = await byName.get('memory_verify').execute({ id: local.id, verified_by: 'reviewer:1' }, execA)
  assert.equal(result.status, 'verified')
  assert.equal(memory.sharedStoreFor(a).findEntryByHash(memory.storeFor(a).getEntry(local.id).hash), null)
})

test('share пропускает verified fact без источника', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-share-nosrc-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = openStore({ dbPath: dir, namespace: 'src' })
  source.insertEntry({ kind: 'fact', title: 'No source', text: 'no source fact', status: 'verified' })
  source.close()
  const cli = join(dirname(fileURLToPath(import.meta.url)), '../bin/dsh-memory.js')
  const out = JSON.parse(execFileSync(process.execPath, [cli, 'share', '--from', 'src', '--db-path', dir, '--apply', '--json'], { encoding: 'utf8' }))
  assert.equal(out.copied, 0)
  assert.equal(out.reasons['no-source'], 1)
})


test('share --dry-run: план без создания shared.db, --from файлом', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-share-plan-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = openStore({ dbPath: dir, namespace: 'src' })
  const fact = source.insertEntry({ kind: 'fact', title: 'Plan', text: 'plan fact', status: 'verified', sourcePath: 'docs/a.md' })
  source.addEntrySources(fact.id, [{ path: 'docs/a.md' }])
  source.insertEntry({ kind: 'doc', title: 'Doc', text: 'doc', status: 'verified', sourcePath: 'docs/b.md' })
  source.close()
  const cli = join(dirname(fileURLToPath(import.meta.url)), '../bin/dsh-memory.js')
  const out = JSON.parse(execFileSync(process.execPath, [cli, 'share', '--from', join(dir, 'src.db'), '--dry-run', '--json'], { encoding: 'utf8' }))
  assert.equal(out.from, 'src')
  assert.equal(out.scanned, 2)
  assert.equal(out.candidates, 1)
  assert.equal(out.would_copy, 1)
  assert.equal(out.copied, 0)
  assert.equal(existsSync(join(dir, 'shared.db')), false, 'dry-run не создаёт shared.db')
  assert.ok(out.reasons['kind:doc'] >= 1)
})


test('shared-promote не расходует квоту shared и идемпотентен', async (t) => {
  const { memory, a, byName } = setup(t)
  const execA = { agent: { session: { header: { cwd: a } } } }
  const local = await byName.get('memory_write').execute({ kind: 'fact', title: 'Promote', text: 'promote me', sources: [{ path: 'docs/a.md' }] }, execA)
  const shared = memory.sharedStoreFor(a)
  assert.equal(quotaStatus(shared, { limit: 200, now: Date.now() }).writes_24h, 0)
  await byName.get('memory_verify').execute({ id: local.id, verified_by: 'reviewer:1' }, execA)
  assert.equal(shared.countEntries(), 1)
  assert.equal(quotaStatus(shared, { limit: 200, now: Date.now() }).writes_24h, 0)
  await byName.get('memory_verify').execute({ id: local.id, verified_by: 'reviewer:1' }, execA)
  assert.equal(shared.countEntries(), 1)
  assert.equal(quotaStatus(shared, { limit: 200, now: Date.now() }).writes_24h, 0)
})
