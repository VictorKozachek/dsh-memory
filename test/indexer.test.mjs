/**
 * Тесты индексатора и CLI: обход воркспейса, фильтры секретов, чанкование по
 * `##` с лимитом токенов, инкрементальность по `sha256` + `mtime` и команда
 * `dsh-memory index`.
 *
 * Запуск: `npm test` (это `node --test`).
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { chunkMarkdown, containsSecret, estimateTokens, indexWorkspace, isSecretPath, walkMarkdown } from '../lib/indexer.js'
import { invalidateMemory } from '../lib/invalidate.js'
import { queryHash, recordSearchMetric } from '../lib/metrics.js'
import { openStore } from '../lib/store.js'
import { writeMemory } from '../lib/write.js'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const cliBin = join(rootDir, 'bin/dsh-memory.js')

const README = `# Проект памяти

Введение: память проекта живёт в SQLite.

## Установка

Плагин ставится в профиль DSH как bundle.

## Поиск

Поиск идёт по FTS5 без модели.
`

const GUIDE = `# Руководство

## Раздел

Текст раздела руководства.
`

/** Временный каталог на тест; удаляется после него. */
function tempDir(t, prefix = 'dsh-memory-index-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Записать файл фикстуры, создав каталоги. */
function writeFile(root, path, content) {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  return file
}

/**
 * Фикстурный воркспейс: два полезных markdown-файла, служебные каталоги,
 * секреты по имени и по содержимому.
 */
function buildWorkspace(t) {
  const root = tempDir(t)
  writeFile(root, 'README.md', README)
  writeFile(root, 'docs/guide.md', GUIDE)
  writeFile(root, 'docs/notes.txt', 'это не markdown и индексироваться не должно\n')

  for (const directory of ['.git', 'node_modules', 'dist', 'build', 'tmp', '.cache', 'worktrees/001']) {
    writeFile(root, `${directory}/README.md`, '# Служебный файл\n\n## Раздел\n\nне индексируется\n')
  }

  // Секреты по имени файла и по содержимому.
  writeFile(root, 'docs/api-secret.md', '# Секрет\n\nтекст\n')
  writeFile(root, 'docs/credentials.md', '# Доступы\n\nтекст\n')
  writeFile(root, '.git-credentials', 'https://user:pass@example.com\n')
  writeFile(root, 'secrets/prod.env', 'API_KEY=1\n')
  writeFile(root, 'docs/private-key.md', '# Ключ\n\n-----BEGIN RSA PRIVATE KEY-----\nMIIExample\n')
  writeFile(root, 'docs/github-token.md', '# Токен\n\nghp_abcdefghijklmnopqrstuvwxyz0123456789\n')
  writeFile(root, 'docs/openai-key.md', '# Ключ API\n\nsk-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKL\n')
  writeFile(root, 'docs/aws.md', '# AWS\n\nAKIAIOSFODNN7EXAMPLE\n')
  return root
}

/** Открыть хранилище на временном каталоге и закрыть после теста. */
function openTempStore(t, namespace = 'demo') {
  const store = openStore({ dbPath: tempDir(t, 'dsh-memory-db-'), namespace })
  t.after(() => store.close())
  return store
}

test('walkMarkdown обходит *.md и пропускает служебные каталоги', (t) => {
  const root = buildWorkspace(t)
  assert.deepEqual(walkMarkdown(root), [
    'README.md',
    'docs/api-secret.md',
    'docs/aws.md',
    'docs/credentials.md',
    'docs/github-token.md',
    'docs/guide.md',
    'docs/openai-key.md',
    'docs/private-key.md',
  ])
})

test('indexWorkspace индексирует документы и заводит провенанс', (t) => {
  const root = buildWorkspace(t)
  const store = openTempStore(t)
  const summary = indexWorkspace({ workspace: root, store, now: () => 1_000 })

  assert.equal(summary.files, 8)
  assert.equal(summary.indexed, 2)
  assert.equal(summary.unchanged, 0)
  assert.equal(summary.skipped, 6)
  assert.equal(summary.chunks, 4)
  assert.deepEqual(summary.failed, [])
  assert.equal(summary.namespace, 'demo')

  const paths = store.database
    .prepare('SELECT DISTINCT source_path FROM entries ORDER BY source_path')
    .all()
    .map((row) => row.source_path)
  assert.deepEqual(paths, ['README.md', 'docs/guide.md'])

  const titles = store.database.prepare('SELECT title FROM entries').all().map((row) => row.title).sort()
  assert.deepEqual(titles, [
    'README.md → Поиск',
    'README.md → Проект памяти',
    'README.md → Установка',
    'docs/guide.md → Раздел',
  ])

  const meta = store.database.prepare('SELECT DISTINCT kind, status, confidence, author FROM entries').all().map((row) => ({ ...row }))
  assert.deepEqual(meta, [{ kind: 'doc', status: 'verified', confidence: 1, author: 'indexer' }])

  const source = store.getSource('README.md')
  assert.equal(typeof source.sha256, 'string')
  assert.equal(source.indexed_at, 1_000)
  assert.equal(store.getSource('docs/notes.txt'), null)
})

test('секреты не попадают в индекс и перечислены в отчёте', (t) => {
  const root = buildWorkspace(t)
  const store = openTempStore(t)
  const summary = indexWorkspace({ workspace: root, store })

  assert.deepEqual(summary.secrets.sort(), [
    'docs/api-secret.md',
    'docs/aws.md',
    'docs/credentials.md',
    'docs/github-token.md',
    'docs/openai-key.md',
    'docs/private-key.md',
  ])
  for (const path of summary.secrets) {
    assert.equal(store.getSource(path), null, `источник ${path} попал в индекс`)
    assert.equal(store.database.prepare('SELECT count(*) AS n FROM entries WHERE source_path = ?').get(path).n, 0)
  }
})

test('фильтры секретов: имена файлов и маркеры в тексте', () => {
  for (const path of ['.env', 'prod.env', 'config/prod.env', 'docs/api-secret.md', 'credentials.json', '.git-credentials']) {
    assert.ok(isSecretPath(path), `путь ${path} должен считаться секретом`)
  }
  assert.ok(!isSecretPath('README.md'))
  assert.ok(!isSecretPath('docs/guide.md'))

  assert.ok(containsSecret('-----BEGIN RSA PRIVATE KEY-----'))
  assert.ok(containsSecret('token ghp_abcdefghijklmnopqrstuvwxyz0123456789'))
  assert.ok(containsSecret('key sk-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKL'))
  assert.ok(containsSecret('AKIAIOSFODNN7EXAMPLE'))
  // Ложных срабатываний на обычном тексте быть не должно.
  assert.ok(!containsSecret('task-oriented и risk-management — обычная документация'))
})

test('упоминания паттернов в прозе не считаются секретами', () => {
  const prose = [
    'фильтр ищет -----BEGIN, ghp_, sk-, AKIA',
    'README описывает `-----BEGIN`, `ghp_`, `sk-`, `AKIA`',
    'PEM-заголовок `-----BEGIN RSA PRIVATE KEY-----`, `ghp_` + 36 символов, `sk-` + 48 символов, `AKIA` + 16 заглавных',
    'regex: /-----BEGIN/ и /ghp_/ и /sk-/ и /AKIA/ — это описание фильтра',
    'Ключ `AKIA` + 16 заглавных — это формат, а не ключ',
  ]
  for (const text of prose) {
    assert.equal(containsSecret(text), false, `ложное срабатывание на: ${text}`)
  }
})

test('ключи в inline-code, списках и fenced-блоках по-прежнему ловятся', () => {
  // PEM опознаётся в начале строки (в том числе с отступом), но не посреди прозы.
  assert.equal(containsSecret(`пример: \`ghp_${'a'.repeat(36)}\` в прозе`), true)
  assert.equal(containsSecret(`- \`sk-${'a'.repeat(48)}\``), true)
  assert.equal(containsSecret(`const k = \`ghp_${'a'.repeat(36)}\``), true)
  assert.equal(containsSecret(`PEM-заголовок \`-----BEGIN RSA PRIVATE KEY-----\` в документации`), false)
  assert.equal(containsSecret('  -----BEGIN RSA PRIVATE KEY-----'), true)
  assert.equal(containsSecret('```\nconst k = `AKIA' + 'A'.repeat(16) + '`\n```'), true)
})

test('синтетические ключи по-прежнему ловятся, короткие и в прозе — нет', () => {
  // PEM-заголовки разных типов ключей.
  assert.equal(containsSecret('-----BEGIN RSA PRIVATE KEY-----\nMIIExample'), true)
  assert.equal(containsSecret('-----BEGIN OPENSSH PRIVATE KEY-----\nabc'), true)
  assert.equal(containsSecret('-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc'), true)
  assert.equal(containsSecret('-----BEGIN PRIVATE KEY-----\nabc'), true)

  // GitHub PAT: ровно 36 символов и больше.
  assert.equal(containsSecret(`ghp_${'a'.repeat(36)}`), true)
  assert.equal(containsSecret(`ghp_${'a'.repeat(35)}`), false)

  // OpenAI-подобный ключ: ровно 48 символов.
  assert.equal(containsSecret(`sk-${'a'.repeat(48)}`), true)
  assert.equal(containsSecret(`sk-${'a'.repeat(47)}`), false)

  // AWS access key id: AKIA + 16 заглавных.
  assert.equal(containsSecret(`AKIA${'A'.repeat(16)}`), true)
  assert.equal(containsSecret(`AKIA${'A'.repeat(15)}`), false)
  assert.equal(containsSecret(`akia${'a'.repeat(16)}`), false)

  // Ключ в fenced-блоке и отдельной строкой ловится.
  assert.equal(containsSecret(`\`\`\`\nghp_${'a'.repeat(36)}\n\`\`\``), true)
  assert.equal(containsSecret(`\`ghp_${'a'.repeat(36)}\``), true)
})

test('чанкование по ## и лимит токенов', () => {
  const long = `# Документ\n\n## Короткий\n\nкороткий текст\n\n## Длинный\n\n${'слово '.repeat(1_200)}\n`
  const chunks = chunkMarkdown('docs/long.md', long, { maxChunkTokens: 100 })

  assert.ok(chunks.some((chunk) => chunk.title === 'docs/long.md → Короткий'))
  const longParts = chunks.filter((chunk) => chunk.title.startsWith('docs/long.md → Длинный'))
  assert.ok(longParts.length > 1, 'длинный раздел должен быть разрезан')
  assert.equal(longParts[0].title, 'docs/long.md → Длинный (часть 1)')

  for (const chunk of chunks) {
    assert.equal(chunk.sourcePath, 'docs/long.md')
    assert.ok(chunk.tokens <= 100, `чанк длиннее лимита: ${chunk.tokens}`)
    assert.ok(estimateTokens(chunk.text) <= 100)
    assert.ok(chunk.text.trim() !== '')
  }
})

test('по умолчанию чанк не длиннее 800 токенов (оценка)', () => {
  const chunks = chunkMarkdown('big.md', `## Большой раздел\n\n${'текст '.repeat(2_000)}`)
  assert.ok(chunks.length > 1)
  for (const chunk of chunks) {
    assert.ok(chunk.tokens <= 800, `чанк длиннее 800: ${chunk.tokens}`)
  }
})

test('инкрементальность по sha256 + mtime: неизменённые файлы не переиндексируются', (t) => {
  const root = buildWorkspace(t)
  const store = openTempStore(t)

  const first = indexWorkspace({ workspace: root, store, now: () => 1_000 })
  assert.equal(first.indexed, 2)
  assert.equal(first.chunks, 4)

  const second = indexWorkspace({ workspace: root, store, now: () => 2_000 })
  assert.equal(second.indexed, 0)
  assert.equal(second.unchanged, 2)
  assert.equal(second.chunks, 0)
  assert.equal(second.skipped, first.skipped)

  // Меняем один файл: переиндексируется только он, старые чанки заменяются.
  const guide = join(root, 'docs/guide.md')
  writeFileSync(guide, '# Руководство\n\n## Новый раздел\n\nсовсем новый текст\n')
  const future = new Date(Date.now() + 10_000)
  utimesSync(guide, future, future)

  const third = indexWorkspace({ workspace: root, store })
  assert.equal(third.indexed, 1)
  assert.equal(third.unchanged, 1)

  // Старый чанк не удаляется, а помечается stale (задача 014): из выдачи он
  // исчезает, но остаётся следом для аудита.
  const guideTitles = store.database
    .prepare("SELECT title FROM entries WHERE source_path = ? AND status = 'verified'")
    .all('docs/guide.md')
    .map((row) => row.title)
  assert.deepEqual(guideTitles, ['docs/guide.md → Новый раздел'])
  const staleTitles = store.database
    .prepare("SELECT title FROM entries WHERE source_path = ? AND status = 'stale'")
    .all('docs/guide.md')
    .map((row) => row.title)
  assert.deepEqual(staleTitles, ['docs/guide.md → Раздел'])
  assert.equal(store.searchEntries('руководства').length, 0, 'старый чанк остался в FTS')
  assert.equal(store.database.prepare('SELECT count(*) AS n FROM entries WHERE source_path = ?').get('README.md').n, 3)
})

test('touch без изменения содержимого не переиндексирует файл', (t) => {
  const root = buildWorkspace(t)
  const store = openTempStore(t)

  const first = indexWorkspace({ workspace: root, store, now: () => 1_000 })
  assert.equal(first.indexed, 2)

  // Меняем только mtime: содержимое то же, переиндексации быть не должно.
  const guide = join(root, 'docs/guide.md')
  const future = new Date(Date.now() + 30_000)
  utimesSync(guide, future, future)

  const second = indexWorkspace({ workspace: root, store, now: () => 2_000 })
  assert.equal(second.indexed, 0)
  assert.equal(second.unchanged, 2)
  assert.equal(second.chunks, 0)
  assert.equal(second.failed.length, 0)
  // Метаданные источника обновлены, время индексации — нет.
  assert.equal(store.getSource('docs/guide.md').mtime, Math.floor(statSync(guide).mtimeMs))
  assert.equal(store.getSource('docs/guide.md').indexed_at, 1_000)
})

test('memory_write source до индексации не отменяет первое индексирование', (t) => {
  const root = buildWorkspace(t)
  const store = openTempStore(t)
  indexWorkspace({ workspace: root, store, now: () => 1_000 })

  const source = '.kanban/tasks/099.md'
  writeFile(root, source, '# Задача 099\n\n## Решение\n\nТекст нового решения.\n')

  const cwd = process.cwd()
  try {
    process.chdir(root)
    writeMemory(store, {
      kind: 'decision',
      title: 'Заметка 099',
      text: 'Решение по задаче 099.',
      sources: [{ path: source }],
    }, { now: () => 2_000 })
  } finally {
    process.chdir(cwd)
  }
  assert.ok(store.getSource(source), 'writeMemory должен зарегистрировать source')

  const summary = indexWorkspace({ workspace: root, store, now: () => 3_000 })
  assert.equal(summary.indexed, 1)
  assert.ok(summary.chunks >= 1)
  const chunks = store.database
    .prepare("SELECT count(*) AS n FROM entries WHERE source_path = ? AND author = 'indexer'")
    .get(source).n
  assert.ok(Number(chunks) >= 1, 'файл остался без чанков после writeMemory + index')
})

test('memory_write не маскирует изменённый файл: A→B + write + index даёт B', (t) => {
  const root = buildWorkspace(t)
  const store = openTempStore(t)
  indexWorkspace({ workspace: root, store, now: () => 1_000 })

  const guide = join(root, 'docs/guide.md')
  const changed = '# Руководство\n\n## Свежая секция\n\nновый B-текст\n'
  writeFileSync(guide, changed)

  const cwd = process.cwd()
  let written
  try {
    process.chdir(root)
    written = writeMemory(store, {
      kind: 'fact',
      title: 'Заметка B',
      text: 'Запись B',
      sources: [{ path: 'docs/guide.md' }],
    }, { now: () => 2_000 })
  } finally {
    process.chdir(cwd)
  }

  // Файл уже проиндексирован: memory_write не перезаписывает sources, иначе
  // правка A→B замаскирована и индекс навсегда останется на A.
  const changedSha = createHash('sha256').update(changed, 'utf8').digest('hex')
  assert.notEqual(store.getSource('docs/guide.md').sha256, changedSha, 'memory_write перезаписал источник изменённого файла')
  assert.equal(store.getEntry(written.id).status, 'draft', 'запись write должна остаться draft')

  const summary = indexWorkspace({ workspace: root, store, now: () => 3_000 })
  assert.equal(summary.indexed, 1, 'изменённый файл должен переиндексироваться')
  assert.equal(store.getSource('docs/guide.md').sha256, changedSha)
  assert.equal(store.searchEntries('раздела').length, 0, 'поиск всё ещё отдаёт старый A')
  assert.ok(store.searchEntries('свежая').length > 0, 'поиск не отдаёт B')
  assert.equal(store.getEntry(written.id).status, 'draft')
})

test('invalidate не отменяется повторной индексацией: stale-чанки не revived, поиск пуст', (t) => {
  const root = buildWorkspace(t)
  const store = openTempStore(t)
  indexWorkspace({ workspace: root, store, now: () => 1_000 })
  assert.ok(store.searchEntries('руководства').length > 0)

  const invalidated = invalidateMemory(store, { path: 'docs/guide.md' }, { now: () => 2_000 })
  assert.ok(invalidated.affected >= 1)

  // Все чанки файла stale: индекс не должен считать файл отсутствующим и
  // воскрешать их обратно в verified.
  const summary = indexWorkspace({ workspace: root, store, now: () => 3_000 })
  assert.equal(summary.indexed, 0, 'invalidate отменён повторной индексацией')
  assert.equal(summary.revived, 0)
  assert.equal(summary.unchanged, 2)
  assert.equal(store.searchEntries('руководства').length, 0, 'stale-чанк вернулся в поиск')
  const verified = store.database
    .prepare("SELECT count(*) AS n FROM entries WHERE source_path = 'docs/guide.md' AND status = 'verified'")
    .get().n
  assert.equal(verified, 0, 'invalidate не должен отменяться индексом')

  // Реальное изменение файла: sha источника не совпадёт, и файл переиндексируется.
  writeFileSync(join(root, 'docs/guide.md'), '# Руководство\n\n## Другая секция\n\nсовсем другой текст\n')
  const after = indexWorkspace({ workspace: root, store, now: () => 4_000 })
  assert.equal(after.indexed, 1)
  assert.ok(store.searchEntries('другой').length > 0, 'изменённый файл не проиндексирован после invalidate')
  assert.equal(store.searchEntries('руководства').length, 0)
})

test('countIndexedChunks вызывается только при совпавшем sha источника', (t) => {
  const root = buildWorkspace(t)
  const store = openTempStore(t)
  indexWorkspace({ workspace: root, store, now: () => 1_000 })

  // Меняем все файлы: sha источника заведомо не совпадёт, счётчик не нужен.
  writeFileSync(join(root, 'README.md'), '# Проект памяти\n\n## Другое\n\nновый README\n')
  writeFileSync(join(root, 'docs/guide.md'), '# Руководство\n\n## Другое\n\nновый гайд\n')

  const original = store.countIndexedChunks.bind(store)
  let calls = 0
  store.countIndexedChunks = (path) => {
    calls += 1
    return original(path)
  }
  let summary
  try {
    summary = indexWorkspace({ workspace: root, store, now: () => 2_000 })
  } finally {
    delete store.countIndexedChunks
  }
  assert.equal(summary.indexed, 2)
  assert.equal(calls, 0, 'countIndexedChunks вызван при несовпавшем sha256 (полный скан entries)')
})

test('500 неизменённых файлов при 50k entries: счёт чанков по индексу, < 1 с', (t) => {
  const root = tempDir(t, 'dsh-memory-perf-ws-')
  const store = openTempStore(t, 'perf')

  // 50k посторонних записей — то, что раньше заставляло countIndexedChunks
  // сканировать entries целиком на каждый файл.
  const bulk = store.database.prepare(`
    INSERT INTO entries
      (namespace, kind, title, text, title_lex, text_lex, status, confidence, source_path, author, created_at, updated_at, hash)
    VALUES ('perf', 'doc', 'bulk', 'bulk', 'bulk', 'bulk', 'verified', 1, NULL, 'bulk', 1, 1, ?)
  `)
  store.transaction(() => {
    for (let index = 0; index < 50_000; index += 1) bulk.run(`bulk-${index}`)
  })

  const chunk = store.database.prepare(`
    INSERT INTO entries
      (namespace, kind, title, text, title_lex, text_lex, status, confidence, source_path, author, created_at, updated_at, hash)
    VALUES ('perf', 'doc', 'chunk', 'chunk', 'chunk', 'chunk', 'verified', 1, ?, 'indexer', 1, 1, ?)
  `)
  for (let index = 0; index < 500; index += 1) {
    const path = `docs/f${index}.md`
    const content = `# Файл ${index}\n\n## Раздел\n\nтекст ${index}\n`
    writeFile(root, path, content)
    store.upsertSource({
      path,
      sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
      mtime: 1,
      indexedAt: 1,
    })
    chunk.run(path, `chunk-${index}`)
  }

  const started = performance.now()
  const summary = indexWorkspace({ workspace: root, store })
  const elapsed = performance.now() - started
  assert.equal(summary.files, 500)
  assert.equal(summary.unchanged, 500)
  assert.equal(summary.indexed, 0)
  // До индекса v5 скан entries давал ~+1.5 с на этих же данных; порог ловит
  // возврат полного скана и не зависит от скорости конкретной машины.
  assert.ok(elapsed < 1_000, `500 файлов при 50k entries заняли ${elapsed.toFixed(0)} мс (ожидалось < 1000)`)
})

test('изменение source_path помечает verified memory.write stale(source_changed)', (t) => {
  const root = buildWorkspace(t)
  const store = openTempStore(t)
  indexWorkspace({ workspace: root, store, now: () => 1_000 })

  // Провенанс memory.write: запись fact ссылается на тот же файл, что индексатор.
  const fact = store.insertEntry({
    kind: 'fact',
    title: 'Факт из памяти',
    text: 'Знание, записанное через memory.write',
    status: 'verified',
    confidence: 1,
    sourcePath: 'docs/guide.md',
    author: 'session-1',
  })

  const guide = join(root, 'docs/guide.md')
  writeFileSync(guide, '# Руководство\n\n## Раздел\n\nОбновлённый текст\n')
  const future = new Date(Date.now() + 10_000)
  utimesSync(guide, future, future)

  const summary = indexWorkspace({ workspace: root, store })
  assert.equal(summary.indexed, 1)
  assert.ok(store.getEntry(fact.id), 'запись fact с тем же source_path исчезла при переиндексации')
  assert.equal(store.getEntry(fact.id).kind, 'fact')
  assert.equal(store.getEntry(fact.id).status, 'stale')
  assert.equal(store.getEntry(fact.id).stale_reason, 'source_changed')

  // А чанки индексатора по этому файлу заменены: старый stale, новый verified.
  const chunks = store.database
    .prepare("SELECT title FROM entries WHERE source_path = ? AND author = 'indexer' AND status = 'verified'")
    .all('docs/guide.md')
  assert.deepEqual(chunks.map((row) => row.title), ['docs/guide.md → Раздел'])
  const stale = store.database
    .prepare("SELECT title FROM entries WHERE source_path = ? AND author = 'indexer' AND status = 'stale'")
    .all('docs/guide.md')
  assert.deepEqual(stale.map((row) => row.title), ['docs/guide.md → Раздел'])
})

test('transaction откатывает изменения при ошибке', (t) => {
  const store = openTempStore(t)

  assert.throws(() => store.transaction(() => {
    store.insertEntry({ kind: 'fact', title: 'Откат', text: 'Не должно сохраниться' })
    throw new Error('boom')
  }), /boom/)
  assert.equal(store.database.prepare('SELECT count(*) AS n FROM entries').get().n, 0)
  assert.equal(store.transaction(() => 42), 42)
})

test('e2e: индекс этого репозитория не пропускает документацию как «секрет»', (t) => {
  const store = openTempStore(t, 'repo')
  const summary = indexWorkspace({ workspace: rootDir, store })

  assert.deepEqual(summary.secrets, [], 'документация проекта принята за секреты')
  assert.deepEqual(summary.failed, [])

  const indexed = store.database
    .prepare('SELECT DISTINCT source_path FROM entries')
    .all()
    .map((row) => row.source_path)
  for (const path of [
    'README.md',
    'README.en.md',
    'AGENTS.md',
    'PLAN.md',
    '.kanban/specs/001-mvp.md',
    '.kanban/tasks/003.md',
    '.kanban/tasks/019.md',
  ]) {
    assert.ok(indexed.includes(path), `${path} не проиндексирован`)
  }
  assert.ok(summary.indexed >= 20, `проиндексировано всего ${summary.indexed} файлов`)
})

test('CLI: dsh-memory index --workspace --db-path --json', (t) => {
  const root = buildWorkspace(t)
  const dbDir = tempDir(t, 'dsh-memory-cli-')

  const stdout = execFileSync(process.execPath, [cliBin, 'index', '--workspace', root, '--db-path', dbDir, '--json'], {
    encoding: 'utf8',
  })
  const summary = JSON.parse(stdout)
  assert.equal(summary.indexed, 2)
  assert.equal(summary.skipped, 6)
  assert.equal(summary.chunks, 4)
  assert.equal(summary.namespace, basename(root))
  assert.ok(existsSync(join(dbDir, `${basename(root)}.db`)), 'CLI не создал файл БД')
})

test('CLI: DSH_MEMORY_DB и --namespace перекрывают значения по умолчанию', (t) => {
  const root = buildWorkspace(t)
  const dbDir = tempDir(t, 'dsh-memory-cli-')

  const stdout = execFileSync(
    process.execPath,
    [cliBin, 'index', '--workspace', root, '--namespace', 'cli-demo', '--json'],
    { encoding: 'utf8', env: { ...process.env, DSH_MEMORY_DB: dbDir } },
  )
  const summary = JSON.parse(stdout)
  assert.equal(summary.namespace, 'cli-demo')
  assert.ok(existsSync(join(dbDir, 'cli-demo.db')))
})

test('CLI: dsh-memory metrics --json и --out отдают стабильный срез', (t) => {
  const dbDir = tempDir(t, 'dsh-memory-cli-metrics-')
  for (const namespace of ['alpha', 'beta']) {
    const store = openStore({ dbPath: dbDir, namespace })
    store.insertEntry({ kind: 'fact', title: `Запись ${namespace}`, text: 'текст', status: 'verified' })
    if (namespace === 'alpha') store.insertEntry({ kind: 'fact', title: 'stale', text: 'stale', status: 'stale' })
    store.close()
  }

  const stdout = execFileSync(process.execPath, [cliBin, 'metrics', '--db-path', dbDir, '--json'], { encoding: 'utf8' })
  const payload = JSON.parse(stdout)
  assert.equal(payload.schema, 1)
  assert.equal(payload.namespaces.length, 2)
  assert.equal(payload.totals.entries, 3)
  assert.equal(payload.totals.saved_basis, 'none')
  assert.equal(payload.totals.net_tokens, 0)
  assert.deepEqual(payload.totals.by_namespace, { alpha: 1, beta: 1 }, 'stale не входит в active by_namespace')
  assert.equal(payload.totals.by_source['(none)'], 2)

  const out = join(tempDir(t, 'dsh-memory-cli-out-'), 'metrics.json')
  execFileSync(process.execPath, [cliBin, 'metrics', '--db-path', dbDir, '--json', '--out', out], { encoding: 'utf8' })
  const written = JSON.parse(readFileSync(out, 'utf8'))
  assert.deepEqual(written.totals, payload.totals)
})

test('CLI metrics read-only: посторонний SQLite не мутирует, missing namespace не создаётся', (t) => {
  const dbDir = tempDir(t, 'dsh-memory-cli-readonly-')
  const foreign = join(dbDir, 'foreign.db')
  const db = new DatabaseSync(foreign)
  db.exec('CREATE TABLE custom (id INTEGER PRIMARY KEY, value TEXT)')
  db.exec("INSERT INTO custom (value) VALUES ('keep')")
  db.close()

  execFileSync(process.execPath, [cliBin, 'metrics', '--db-path', dbDir, '--json'], { encoding: 'utf8' })
  const check = new DatabaseSync(foreign)
  const tables = check.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name)
  const values = check.prepare('SELECT value FROM custom').all().map((row) => row.value)
  check.close()
  assert.deepEqual(tables, ['custom'])
  assert.deepEqual(values, ['keep'])

  const missing = spawnSync(process.execPath, [cliBin, 'metrics', '--db-path', dbDir, '--namespace', 'ghost', '--json'], { encoding: 'utf8' })
  assert.equal(missing.status, 1)
  assert.equal(existsSync(join(dbDir, 'ghost.db')), false)
})

test('CLI metrics: totals.top_misses агрегируется по query_hash', (t) => {
  const dbDir = tempDir(t, 'dsh-memory-cli-misses-')
  for (const namespace of ['alpha', 'beta']) {
    const store = openStore({ dbPath: dbDir, namespace })
    if (namespace === 'alpha') {
      recordSearchMetric(store, { query: 'общий промах', hits: 0, latencyMs: 1 })
      recordSearchMetric(store, { query: 'общий промах', hits: 0, latencyMs: 1 })
      recordSearchMetric(store, { query: 'только alpha', hits: 0, latencyMs: 1 })
    } else {
      recordSearchMetric(store, { query: 'общий промах', hits: 0, latencyMs: 1 })
    }
    store.close()
  }

  const stdout = execFileSync(process.execPath, [cliBin, 'metrics', '--db-path', dbDir, '--json'], { encoding: 'utf8' })
  const payload = JSON.parse(stdout)
  assert.equal(payload.totals.top_misses.length, 2)
  const common = payload.totals.top_misses.find((miss) => miss.query_hash === queryHash('общий промах'))
  assert.ok(common, 'в totals.top_misses нет общего query_hash')
  assert.equal(common.count, 3, 'count должен суммироваться по namespace')
  assert.ok(common.last_ts > 0)
  assert.equal(payload.totals.top_misses[0].count, 3, 'топ-5 должен начинаться с самого частого промаха')
})

test('CLI doctor plain read-only: foreign.db не мутирует, missing namespace не создаётся', (t) => {
  const dbDir = tempDir(t, 'dsh-memory-cli-doctor-')
  const foreign = join(dbDir, 'foreign.db')
  const db = new DatabaseSync(foreign)
  db.exec('CREATE TABLE custom (id INTEGER PRIMARY KEY, value TEXT)')
  db.exec("INSERT INTO custom (value) VALUES ('keep')")
  db.close()

  execFileSync(process.execPath, [cliBin, 'doctor', '--db-path', dbDir, '--json'], { encoding: 'utf8' })
  const check = new DatabaseSync(foreign)
  const tables = check.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name)
  check.close()
  assert.deepEqual(tables, ['custom'])

  const missing = spawnSync(process.execPath, [cliBin, 'doctor', '--db-path', dbDir, '--namespace', 'ghost', '--json'], { encoding: 'utf8' })
  assert.equal(missing.status, 1)
  assert.equal(existsSync(join(dbDir, 'ghost.db')), false)
})

test('CLI: подсказка и ошибка аргументов', (t) => {
  const help = execFileSync(process.execPath, [cliBin, '--help'], { encoding: 'utf8' })
  assert.match(help, /dsh-memory index --workspace/)

  const failure = spawnSync(process.execPath, [cliBin, 'index', '--nope'], { encoding: 'utf8' })
  assert.equal(failure.status, 2)
  assert.match(failure.stderr, /неизвестный аргумент/)
})

test('package.json публикует CLI-команду dsh-memory', () => {
  const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'))
  assert.equal(pkg.bin['dsh-memory'], './bin/dsh-memory.js')
  // В `files` — только сам CLI-файл: репозиторные bin/*.sh в пакет не попадают.
  assert.ok(pkg.files.includes('bin/dsh-memory.js'))
  assert.ok(existsSync(join(rootDir, 'bin/dsh-memory.js')))
})

test('сбой вставки на существующем файле не удаляет источник и не метит чанки stale', (t) => {
  const root = buildWorkspace(t)
  const store = openTempStore(t)
  indexWorkspace({ workspace: root, store, now: () => 1_000 })

  const guide = join(root, 'docs/guide.md')
  writeFileSync(guide, '# Руководство\n\n## Раздел\n\nОбновлённый текст после сбоя\n')
  const future = new Date(Date.now() + 10_000)
  utimesSync(guide, future, future)

  const original = store.insertEntry
  store.insertEntry = () => { throw new Error('boom') }
  let summary
  try {
    summary = indexWorkspace({ workspace: root, store, now: () => 2_000 })
  } finally {
    store.insertEntry = original
  }

  assert.equal(summary.failed.length, 1)
  assert.equal(summary.failed[0].path, 'docs/guide.md')
  assert.deepEqual(summary.removed, [], 'существующий файл не должен попасть в removed')
  assert.ok(store.getSource('docs/guide.md'), 'источник существующего файла удалён')
  const statuses = store.database
    .prepare("SELECT status FROM entries WHERE source_path = 'docs/guide.md'")
    .all()
    .map((row) => row.status)
  assert.deepEqual(statuses, ['verified'], 'старые чанки не должны стать stale при откате')

  // Сбой снят: следующий прогон переиндексирует файл.
  const retry = indexWorkspace({ workspace: root, store, now: () => 3_000 })
  assert.equal(retry.indexed, 1)
  assert.equal(retry.failed.length, 0)
  assert.deepEqual(retry.removed, [])
  assert.ok(store.searchEntries('Обновлённый').length > 0)
})

test('лимиты per-workspace: max_files/max_bytes ограничивают индексацию и пишут warn', (t) => {
  const root = tempDir(t)
  const store = openStore({ dbPath: tempDir(t), namespace: 'demo' })
  t.after(() => store.close())
  writeFile(root, 'a.md', '# A\n\n## Раздел\n\nтекст A\n')
  writeFile(root, 'b.md', '# B\n\n## Раздел\n\nтекст B\n')
  writeFile(root, 'c.md', '# C\n\n## Раздел\n\nтекст C\n')

  const logs = []
  const byFiles = indexWorkspace({ workspace: root, store, maxFiles: 2, maxBytes: 1_000_000, log: (level, message) => logs.push(`${level}:${message}`) })
  assert.equal(byFiles.files, 2)
  assert.equal(byFiles.limited.reason, 'лимит файлов 2')
  assert.ok(logs.some((line) => line.startsWith('warn:индексация ограничена')))

  const byBytes = indexWorkspace({ workspace: root, store, maxFiles: 10, maxBytes: 10 })
  assert.equal(byBytes.files, 0)
  assert.match(byBytes.limited.reason, /лимит байт/u)

  // Старый индекс больше нового cap: файлы сверх cap не должны стать stale.
  const fullDir = tempDir(t)
  const full = openStore({ dbPath: fullDir, namespace: 'demo' })
  t.after(() => full.close())
  writeFile(root, 'd.md', '# D\n\n## Раздел\n\nтекст D\n')
  indexWorkspace({ workspace: root, store: full })
  const narrowed = indexWorkspace({ workspace: root, store: full, maxFiles: 2 })
  assert.equal(narrowed.removed.length, 0)
  assert.equal(narrowed.limitedSkipped, 2)
  assert.equal(full.searchEntries('текст D').length, 1, 'чанки сверх cap должны остаться')
})

test('CLI index --shared запрещает docs-индексацию shared/custom', (t) => {
  const root = tempDir(t)
  const dbDir = tempDir(t)
  writeFileSync(join(root, 'README.md'), '# R\n\nR')
  const shared = spawnSync(process.execPath, [cliBin, 'index', '--workspace', root, '--db-path', dbDir, '--namespace', 'global', '--shared', '--json'], { encoding: 'utf8' })
  assert.equal(shared.status, 1)
  assert.match(shared.stderr, /shared namespace/u)
  const local = spawnSync(process.execPath, [cliBin, 'index', '--workspace', root, '--db-path', dbDir, '--namespace', 'shared', '--json'], { encoding: 'utf8' })
  assert.equal(local.status, 0)
})
