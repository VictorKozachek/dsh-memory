/**
 * Нейтральное ранжирование в сравнительных прогонах бенчмарка (задача 073).
 *
 * После merge 056 `compareBenchmark` гонял движки с production-ранжированием
 * (recency × класс × статус × title-boost), и порядок top-k зависел не от
 * лексики, а от весов — сравнение `lexical ≥ unicode61` инвертировалось на
 * текущем корпусе. Здесь проверяется, что:
 * - `ranking: false` оставляет только базовую релевантность канала;
 * - `runBenchmark`/`compareBenchmark` умеют нейтральный режим;
 * - `compareBenchmark` всегда сравнивает движки нейтрально;
 * - производственное поведение (ранжирование по умолчанию) не изменилось.
 *
 * Запуск: `npm test` (это `node --test`).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  BENCH_QUESTIONS_FILE,
  BENCH_WORKSPACE,
  compareBenchmark,
  createBenchStore,
  loadBenchQuestions,
  runBenchmark,
} from '../lib/benchmark.js'
import { buildMemoryBlock } from '../lib/inject.js'
import { buildLexMatch, searchMemory } from '../lib/search.js'
import { openStore } from '../lib/store.js'

const DAY_MS = 24 * 60 * 60 * 1_000

/** Открыть временное хранилище и удалить его после теста. */
function tempStore(t, now = Date.now()) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-neutral-'))
  const store = openStore({ dbPath: dir, namespace: 'demo', now: () => now })
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return store
}

/** Вставить запись с разумными дефолтами. */
function add(store, overrides = {}) {
  return store.insertEntry({
    kind: 'fact',
    class: 'facts',
    title: 'Запись',
    text: 'память проекта на sqlite',
    status: 'verified',
    confidence: 1,
    ...overrides,
  })
}

/** Найти результат по id. */
function byId(rows, id) {
  return rows.find((row) => row.id === id)
}

test('ranking:false — recency не влияет на score и порядок', (t) => {
  const now = Date.UTC(2026, 11, 10, 12, 0, 0)
  const store = tempStore(t, now)
  // Одинаковый текст → равный bm25; hash задан явно, иначе дедуп склеит записи.
  // kind 'doc' без TTL: старая запись должна доходить до ранжирования.
  const old = add(store, { kind: 'doc', hash: 'old', createdAt: now - 365 * DAY_MS, updatedAt: now - 365 * DAY_MS })
  const fresh = add(store, { kind: 'doc', hash: 'fresh', createdAt: now, updatedAt: now })

  const ranked = searchMemory(store, { query: 'память' }, { now: () => now })
  assert.equal(ranked[0].id, fresh.id, 'с ранжированием свежая запись выше')
  assert.ok(ranked[0].score < ranked[1].score, 'recency меняет score')

  const neutral = searchMemory(store, { query: 'память' }, { now: () => now, ranking: false })
  assert.equal(neutral.length, 2)
  assert.equal(byId(neutral, old.id).score, byId(neutral, fresh.id).score, 'без ранжирования score равны')
  // Нейтральный порядок не зависит от часов: другая дата даёт тот же результат.
  const later = searchMemory(store, { query: 'память' }, { now: () => now + 10 * 365 * DAY_MS, ranking: false })
  assert.deepEqual(later.map((row) => row.id), neutral.map((row) => row.id))
  assert.deepEqual(later.map((row) => row.score), neutral.map((row) => row.score))
})

test('ranking:false — класс и статус не меняют score и порядок', (t) => {
  const now = Date.UTC(2026, 11, 10, 12, 0, 0)
  const store = tempStore(t, now)
  // Одинаковый текст/заголовок: bm25 равен, различаются только класс и статус.
  const card = add(store, { hash: 'card', kind: 'fact', class: 'cards', status: 'draft', title: 'Запись' })
  const decision = add(store, { hash: 'decision', kind: 'fact', class: 'decisions', status: 'verified', title: 'Запись' })

  const ranked = searchMemory(store, { query: 'память', status: 'all' }, { now: () => now })
  assert.equal(ranked[0].id, decision.id, 'с ранжированием decisions/verified выше')
  assert.ok(byId(ranked, decision.id).score < byId(ranked, card.id).score)

  const neutral = searchMemory(store, { query: 'память', status: 'all' }, { now: () => now, ranking: false })
  assert.equal(neutral.length, 2)
  assert.equal(byId(neutral, decision.id).score, byId(neutral, card.id).score, 'без ранжирования класс/статус не влияют')
})

test('ranking:false — score равен базовому bm25 (ни title-boost, ни весов)', (t) => {
  const now = Date.UTC(2026, 11, 10, 12, 0, 0)
  const store = tempStore(t, now)
  add(store, { title: 'Запись' })
  const exact = add(store, { title: 'память проекта', text: 'память проекта на sqlite', hash: 'exact' })

  // База — то, что вернул FTS до всякого ранжирования.
  const raw = store.searchLex(buildLexMatch('память проекта'), { limit: 10 })
  const neutral = searchMemory(store, { query: 'память проекта' }, { now: () => now, ranking: false })
  assert.deepEqual(neutral.map((row) => row.id), raw.map((row) => row.id), 'нейтральный порядок — базовый bm25')
  for (const row of neutral) {
    assert.equal(row.score, raw.find((base) => base.id === row.id).score, 'нейтральный score — без множителей')
  }

  // Производственное поведение прежнее: точный заголовок получает буст.
  const ranked = searchMemory(store, { query: 'память проекта' }, { now: () => now })
  assert.equal(ranked[0].id, exact.id)
  assert.notEqual(byId(ranked, exact.id).score, raw.find((base) => base.id === exact.id).score)
})

test('buildMemoryBlock прокидывает ranking:false в поиск', (t) => {
  const now = Date.UTC(2026, 11, 10, 12, 0, 0)
  const store = tempStore(t, now)
  // Первой вставлена карточка: базовая релевантность у записей одинаковая.
  add(store, { hash: 'card', kind: 'fact', class: 'cards', title: 'Карточка', text: 'память проекта', sourcePath: 'docs/card.md' })
  add(store, { hash: 'decision', kind: 'decision', class: 'decisions', title: 'Решение', text: 'память проекта', sourcePath: 'docs/decision.md' })

  const ranked = buildMemoryBlock(store, 'память проекта', { env: {}, now: () => now })
  assert.ok(ranked.block)
  assert.match(ranked.block.split('\n')[0], /Решение/u, 'по умолчанию decisions выше cards')

  const neutral = buildMemoryBlock(store, 'память проекта', { env: {}, now: () => now, ranking: false })
  assert.ok(neutral.block)
  assert.match(neutral.block.split('\n')[0], /Карточка/u, 'нейтрально — порядок вставки/базовой релевантности')
})

test('runBenchmark: по умолчанию ранжирование включено, ranking:false — нейтральный прогон', () => {
  const questions = loadBenchQuestions(BENCH_QUESTIONS_FILE)
  const ranked = createBenchStore()
  const neutral = createBenchStore()
  try {
    const withRanking = runBenchmark({ store: ranked.store, workspace: BENCH_WORKSPACE, questions })
    const withoutRanking = runBenchmark({ store: neutral.store, workspace: BENCH_WORKSPACE, questions, ranking: false })
    assert.equal(withRanking.ranking, true, 'production-прогон остаётся с ранжированием')
    assert.equal(withoutRanking.ranking, false)
    assert.equal(withoutRanking.questions, 20)
    // Нейтральный прогон детерминирован: повтор на свежем store даёт те же числа.
    const again = createBenchStore()
    try {
      const repeat = runBenchmark({ store: again.store, workspace: BENCH_WORKSPACE, questions, ranking: false })
      assert.equal(repeat.hitRate, withoutRanking.hitRate)
      assert.equal(repeat.tokensAfter, withoutRanking.tokensAfter)
      assert.deepEqual(repeat.perQuestion.map((item) => [item.id, item.relevant]), withoutRanking.perQuestion.map((item) => [item.id, item.relevant]))
    } finally {
      again.dispose()
    }
  } finally {
    ranked.dispose()
    neutral.dispose()
  }
})

test('compareBenchmark сравнивает движки нейтрально и не зависит от ранжирования', () => {
  const comparison = compareBenchmark({ workspace: BENCH_WORKSPACE, questions: loadBenchQuestions() })
  assert.equal(comparison.lexical.ranking, false, 'lexical-прогон должен быть нейтральным')
  assert.equal(comparison.unicode61.ranking, false, 'unicode61-прогон должен быть нейтральным')
  assert.equal(comparison.lexical.questions, 20)
  assert.equal(comparison.unicode61.questions, 20)
  assert.ok(
    comparison.lexical.hitRate >= comparison.unicode61.hitRate,
    `lexical ${comparison.lexical.hitRate} < unicode61 ${comparison.unicode61.hitRate}`,
  )
  // Те же числа, что даёт прямой нейтральный прогон: compareBenchmark не
  // подмешивает производственное ранжирование.
  const bench = createBenchStore()
  try {
    const lexical = runBenchmark({ store: bench.store, workspace: BENCH_WORKSPACE, questions: loadBenchQuestions(), engine: 'lexical', ranking: false })
    assert.equal(comparison.lexical.hitRate, lexical.hitRate)
    assert.equal(comparison.lexical.tokensAfter, lexical.tokensAfter)
  } finally {
    bench.dispose()
  }
})
