/**
 * Тесты хранилища: открытие по пути из конфига, WAL, идемпотентные миграции,
 * схема, вставка/выборка, FTS5 с синхронизацией триггерами, изоляция namespace
 * и повторное открытие.
 *
 * Запуск: `npm test` (это `node --test`).
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { SCHEMA_VERSION, WORKER_BUSY_TIMEOUT_MS, MemoryAccessError, databaseFile, entryHash, openStore } from '../lib/store.js'
import { memoryStats } from '../lib/metrics.js'
import { stemText } from '../lib/stemmer.js'

/** Временный каталог на тест; удаляется после него. */
function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-store-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Открыть хранилище на временном каталоге и закрыть после теста. */
function openTempStore(t, namespace = 'demo') {
  const dir = tempDir(t)
  const store = openStore({ dbPath: dir, namespace, now: () => 1_000 })
  t.after(() => store.close())
  return { dir, store }
}

test('открывает БД по пути из конфига и включает WAL', (t) => {
  const { dir, store } = openTempStore(t)

  assert.equal(store.namespace, 'demo')
  assert.equal(store.file, databaseFile(dir, 'demo'))
  assert.ok(existsSync(store.file), 'файл БД не создан')
  assert.equal(store.database.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
  assert.equal(store.database.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION)
})

test('создаёт каталог 0700 и файл БД 0600', (t) => {
  const dir = join(tempDir(t), 'memory')
  const store = openStore({ dbPath: dir, namespace: 'demo' })
  t.after(() => store.close())
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.equal(statSync(store.file).mode & 0o777, 0o600)
})

test('БД 444 при своём uid: авто-фикс до 0600 и запись проходит', (t) => {
  const { dir, store } = openTempStore(t)
  const file = store.file
  store.close()
  chmodSync(file, 0o444)

  const reopened = openStore({ dbPath: dir, namespace: 'demo' })
  t.after(() => reopened.close())
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const { id } = reopened.insertEntry({ kind: 'fact', title: 'после фикса', text: 'пишется' })
  assert.ok(id > 0)
})

test('чужая БД: MemoryAccessError MEMORY_DB_READONLY без сырого SQLite-текста', (t) => {
  const { dir, store } = openTempStore(t)
  const file = store.file
  store.close()

  const descriptor = Object.getOwnPropertyDescriptor(process, 'getuid')
  if (descriptor === undefined || descriptor.configurable === false) {
    t.skip('process.getuid нельзя переопределить в этом рантайме')
    return
  }
  Object.defineProperty(process, 'getuid', { configurable: true, value: () => 99_999 })
  try {
    assert.throws(
      () => openStore({ dbPath: dir, namespace: 'demo' }),
      (error) => error instanceof MemoryAccessError
        && error.code === 'MEMORY_DB_READONLY'
        && error.path === file
        && !/attempt to write a readonly database/u.test(error.message),
    )
  } finally {
    Object.defineProperty(process, 'getuid', descriptor)
  }
})

test('схема содержит sources, entries, entries_fts, metrics и уникальный hash', (t) => {
  const { store } = openTempStore(t)

  const tables = store.database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name)
  for (const table of ['sources', 'entries', 'entries_fts', 'entries_fts_lex', 'entries_fts_trigram', 'metrics']) {
    assert.ok(tables.includes(table), `нет таблицы ${table}`)
  }

  const columns = store.database.prepare('PRAGMA table_info(entries)').all().map((column) => column.name)
  for (const column of ['namespace', 'kind', 'title', 'text', 'title_lex', 'text_lex', 'status', 'confidence', 'source_path', 'source_ref', 'author', 'created_at', 'updated_at', 'hash']) {
    assert.ok(columns.includes(column), `нет колонки entries.${column}`)
  }

  const uniqueIndexes = store.database
    .prepare('PRAGMA index_list(entries)')
    .all()
    .filter((index) => index.unique === 1)
  const hashIndexed = uniqueIndexes.some((index) =>
    store.database.prepare(`PRAGMA index_info("${index.name}")`).all().some((column) => column.name === 'hash'))
  assert.ok(hashIndexed, 'hash должен быть уникальным')

  const triggers = store.database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'entries' ORDER BY name")
    .all()
    .map((row) => row.name)
  assert.deepEqual(triggers, [
    'entries_fts_delete',
    'entries_fts_insert',
    'entries_fts_lex_delete',
    'entries_fts_lex_insert',
    'entries_fts_lex_update',
    'entries_fts_trigram_delete',
    'entries_fts_trigram_insert',
    'entries_fts_trigram_update',
    'entries_fts_update',
  ])
})

test('вставка и выборка записи по id и по хэшу', (t) => {
  const { store } = openTempStore(t)

  const { id, hash } = store.insertEntry({
    kind: 'fact',
    title: 'Хранилище',
    text: 'Память проекта живёт в SQLite',
    sourcePath: 'docs/storage.md',
    sourceRef: 'task/002',
    author: 'session-1',
    confidence: 0.8,
  })
  const expectedHash = entryHash('fact', 'Хранилище', 'Память проекта живёт в SQLite')
  assert.equal(hash, expectedHash)

  const entry = store.getEntry(id)
  assert.equal(entry.id, id)
  assert.equal(entry.namespace, 'demo')
  assert.equal(entry.title, 'Хранилище')
  assert.equal(entry.status, 'draft')
  assert.equal(entry.confidence, 0.8)
  assert.equal(entry.source_path, 'docs/storage.md')
  assert.equal(entry.source_ref, 'task/002')
  assert.equal(entry.author, 'session-1')
  assert.equal(entry.created_at, 1_000)
  assert.equal(entry.updated_at, 1_000)

  assert.equal(store.findEntryByHash(hash).id, id)
  assert.equal(store.findEntryByHash(entryHash('fact', 'нет', 'такой')), null)
})

test('дубликат по hash не вставляется', (t) => {
  const { store } = openTempStore(t)
  const entry = { kind: 'fact', title: 'Дубль', text: 'одна и та же запись' }

  store.insertEntry(entry)
  assert.throws(() => store.insertEntry(entry), /UNIQUE constraint failed: entries\.hash/)
})

test('FTS5 находит запись и синхронизируется с entries', (t) => {
  const { store } = openTempStore(t)
  const { id } = store.insertEntry({ kind: 'doc', title: 'Память проекта', text: 'долгосрочная память на sqlite' })

  const found = store.searchEntries('sqlite')
  assert.equal(found.length, 1)
  assert.equal(found[0].id, id)
  assert.ok(found[0].score <= 0, 'bm25 должен быть неположительным')

  // UPDATE и DELETE идут мимо методов хранилища — работают триггеры FTS5.
  store.database.prepare('UPDATE entries SET text = ? WHERE id = ?').run('долгосрочная память на postgres', id)
  assert.equal(store.searchEntries('sqlite').length, 0)
  assert.equal(store.searchEntries('postgres').length, 1)

  store.database.prepare('DELETE FROM entries WHERE id = ?').run(id)
  assert.equal(store.searchEntries('postgres').length, 0)
  assert.equal(store.getEntry(id), null)
})

test('пустой и невалидный запрос дают пустой массив, а не исключение', (t) => {
  const { store } = openTempStore(t)
  store.insertEntry({ kind: 'fact', title: 'Строка', text: 'текст для поиска' })

  assert.deepEqual(store.searchEntries(''), [])
  assert.deepEqual(store.searchEntries('   '), [])
  assert.deepEqual(store.searchEntries('текст ИЛИ ('), [])
})

test('namespace изолирует запись, выборку и поиск', (t) => {
  const dir = tempDir(t)
  assert.notEqual(databaseFile(dir, 'alpha'), databaseFile(dir, 'beta'), 'у namespace должен быть свой файл')
  const store = openStore({ dbPath: dir, namespace: 'alpha' })
  t.after(() => store.close())

  const own = store.insertEntry({ kind: 'fact', title: 'Альфа', text: 'секрет альфы' })
  // Чужая запись в том же файле — как если бы БД открыли под другим namespace.
  // Пишем мимо API: снаружи такие строки может оставить CLI или будущая общая БД.
  const foreignHash = entryHash('fact', 'Бета', 'секрет беты')
  const foreignId = Number(store.database
    .prepare(`
      INSERT INTO entries (namespace, kind, title, text, status, confidence, created_at, updated_at, hash)
      VALUES ('beta', 'fact', 'Бета', 'секрет беты', 'draft', 0, 1, 1, ?)
    `)
    .run(foreignHash).lastInsertRowid)

  // Строка чужая, но FTS-триггер её проиндексировал — фильтр namespace обязателен.
  assert.equal(store.database.prepare('SELECT namespace FROM entries WHERE id = ?').get(foreignId).namespace, 'beta')
  assert.equal(store.getEntry(own.id).title, 'Альфа')
  assert.equal(store.database.prepare('SELECT namespace FROM entries WHERE id = ?').get(own.id).namespace, 'alpha')
  assert.equal(store.getEntry(foreignId), null, 'чужая запись видна по id')
  assert.equal(store.findEntryByHash(foreignHash), null, 'чужая запись видна по hash')

  assert.equal(store.searchEntries('альфы').length, 1)
  assert.equal(store.searchEntries('беты').length, 0, 'поиск видит чужой namespace')
})

test('sources обновляется по пути и читается обратно', (t) => {
  const { store } = openTempStore(t)

  store.upsertSource({ path: 'README.md', sha256: 'first', mtime: 10, indexedAt: 20 })
  store.upsertSource({ path: 'README.md', sha256: 'second', mtime: 30, indexedAt: 40 })

  const source = store.getSource('README.md')
  assert.equal(source.sha256, 'second')
  assert.equal(source.mtime, 30)
  assert.equal(source.indexed_at, 40)
  assert.equal(store.getSource('docs/none.md'), null)
})

test('повторное открытие видит данные и не повторяет миграции', (t) => {
  const dir = tempDir(t)
  const file = databaseFile(dir, 'reopen')

  const first = openStore({ dbPath: dir, namespace: 'reopen', now: () => 5_000 })
  const { id } = first.insertEntry({ kind: 'answer', title: 'Вопрос', text: 'ответ, который должен пережить перезапуск' })
  const triggersBefore = first.database.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'").get().n
  first.close()

  const second = openStore({ dbPath: dir, namespace: 'reopen' })
  t.after(() => second.close())

  assert.equal(second.file, file)
  assert.equal(second.getEntry(id).text, 'ответ, который должен пережить перезапуск')
  assert.equal(second.database.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION)
  const triggersAfter = second.database.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'").get().n
  assert.equal(triggersAfter, triggersBefore, 'миграция применилась повторно')

  second.close()
  assert.doesNotThrow(() => second.close(), 'повторное закрытие должно быть безопасным')
})

test('databaseFile раскрывает ~ и не выпускает путь за каталог', () => {
  assert.equal(databaseFile('/base', 'dsh-memory'), '/base/dsh-memory.db')
  assert.equal(databaseFile('~/.dsh/memory', 'ws'), join(homedir(), '.dsh/memory/ws.db'))
  assert.equal(databaseFile('/base', 'a/b'), '/base/a_b.db')
  assert.equal(databaseFile('/base', '../evil'), '/base/__evil.db')
  assert.throws(() => databaseFile('/base', '   '), /namespace/)
  assert.throws(() => databaseFile('   ', 'ws'), /dbPath/)
})

test('openStore создаёт каталог БД, даже если его не было', (t) => {
  const dir = tempDir(t)
  const nested = join(dir, 'nested', 'memory')
  const store = openStore({ dbPath: nested, namespace: 'ws' })
  t.after(() => store.close())

  assert.equal(store.file, join(nested, 'ws.db'))
  assert.ok(existsSync(nested))
  assert.ok(existsSync(store.file))
})

test('backfill открытия: 10k застеммленных строк не сканируются/stem-ятся, <100 мс', (t) => {
  const dir = tempDir(t)
  const store = openStore({ dbPath: dir, namespace: 'demo', now: () => 1_000 })
  const insert = store.database.prepare(`
    INSERT INTO entries (namespace, kind, title, text, title_lex, text_lex, status, confidence, created_at, updated_at, hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const title = 'Индексатор обходит файлы'
  const titleLex = stemText(title)
  const text = 'Индексатор обходит файлы проекта и сохраняет память'
  const textLex = stemText(text)
  store.database.exec('BEGIN')
  for (let index = 0; index < 10_000; index += 1) {
    insert.run('demo', 'doc', title, `${text} ${index}`, titleLex, textLex, 'verified', 1, 1, 1, `hash-${index}`)
  }
  store.database.exec('COMMIT')
  store.close()

  // Меряем в отдельном процессе: 10k строк — acceptance-контракт 039,
  // а общий тест-раннер даёт планировочный шум. Берём лучшее из трёх
  // открытий в чистом процессе, чтобы проверять именно openStore/backfill.
  const storeUrl = new URL('../lib/store.js', import.meta.url).href
  const script = `
    import { openStore } from ${JSON.stringify(storeUrl)}
    const times = []
    for (let i = 0; i < 3; i += 1) {
      const started = performance.now()
      const store = openStore({ dbPath: ${JSON.stringify(dir)}, namespace: 'demo', now: () => 1000 })
      times.push(performance.now() - started)
      store.close()
    }
    console.log(JSON.stringify({ times, best: Math.min(...times) }))
  `
  const measured = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }))
  assert.ok(measured.best < 100, `лучшее открытие ${measured.best.toFixed(1)} мс ≥ 100 (${measured.times.map((value) => value.toFixed(1)).join(', ')})`)
  const reopened = openStore({ dbPath: dir, namespace: 'demo', now: () => 1_000 })
  t.after(() => reopened.close())
  assert.equal(reopened.database.prepare('SELECT count(*) AS count FROM entries').get().count, 10_000)
})

test('busy_timeout host=250мс, worker=5000мс; BUSY метрика пропускается быстро', (t) => {
  assert.equal(WORKER_BUSY_TIMEOUT_MS, 5_000)
  const dir = tempDir(t)
  const holder = openStore({ dbPath: dir, namespace: 'demo' })
  const writer = openStore({ dbPath: dir, namespace: 'demo' })
  t.after(() => { try { holder.close() } catch {} ; try { writer.close() } catch {} })
  assert.equal(Number(writer.database.prepare('PRAGMA busy_timeout').get().timeout), 250)
  holder.database.exec('BEGIN IMMEDIATE')
  const started = performance.now()
  const recorded = writer.recordMetric('search', { hits: 0 })
  const elapsed = performance.now() - started
  holder.database.exec('ROLLBACK')
  assert.equal(recorded, false)
  assert.ok(elapsed < 1_000, `запись метрики ждала ${elapsed.toFixed(0)} мс`)
})

test('readOnly: существующая БД читается без миграций/chmod; запись запрещена', (t) => {
  const dir = tempDir(t)
  const store = openStore({ dbPath: dir, namespace: 'demo' })
  store.insertEntry({ kind: 'fact', title: 'A', text: 'текст', status: 'verified', confidence: 1 })
  store.close()
  const before = statSync(databaseFile(dir, 'demo')).mode & 0o777
  const readOnly = openStore({ dbPath: dir, namespace: 'demo', readOnly: true })
  t.after(() => readOnly.close())
  assert.equal(readOnly.countEntries(), 1)
  assert.throws(() => readOnly.insertEntry({ kind: 'fact', title: 'B', text: 'b', status: 'draft' }), /readonly|read-only|query_only/iu)
  assert.equal(statSync(databaseFile(dir, 'demo')).mode & 0o777, before)
})

test('readOnly не создаёт отсутствующую БД', (t) => {
  const dir = tempDir(t)
  assert.throws(() => openStore({ dbPath: dir, namespace: 'missing', readOnly: true }), /не найдена/u)
  assert.equal(existsSync(databaseFile(dir, 'missing')), false)
})

test('миграция v5: индекс (namespace, source_path, author) и SEARCH по нему', (t) => {
  const { store } = openTempStore(t)

  const index = store.database
    .prepare('PRAGMA index_list(entries)')
    .all()
    .find((row) => row.name === 'entries_source_lookup')
  assert.ok(index, 'нет индекса entries_source_lookup (миграция v5)')
  const columns = store.database.prepare('PRAGMA index_info(entries_source_lookup)').all().map((row) => row.name)
  assert.deepEqual(columns, ['namespace', 'source_path', 'author'])

  const plan = store.database
    .prepare("EXPLAIN QUERY PLAN SELECT count(*) FROM entries WHERE namespace = ? AND source_path = ? AND author = 'indexer'")
    .all('demo', 'docs/a.md')
    .map((row) => row.detail)
    .join(' | ')
  assert.match(plan, /SEARCH entries USING (COVERING )?INDEX entries_source_lookup/, `countIndexedChunks сканирует entries: ${plan}`)
})

test('readOnly: поиск и статистика работают, мутации — MemoryAccessError', (t) => {
  const dir = tempDir(t)
  const writer = openStore({ dbPath: dir, namespace: 'demo', now: () => 1_000 })
  writer.insertEntry({ kind: 'fact', title: 'Память', text: 'память проекта на SQLite', status: 'verified', confidence: 1 })
  writer.recordMetric('search', { query_hash: 'hash', hits: 1, latency_ms: 1 })
  writer.close()
  const file = databaseFile(dir, 'demo')
  const before = statSync(file).size

  const readOnly = openStore({ dbPath: dir, namespace: 'demo', readOnly: true })
  t.after(() => readOnly.close())
  assert.equal(readOnly.readOnly, true)
  assert.equal(readOnly.countEntries(), 1)
  assert.equal(readOnly.searchEntries('SQLite').length, 1)
  const stats = memoryStats(readOnly)
  assert.equal(stats.entries, 1)
  assert.equal(stats.search_count, 1)

  const mutations = [
    () => readOnly.insertEntry({ kind: 'fact', title: 'B', text: 'b' }),
    () => readOnly.updateEntry(1, { status: 'stale' }),
    () => readOnly.upsertSource({ path: 'x.md', sha256: 'x' }),
    () => readOnly.deleteSource('x.md'),
    () => readOnly.staleIndexedChunks('x.md', 1),
    () => readOnly.invalidateBySource({ path: 'x.md' }),
    () => readOnly.recordMetric('search', {}),
    () => readOnly.transaction(() => 1),
    () => readOnly.vacuum(),
  ]
  for (const mutate of mutations) {
    assert.throws(mutate, (error) => error instanceof MemoryAccessError && error.code === 'MEMORY_DB_READONLY')
  }
  assert.equal(statSync(file).size, before, 'read-only store изменил файл БД')
})

test('readOnly не создаёт каталог для отсутствующего namespace', (t) => {
  const dir = join(tempDir(t), 'memory')
  assert.throws(
    () => openStore({ dbPath: dir, namespace: 'ghost', readOnly: true }),
    (error) => error instanceof MemoryAccessError && error.code === 'MEMORY_DB_READONLY',
  )
  assert.equal(existsSync(dir), false, 'read-only создал каталог БД')
})
