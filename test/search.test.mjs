/**
 * Тесты `memory.search`: FTS5 + bm25, топ-k, фильтры `kinds`/`status`/
 * `namespace`, отсечение `stale`, пометка `draft`, сниппет ≤ 300 символов,
 * пустой/невалидный запрос и отличие «ничего не найдено» от поломки БД.
 *
 * Запуск: `npm test` (это `node --test`).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { openStore } from '../lib/store.js'
import { DEFAULT_K, DEFAULT_SNIPPET_CHARS, DEFAULT_STATUS, SEARCH_STATUSES, searchMemory, searchMemoryAsync, toMatchQuery } from '../lib/search.js'

/** Открыть хранилище на временном каталоге; закрывается после теста. */
function tempStore(t, namespace = 'demo') {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-search-'))
  const store = openStore({ dbPath: dir, namespace })
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return store
}

/** Базовый набор записей: verified, draft, stale, decision и ответ. */
function seed(store) {
  const verified = store.insertEntry({
    kind: 'fact',
    title: 'Хранилище',
    text: 'Память проекта живёт в SQLite и переживает сессии',
    status: 'verified',
    confidence: 1,
    sourcePath: 'docs/storage.md',
  })
  const draft = store.insertEntry({
    kind: 'fact',
    title: 'Черновик',
    text: 'Память на FTS5 пока черновик',
    status: 'draft',
    confidence: 0.4,
  })
  const stale = store.insertEntry({
    kind: 'fact',
    title: 'Устаревшее',
    text: 'Устаревшая память проекта',
    status: 'stale',
    confidence: 1,
  })
  const decision = store.insertEntry({
    kind: 'decision',
    title: 'Решение',
    text: 'Поиск памяти делаем через FTS5',
    status: 'verified',
    confidence: 1,
    sourceRef: 'task/004',
  })
  const answer = store.insertEntry({
    kind: 'answer',
    title: 'Ответ',
    text: 'Память проекта на SQLite, ответ для агента',
    status: 'verified',
    confidence: 0.8,
  })
  return { verified, draft, stale, decision, answer }
}

test('контракт: дефолты и допустимые статусы', () => {
  assert.deepEqual(SEARCH_STATUSES, ['verified', 'all'])
  assert.equal(DEFAULT_STATUS, 'verified')
  assert.equal(DEFAULT_K, 10)
  assert.equal(DEFAULT_SNIPPET_CHARS, 300)
})

test('stale не возвращается никогда, ни при каком status', (t) => {
  const store = tempStore(t)
  const { stale } = seed(store)

  for (const status of ['verified', 'all']) {
    const results = searchMemory(store, { query: 'память', status })
    assert.ok(results.length > 0, `пусто для status=${status}`)
    assert.ok(!results.some((result) => result.id === stale.id), `stale попал в выдачу при status=${status}`)
  }
})

test('по умолчанию возвращаются только verified, draft — при status: all с пометкой', (t) => {
  const store = tempStore(t)
  const { draft } = seed(store)

  const verifiedOnly = searchMemory(store, { query: 'память' })
  assert.ok(verifiedOnly.length > 0)
  assert.ok(verifiedOnly.every((result) => result.status === 'verified'))
  assert.ok(!verifiedOnly.some((result) => result.id === draft.id), 'draft попал в выдачу по умолчанию')

  const all = searchMemory(store, { query: 'память', status: 'all' })
  const draftResult = all.find((result) => result.id === draft.id)
  assert.ok(draftResult, 'draft не найден при status: all')
  assert.equal(draftResult.status, 'draft', 'draft должен быть помечен статусом')
})

test('defaultStatus из конфига перекрывает дефолт инструмента', (t) => {
  const store = tempStore(t)
  const { draft } = seed(store)

  const results = searchMemory(store, { query: 'память' }, { defaultStatus: 'all' })
  assert.ok(results.some((result) => result.id === draft.id))
})

test('фильтр kinds сужает выдачу', (t) => {
  const store = tempStore(t)
  const { decision, draft } = seed(store)

  const decisions = searchMemory(store, { query: 'FTS5', status: 'all', kinds: ['decision'] })
  assert.deepEqual(decisions.map((result) => result.id), [decision.id])

  const facts = searchMemory(store, { query: 'FTS5', status: 'all', kinds: ['fact'] })
  assert.deepEqual(facts.map((result) => result.id), [draft.id])

  assert.deepEqual(searchMemory(store, { query: 'FTS5', kinds: [] }), [])
})

test('k ограничивает выборку, сортировка по score (bm25) по возрастанию', (t) => {
  const store = tempStore(t)
  seed(store)

  const all = searchMemory(store, { query: 'SQLite', status: 'all' })
  assert.ok(all.length >= 2)
  for (let index = 1; index < all.length; index += 1) {
    assert.ok(all[index - 1].score <= all[index].score, 'результаты не отсортированы по score')
    assert.ok(all[index].score <= 0, 'bm25 должен быть неположительным')
  }

  const limited = searchMemory(store, { query: 'SQLite', status: 'all', k: 1 })
  assert.equal(limited.length, 1)
  assert.equal(limited[0].id, all[0].id)
})

test('сниппет ≤ 300 символов, окно вокруг совпадения, без полного текста', (t) => {
  const store = tempStore(t)
  const longText = `Память проекта. ${'слово '.repeat(150)}конец`
  const { id } = store.insertEntry({ kind: 'doc', title: 'Длинный', text: longText, status: 'verified', confidence: 1 })

  const [result] = searchMemory(store, { query: 'слово', status: 'all' })
  assert.equal(result.id, id)
  assert.ok(result.snippet.length <= DEFAULT_SNIPPET_CHARS, `сниппет длиннее 300: ${result.snippet.length}`)
  assert.ok([...result.snippet].length <= DEFAULT_SNIPPET_CHARS)
  assert.ok(result.snippet.includes('слово'))
  assert.ok(result.snippet.endsWith('…'), 'длинный текст должен обрезаться многоточием')
  assert.equal(result.text, undefined, 'полный текст не должен попадать в результат')

  assert.deepEqual(Object.keys(result).sort(), [
    'confidence',
    'id',
    'score',
    'snippet',
    'source_path',
    'source_ref',
    'status',
    'title',
  ])

  const short = searchMemory(store, { query: 'слово', status: 'all' }, { snippetChars: 80 })
  assert.ok(short[0].snippet.length <= 80)
})

test('пустой и невалидный запрос дают пустой массив, а не исключение', (t) => {
  const store = tempStore(t)
  seed(store)

  for (const input of [
    { query: '' },
    { query: '   ' },
    { query: undefined },
    { query: 42 },
    {},
    undefined,
    null,
  ]) {
    assert.deepEqual(searchMemory(store, input), [], `запрос ${JSON.stringify(input)} должен дать []`)
  }
  for (const query of ['ИЛИ (', '"незакрытая', '*', 'AND']) {
    // Сырой FTS5-синтаксис проверяем на движке unicode61: лексический движок
    // санитайзит запрос и трактует пунктуацию как разделители.
    assert.deepEqual(searchMemory(store, { query, status: 'all' }, { engine: 'unicode61' }), [], `невалидный FTS5-запрос "${query}" должен дать []`)
  }
})

test('namespace фильтрует выдачу', (t) => {
  const store = tempStore(t)
  seed(store)

  assert.ok(searchMemory(store, { query: 'память', namespace: store.namespace }).length > 0)
  assert.deepEqual(searchMemory(store, { query: 'память', namespace: 'другой-воркспейс' }), [])
})

test('null в необязательных полях считается отсутствующим', (t) => {
  const store = tempStore(t)
  seed(store)

  const results = searchMemory(store, { query: 'память', k: null, kinds: null, status: null, namespace: null })
  assert.ok(results.length > 0)
  assert.ok(results.every((result) => result.status === 'verified'))
})

test('невалидные k/status/kinds/namespace — понятная ошибка контракта', (t) => {
  const store = tempStore(t)
  seed(store)

  assert.throws(() => searchMemory(store, { query: 'память', k: 0 }), /k должен быть целым/)
  assert.throws(() => searchMemory(store, { query: 'память', k: '2' }), /k должен быть целым/)
  assert.throws(() => searchMemory(store, { query: 'память', status: 'stale' }), /status должен быть/)
  assert.throws(() => searchMemory(store, { query: 'память', kinds: 'fact' }), /kinds должен быть массивом/)
  assert.throws(() => searchMemory(store, { query: 'память', namespace: '  ' }), /namespace/)
  assert.throws(() => searchMemory(store, 'память'), /memory\.search ждёт объект/)
})

test('toMatchQuery оборачивает слова в кавычки, пунктуация — разделитель', () => {
  assert.equal(toMatchQuery('dsh-memory'), '"dsh" "memory"')
  assert.equal(toMatchQuery('Схема: entries'), '"Схема" "entries"')
  assert.equal(toMatchQuery('https://example.com/docs'), '"https" "example" "com" "docs"')
  assert.equal(toMatchQuery('"незакрытая'), '"незакрытая"')
  assert.equal(toMatchQuery('ИЛИ ('), '"ИЛИ"')
  assert.equal(toMatchQuery('---'), '')
  assert.equal(toMatchQuery('   '), '')
})

test('естественные запросы с дефисом и двоеточием не бросают и находят записи', (t) => {
  const store = tempStore(t)
  const { id } = store.insertEntry({
    kind: 'doc',
    title: 'dsh-memory',
    text: 'Плагин dsh-memory: Схема: entries, sources, metrics. task-oriented документация. https://example.com/docs',
    status: 'verified',
    confidence: 1,
  })

  for (const query of ['dsh-memory', 'task-oriented', 'Схема: entries', 'https://example.com/docs']) {
    const results = searchMemory(store, { query })
    assert.ok(results.some((result) => result.id === id), `запрос "${query}" не нашёл запись`)
  }

  // Такие запросы не обязаны ничего находить, но и ронять ход не должны.
  for (const query of ['bogus:foo', 'title-Память', 'a-b', '---', '"незакрытая', 'ИЛИ (']) {
    assert.doesNotThrow(() => searchMemory(store, { query }), `запрос "${query}" бросил исключение`)
  }
  assert.deepEqual(searchMemory(store, { query: 'bogus:foo' }), [])

  // Прямой вызов хранилища тоже не должен падать на column-filter синтаксисе.
  assert.deepEqual(store.searchEntries('dsh-memory'), [])
})

test('поломка FTS не маскируется под «ничего не найдено»', (t) => {
  const store = tempStore(t)
  seed(store)
  store.database.exec('DROP TABLE entries_fts')
  store.database.exec('DROP TABLE entries_fts_lex')

  assert.throws(() => store.searchEntries('память'), /no such table: entries_fts/)
  assert.throws(() => searchMemory(store, { query: 'память' }), /no such table: entries_fts_lex/)
})

test('matchMode any находит запись при частичном совпадении слов', (t) => {
  const store = tempStore(t)
  store.insertEntry({
    kind: 'fact',
    title: 'Память',
    text: 'память проекта на sqlite',
    status: 'verified',
    confidence: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })

  // По умолчанию все слова обязательны: в записи нет «как» и «устроена».
  assert.deepEqual(searchMemory(store, { query: 'как устроена память проекта' }), [])

  const any = searchMemory(store, { query: 'как устроена память проекта' }, { matchMode: 'any' })
  assert.equal(any.length, 1)
  assert.equal(any[0].title, 'Память')
})

test('searchMemoryAsync: уже отменённый signal → AbortError', async (t) => {
  const store = tempStore(t)
  store.insertEntry({
    kind: 'fact',
    title: 'Память',
    text: 'память проекта',
    status: 'verified',
    confidence: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => searchMemoryAsync(store, { query: 'память' }, { signal: controller.signal }),
    (error) => error?.name === 'AbortError',
  )
})

test('searchMemoryAsync: отмена во время канала → AbortError, не FTS-fallback', async (t) => {
  const store = tempStore(t)
  const controller = new AbortController()
  const channel = {
    name: 'slow',
    search({ signal } = {}) {
      return new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }, { once: true })
      })
    },
  }
  setTimeout(() => controller.abort(), 20)
  await assert.rejects(
    () => searchMemoryAsync(store, { query: 'память' }, { channels: [channel], signal: controller.signal }),
    (error) => error?.name === 'AbortError',
  )
})
