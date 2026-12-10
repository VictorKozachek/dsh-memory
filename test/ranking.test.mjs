/**
 * Тесты ранжирования и per-workspace настроек (задача 056):
 * recency/класс/статус/title-boost, архив, потолки top_k/token_budget,
 * изоляция namespace, вытеснение cards из бюджета и p95 поиска.
 *
 * Запуск: `npm test` (это `node --test`).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import test from 'node:test'

import { MAX_INJECT_TOKEN_BUDGET, MAX_INJECT_TOP_K, resolveConfig, workspaceConfigFor } from '../lib/config.js'
import { PRE_STEP_EVENT, registerMemoryInjection } from '../lib/hook.js'
import { apply } from '../lib/index.js'
import { estimateTokens } from '../lib/indexer.js'
import { INJECT_TOKEN_BUDGET, buildMemoryBlock, formatMemoryLine } from '../lib/inject.js'
import {
  RANKING_CLASS_PRIORITY,
  RANKING_RECENCY_DAYS,
  isExactTitleMatch,
  normalizeClassPriority,
  recencyFactor,
  scoreEntry,
} from '../lib/ranking.js'
import { searchMemory } from '../lib/search.js'
import { openStore } from '../lib/store.js'

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0)
const DAY_MS = 24 * 60 * 60 * 1_000

/** Открыть хранилище на временном каталоге с фиксированными часами. */
function tempStore(t, namespace = 'demo', now = NOW) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-ranking-'))
  const store = openStore({ dbPath: dir, namespace, now: () => now })
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return store
}

/** Вставить запись с разумными дефолтами. */
function add(store, overrides = {}) {
  return store.insertEntry({
    kind: 'doc',
    title: 'Запись',
    text: 'память проекта на sqlite',
    status: 'verified',
    confidence: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  })
}

test('свежая запись обгоняет старую при равном bm25', (t) => {
  const store = tempStore(t)
  // kind doc не имеет TTL, поэтому старая запись доходит до ранжирования.
  const old = add(store, { title: 'Память', text: 'память проекта на sqlite', hash: 'old', createdAt: NOW - 365 * DAY_MS, updatedAt: NOW - 365 * DAY_MS })
  const fresh = add(store, { title: 'Память', text: 'память проекта на sqlite', hash: 'fresh' })

  // Без recency-декея bm25 одинаковый: порядок — только база (стабильная сортировка).
  const flat = searchMemory(store, { query: 'память' }, { now: () => NOW, recencyDays: 0 })
  assert.equal(flat.length, 2)
  assert.equal(flat[0].score, flat[1].score)

  const ranked = searchMemory(store, { query: 'память' }, { now: () => NOW, recencyDays: 30 })
  assert.equal(ranked[0].id, fresh.id, 'свежая запись должна быть первой')
  assert.equal(ranked[1].id, old.id)
  assert.ok(ranked[0].score < ranked[1].score, 'у свежей записи score должен быть меньше (лучше)')
})

test('decisions выше cards при равном bm25', (t) => {
  const store = tempStore(t)
  // Заголовок без слова запроса: Q&A-канал не должен подмешиваться.
  const card = add(store, { kind: 'answer', class: 'cards', title: 'Запись', text: 'память проекта на sqlite', hash: 'card' })
  const decision = add(store, { kind: 'decision', class: 'decisions', title: 'Запись', text: 'память проекта на sqlite', hash: 'decision' })

  const results = searchMemory(store, { query: 'память', status: 'all' }, { now: () => NOW })
  assert.deepEqual(results.map((result) => result.id), [decision.id, card.id])
})

test('verified выше draft при равном bm25', (t) => {
  const store = tempStore(t)
  const draft = add(store, { status: 'draft', hash: 'draft' })
  const verified = add(store, { status: 'verified', hash: 'verified' })

  const results = searchMemory(store, { query: 'память', status: 'all' }, { now: () => NOW })
  assert.deepEqual(results.map((result) => result.id), [verified.id, draft.id])
})

test('точное совпадение заголовка даёт буст, пунктуация и регистр нормализуются', () => {
  const base = { score: -1, status: 'verified', class: 'facts', kind: 'fact', created_at: NOW, updated_at: NOW }
  const exact = scoreEntry({ ...base, title: '  Память   проекта ' }, { query: 'память проекта', now: NOW, recencyDays: 0 })
  const other = scoreEntry({ ...base, title: 'Память' }, { query: 'память проекта', now: NOW, recencyDays: 0 })
  assert.ok(exact < other, `точный заголовок должен получить буст: ${exact} vs ${other}`)
  assert.equal(isExactTitleMatch('ПАМЯТЬ ПРОЕКТА', 'память проекта'), true)
  assert.equal(isExactTitleMatch('память', 'память проекта'), false)
  assert.equal(isExactTitleMatch('', ''), false)
  assert.equal(recencyFactor(NOW - RANKING_RECENCY_DAYS * DAY_MS, NOW), 0.5)
})

test('класс: doc/code-note не наследуют facts-приоритет индексатора', () => {
  const doc = scoreEntry({ score: -1, kind: 'doc', class: 'facts', status: 'verified', title: 'x', created_at: NOW }, { now: NOW, recencyDays: 0 })
  const fact = scoreEntry({ score: -1, kind: 'fact', class: 'facts', status: 'verified', title: 'x', created_at: NOW }, { now: NOW, recencyDays: 0 })
  assert.ok(Math.abs(doc - -1 * RANKING_CLASS_PRIORITY.doc * 1.1) < 1e-12)
  assert.ok(Math.abs(fact - -1 * RANKING_CLASS_PRIORITY.facts * 1.1) < 1e-12)
  assert.deepEqual(normalizeClassPriority({ decisions: 2, bogus: 'nope' }).decisions, 2)
  assert.equal(normalizeClassPriority({ bogus: 'nope' }).bogus, undefined)
})

test('stale и архив не попадают в выдачу', (t) => {
  const store = tempStore(t)
  const archived = add(store, { hash: 'archived' })
  const stale = add(store, { hash: 'stale', status: 'stale' })
  const alive = add(store, { hash: 'alive', title: 'Живая', text: 'память проекта живая' })
  assert.equal(store.archiveEntry(archived.id, { now: NOW }), true)

  const ids = searchMemory(store, { query: 'память', status: 'all' }, { now: () => NOW }).map((result) => result.id)
  assert.ok(ids.includes(alive.id))
  assert.ok(!ids.includes(stale.id), 'stale не должен попадать')
  assert.ok(!ids.includes(archived.id), 'архив не должен попадать')
})

test('per-workspace override применяется и не протекает в другой namespace', () => {
  const { config, warnings } = resolveConfig({
    inject: { top_k: 3, token_budget: 600 },
    search: { recency_days: 60 },
    workspaces: {
      alpha: { inject: { top_k: 5 }, search: { recency_days: 90, class_priority: { decisions: 1.4 } } },
      beta: { inject: { token_budget: 300 } },
    },
  }, { env: {} })

  assert.deepEqual(warnings, [])
  const alpha = workspaceConfigFor(config, 'alpha')
  const beta = workspaceConfigFor(config, 'beta')
  const gamma = workspaceConfigFor(config, 'gamma')

  assert.equal(alpha.topK, 5)
  assert.equal(alpha.recencyDays, 90)
  assert.equal(alpha.classPriority.decisions, 1.4)
  assert.equal(alpha.classPriority.facts, RANKING_CLASS_PRIORITY.facts)

  // beta не видит override alpha и наоборот.
  assert.equal(beta.topK, 3)
  assert.equal(beta.recencyDays, 60)
  assert.equal(beta.classPriority.decisions, RANKING_CLASS_PRIORITY.decisions)
  assert.equal(gamma.tokenBudget, 600)
  assert.equal(gamma.topK, 3)

  // Снимок заморожен и не мутирует общий конфиг.
  assert.ok(Object.isFrozen(alpha))
  assert.ok(Object.isFrozen(alpha.classPriority))
})

test('жёсткие потолки top_k ≤ 10 и token_budget ≤ 600 для глобального и per-workspace', () => {
  const { config, warnings } = resolveConfig({
    inject: { top_k: 50, token_budget: 5_000 },
    workspaces: {
      huge: { inject: { top_k: 99, token_budget: 9_000 } },
    },
  }, { env: {} })

  assert.equal(MAX_INJECT_TOP_K, 10)
  assert.equal(MAX_INJECT_TOKEN_BUDGET, 600)
  assert.equal(config.inject.top_k, 10)
  assert.equal(config.inject.token_budget, 600)
  assert.ok(warnings.some((warning) => warning.includes('inject.top_k')), 'должно быть предупреждение о потолке top_k')
  assert.ok(warnings.some((warning) => warning.includes('inject.token_budget')), 'должно быть предупреждение о потолке token_budget')

  const huge = workspaceConfigFor(config, 'huge')
  assert.equal(huge.topK, 10)
  assert.equal(huge.tokenBudget, 600)
  assert.equal(workspaceConfigFor(config, 'other').topK, 10)

  const env = resolveConfig({}, { env: { DSH_MEMORY_TOP_K: '99' } })
  assert.equal(env.config.inject.top_k, 10)
})

test('невалидный per-workspace конфиг даёт fallback на глобальные значения', () => {
  const { config, warnings } = resolveConfig({
    inject: { top_k: 4 },
    workspaces: {
      broken: {
        inject: { top_k: 0, token_budget: 'много' },
        search: { recency_days: -5, class_priority: 'не объект' },
      },
      notObject: 'строка',
    },
  }, { env: {} })

  const broken = workspaceConfigFor(config, 'broken')
  assert.equal(broken.topK, 4)
  assert.equal(broken.tokenBudget, 600)
  assert.equal(broken.recencyDays, RANKING_RECENCY_DAYS)
  assert.equal(broken.classPriority.decisions, RANKING_CLASS_PRIORITY.decisions)
  assert.ok(warnings.some((warning) => warning.includes('workspaces.broken.inject.top_k')))
  assert.ok(warnings.some((warning) => warning.includes('workspaces.broken.search.recency_days')))
  assert.ok(warnings.some((warning) => warning.includes('workspaces.broken.search.class_priority')))
  assert.ok(warnings.some((warning) => warning.includes('workspaces.notObject')))
})

test('инъекция: бюджет ≤ 600 и top_k ≤ 10 даже при больших значениях', (t) => {
  const store = tempStore(t)
  for (let index = 0; index < 15; index += 1) {
    add(store, { title: `Запись ${index}`, text: `память проекта вариант ${index}`, hash: `h${index}` })
  }

  const result = buildMemoryBlock(store, 'память проекта', { env: {}, topK: 99, tokenBudget: 9_000, now: () => NOW })
  assert.ok(result.block)
  assert.ok(result.included <= MAX_INJECT_TOP_K, `в блок попало ${result.included} > 10`)
  assert.ok(result.tokens <= INJECT_TOKEN_BUDGET, `бюджет превышен: ${result.tokens}`)
  assert.ok(estimateBlockTokens(result.block) <= INJECT_TOKEN_BUDGET)
})

/** Оценка токенов тем же правилом, что в инъекции (chars/3). */
function estimateBlockTokens(block) {
  return estimateTokens(block)
}

test('инъекция: при нехватке бюджета карточка вытесняется, факт остаётся', (t) => {
  const store = tempStore(t)
  const card = add(store, {
    kind: 'answer',
    class: 'cards',
    title: 'Память',
    text: `память ${'очень длинный текст карточки '.repeat(30)}`,
    sourcePath: 'docs/card.md',
    hash: 'card',
  })
  const fact = add(store, {
    kind: 'fact',
    class: 'facts',
    title: 'Факт',
    text: 'память проекта коротко',
    sourcePath: 'docs/fact.md',
    hash: 'fact',
  })

  // Карточка ранжируется выше (сильное совпадение), но её строка не влезает.
  const found = searchMemory(store, { query: 'память', k: 3 }, { now: () => NOW })
  assert.equal(found[0].id, card.id, 'карточка должна быть первой по релевантности')

  const result = buildMemoryBlock(store, 'память', { env: {}, tokenBudget: 40, now: () => NOW })
  assert.ok(result.block, 'блок должен собраться из факта')
  assert.ok(result.tokens <= 40)
  assert.ok(!result.block.includes('docs/card.md'), 'карточка должна быть вытеснена')
  assert.ok(result.block.includes('docs/fact.md'), 'факт должен остаться')
})

test('инъекция: место вытесненной карточки занимает факт из пула кандидатов (top_k=1)', (t) => {
  const store = tempStore(t)
  const card = add(store, {
    kind: 'answer',
    class: 'cards',
    title: 'Память',
    text: `память ${'длинная карточка '.repeat(30)}`,
    sourcePath: 'docs/card.md',
    hash: 'card',
  })
  const fact = add(store, {
    kind: 'fact',
    class: 'facts',
    title: 'Факт',
    text: 'память проекта коротко',
    sourcePath: 'docs/fact.md',
    hash: 'fact',
  })

  const rows = searchMemory(store, { query: 'память', k: 5 }, { now: () => NOW })
  assert.deepEqual(rows.slice(0, 2).map((row) => row.id), [card.id, fact.id], 'карточка выше факта по релевантности')
  const cardTokens = estimateTokens(formatMemoryLine(rows[0]))
  const factTokens = estimateTokens(formatMemoryLine(rows[1]))
  assert.ok(cardTokens > factTokens, 'карточка должна быть длиннее факта')

  // Бюджета хватает факту, но не карточке: карточка выпадает, и на её место
  // должен прийти следующий по рангу факт — пул шире top_k.
  const result = buildMemoryBlock(store, 'память', { env: {}, topK: 1, tokenBudget: factTokens, now: () => NOW })
  assert.ok(result.block, 'блок должен собраться из факта из пула')
  assert.equal(result.included, 1)
  assert.ok(result.tokens <= factTokens)
  assert.ok(result.block.includes('docs/fact.md'), 'факт из пула должен занять место карточки')
  assert.ok(!result.block.includes('docs/card.md'))
})

test('инъекция: большой факт вытесняет уже выбранную карточку (cards первыми)', (t) => {
  const store = tempStore(t)
  const card = add(store, {
    kind: 'answer',
    class: 'cards',
    title: 'Память',
    text: 'память карточка',
    sourcePath: 'docs/card.md',
    hash: 'card',
  })
  const fact = add(store, {
    kind: 'fact',
    class: 'facts',
    title: 'Факт',
    text: `память ${'слово '.repeat(40)}`,
    sourcePath: 'docs/fact.md',
    hash: 'fact',
  })

  const rows = searchMemory(store, { query: 'память', k: 5 }, { now: () => NOW })
  assert.deepEqual(rows.slice(0, 2).map((row) => row.id), [card.id, fact.id])
  const cardTokens = estimateTokens(formatMemoryLine(rows[0]))
  const factTokens = estimateTokens(formatMemoryLine(rows[1]))
  assert.ok(factTokens > cardTokens)
  assert.ok(estimateTokens([formatMemoryLine(rows[0]), formatMemoryLine(rows[1])].join('\n')) > factTokens, 'вместе строки не влезают')

  // Бюджет: карточка влезла первой, вдвоём не влезают, факт влезает один.
  const result = buildMemoryBlock(store, 'память', { env: {}, topK: 3, tokenBudget: factTokens, now: () => NOW })
  assert.ok(result.block, 'блок должен собраться из факта')
  assert.equal(result.included, 1)
  assert.ok(result.tokens <= factTokens)
  assert.ok(result.block.includes('docs/fact.md'), 'факт должен вытеснить карточку')
  assert.ok(!result.block.includes('docs/card.md'))
})

test('инъекция: строки идут от лучшего score, даже если shared-merge пересортировал', (t) => {
  const store = tempStore(t)
  const sharedRows = [
    {
      id: 900,
      title: 'Shared weak',
      text: 'память общий факт слабый',
      score: -1,
      status: 'verified',
      hash: 'shared-weak',
      class: 'facts',
      kind: 'fact',
      source_path: 'docs/weak.md',
      source_ref: null,
      confidence: 1,
    },
    {
      id: 901,
      title: 'Shared best',
      text: 'память общий факт сильный',
      score: -1_000,
      status: 'verified',
      hash: 'shared-best',
      class: 'facts',
      kind: 'fact',
      source_path: 'docs/best.md',
      source_ref: null,
      confidence: 1,
    },
  ]
  // mergeSharedResults сортирует по score по убыванию, то есть для
  // отрицательных bm25 — худшим первым. Инъекция обязана идти от лучшего.
  const sharedStore = {
    namespace: 'shared',
    searchLex: () => sharedRows,
    searchEntries: () => sharedRows,
    searchVerifiedAnswersByTitle: () => [],
    getEntry: (id) => sharedRows.find((row) => row.id === id) ?? null,
  }

  const result = buildMemoryBlock(store, 'память', {
    env: {},
    now: () => NOW,
    sharedStore,
    sharedKinds: ['fact', 'decision'],
    sharedRequireVerified: true,
  })
  assert.ok(result.block)
  const lines = result.block.split('\n')
  assert.equal(lines.length, 2)
  assert.match(lines[0], /Shared best/u, 'первой строкой должен идти лучший по score')
  assert.match(lines[1], /Shared weak/u)
})

test('инъекция и per-workspace top_k: хук берёт override и изоляция namespace', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-ranking-hook-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const seed = (namespace) => {
    const store = openStore({ dbPath: dir, namespace, now: () => NOW })
    for (let index = 0; index < 3; index += 1) {
      store.insertEntry({
        kind: 'doc',
        title: `Память ${index}`,
        text: `память проекта — запись ${index}`,
        status: 'verified',
        confidence: 1,
        sourcePath: `docs/${index}.md`,
        createdAt: NOW,
        updatedAt: NOW,
        hash: `${namespace}-${index}`,
      })
    }
    store.close()
  }

  const run = async (namespace) => {
    const listeners = []
    const ctx = {
      on(event, handler, options) {
        listeners.push({ event, handler, options })
        return () => {}
      },
      effect() {
        return () => {}
      },
    }
    seed(namespace)
    const hook = registerMemoryInjection(ctx, {
      config: {
        db_path: dir,
        namespace,
        inject: { enabled: true, top_k: 3, token_budget: 600 },
        search: { snippet_chars: 300 },
        workspaces: {
          alpha: { inject: { top_k: 1 }, search: { recency_days: 30 } },
          beta: { inject: { top_k: 3 }, search: { recency_days: 90 } },
        },
      },
      env: {},
    })
    t.after(() => hook?.close())
    const listener = listeners.find((item) => item.event === PRE_STEP_EVENT)
    const decision = await listener.handler({
      agent: { session: { header: { cwd: dir }, events: [] } },
      messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'память проекта' }], source: { kind: 'user' } }],
      turn: 1,
      step: 1,
      signal: { aborted: false },
    }, async () => ({ kind: 'enter', messages: [] }))
    return decision.messages[0]?.content?.[0]?.text ?? ''
  }

  const alphaBlock = await run('alpha')
  assert.match(alphaBlock, /^\[memory\] /)
  assert.equal(alphaBlock.split('\n').length, 1, 'alpha должен получить top_k=1')

  const betaBlock = await run('beta')
  assert.equal(betaBlock.split('\n').length, 3, 'beta не должен унаследовать override alpha')
})

test('memory.search применяет per-workspace recency и не смешивает namespace', async (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'dsh-memory-ranking-search-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const alphaDir = join(parent, 'alpha')
  const betaDir = join(parent, 'beta')
  mkdirSync(alphaDir)
  mkdirSync(betaDir)

  const ids = {}
  const seed = (namespace) => {
    const store = openStore({ dbPath: parent, namespace, now: () => NOW })
    const old = store.insertEntry({ kind: 'doc', title: 'Память', text: 'память проекта на sqlite', status: 'verified', confidence: 1, createdAt: NOW - 365 * DAY_MS, updatedAt: NOW - 365 * DAY_MS, hash: `${namespace}-old` })
    const fresh = store.insertEntry({ kind: 'doc', title: 'Память', text: 'память проекта на sqlite', status: 'verified', confidence: 1, createdAt: NOW, updatedAt: NOW, hash: `${namespace}-fresh` })
    store.close()
    ids[namespace] = { old: old.id, fresh: fresh.id }
  }
  seed('alpha')
  seed('beta')

  const services = new Map()
  const ctx = {
    provide(service, value) { services.set(service, value); return () => services.delete(service) },
    on() { return () => {} },
    effect() { return () => {} },
    logger: { debug() {}, info() {}, warn() {} },
  }
  apply(ctx, {
    db_path: parent,
    namespace: 'auto',
    inject: { enabled: false },
    workspaces: {
      alpha: { search: { recency_days: 0 } },
      beta: { search: { recency_days: 30 } },
    },
  })
  const memory = services.get('memory')

  const alpha = await memory.search({ query: 'память' }, { workspace: alphaDir })
  assert.equal(alpha.length, 2)
  assert.equal(alpha[0].score, alpha[1].score, 'alpha: recency_days=0 должен отключить декей')
  assert.deepEqual(alpha.map((row) => row.id).sort((left, right) => left - right), [ids.alpha.old, ids.alpha.fresh].sort((left, right) => left - right))

  const beta = await memory.search({ query: 'память' }, { workspace: betaDir })
  assert.equal(beta[0].id, ids.beta.fresh, 'beta: свежая запись должна быть первой; override alpha не протёк')
})

test('searchRole применяет search.recency_days и per-workspace override', (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'dsh-memory-ranking-role-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const services = new Map()
  const ctx = {
    provide(service, value) { services.set(service, value); return () => services.delete(service) },
    on() { return () => {} },
    effect() { return () => {} },
    logger: { debug() {}, info() {}, warn() {} },
  }
  apply(ctx, {
    db_path: parent,
    namespace: 'auto',
    inject: { enabled: false },
    search: { recency_days: 30 },
    dispatcher: { enabled: false, shared_namespace: false, roles: [] },
    workspaces: { 'role-alpha': { search: { recency_days: 0 } } },
  })
  const memory = services.get('memory')
  const role = (name) => ({ name, prompt: `ты ${name}`, model: 'cheap', namespace: `role-${name}`, responsibilities: [name], priority: 10 })
  const alpha = role('alpha')
  const beta = role('beta')

  const seed = (subject) => {
    const store = memory.storeForRole(subject, parent)
    const old = store.insertEntry({
      kind: 'doc',
      title: 'Память',
      text: 'память проекта на sqlite',
      status: 'verified',
      confidence: 1,
      createdAt: NOW - 365 * DAY_MS,
      updatedAt: NOW - 365 * DAY_MS,
      hash: `old-${subject.name}`,
    })
    const fresh = store.insertEntry({
      kind: 'doc',
      title: 'Память',
      text: 'память проекта на sqlite',
      status: 'verified',
      confidence: 1,
      createdAt: NOW,
      updatedAt: NOW,
      hash: `fresh-${subject.name}`,
    })
    return { old: old.id, fresh: fresh.id }
  }
  seed(alpha)
  const betaIds = seed(beta)

  const alphaHits = memory.searchRole(alpha, { query: 'память' })
  assert.equal(alphaHits.length, 2)
  assert.equal(alphaHits[0].score, alphaHits[1].score, 'override workspaces.role-alpha.recency_days=0 должен отключить декей')

  const betaHits = memory.searchRole(beta, { query: 'память' })
  assert.equal(betaHits[0].id, betaIds.fresh, 'глобальный search.recency_days=30 действует и для роли')
  assert.equal(betaHits[1].id, betaIds.old)
})

test('p95 поиска не растёт: ранжирование не дороже базового порядка', (t) => {
  const store = tempStore(t)
  for (let index = 0; index < 300; index += 1) {
    store.insertEntry({
      kind: index % 3 === 0 ? 'fact' : 'doc',
      title: `Память ${index}`,
      text: `память проекта запись ${index} sqlite ${index % 7}`,
      status: 'verified',
      confidence: 1,
      createdAt: NOW - (index % 90) * DAY_MS,
      updatedAt: NOW - (index % 90) * DAY_MS,
      hash: `perf-${index}`,
    })
  }
  const neutral = Object.fromEntries(Object.keys(RANKING_CLASS_PRIORITY).map((key) => [key, 1]))
  const measure = (options) => {
    const samples = []
    for (let index = 0; index < 40; index += 1) {
      const start = performance.now()
      searchMemory(store, { query: 'память проекта sqlite', k: 10 }, { now: () => NOW, ...options })
      samples.push(performance.now() - start)
    }
    samples.sort((left, right) => left - right)
    return samples[Math.min(samples.length - 1, Math.ceil(samples.length * 0.95) - 1)]
  }
  // Разогрев JIT/SQLite-подготовки.
  measure({ recencyDays: 0, classPriority: neutral })
  const baseline = measure({ recencyDays: 0, classPriority: neutral })
  const ranked = measure({ recencyDays: 60, classPriority: RANKING_CLASS_PRIORITY })
  assert.ok(ranked < 100, `p95 ранжированного поиска слишком высок: ${ranked.toFixed(2)} мс`)
  assert.ok(ranked <= Math.max(baseline * 2, baseline + 15), `p95 вырос: ${baseline.toFixed(2)} → ${ranked.toFixed(2)} мс`)
})
