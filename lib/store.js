/**
 * Хранилище `dsh-memory`: SQLite поверх штатного `node:sqlite`.
 *
 * Зачем свой слой: плагину нужны долговечные записи с FTS5 и жёсткой
 * дедупликацией по `hash`, а внешняя зависимость (`better-sqlite3`) тянет
 * нативную сборку в профиль DSH. `node:sqlite` есть в рантайме DSH (Node 24),
 * поэтому пакет остаётся без зависимостей.
 *
 * Раскладка: `db_path` из конфига — каталог (`~/.dsh/memory`), файл на
 * namespace — `<каталог>/<namespace>.db` (`databaseFile`). Namespace дублируется
 * колонкой `entries.namespace`, и каждый запрос хранилища фильтруется по нему:
 * если один файл когда-нибудь откроют под двумя namespace, записи не смешаются.
 * `UNIQUE(hash)` — глобальный для файла, как в спецификации (§5.1): при
 * штатной раскладке «файл на namespace» коллизии между namespace невозможны.
 *
 * Миграции идемпотентны: версия схемы живёт в `PRAGMA user_version`, шаг
 * применяется один раз, повторное открытие БД ничего не делает. WAL включён
 * на каждом открытии — он переживает перезапуск, но pragma дешёвая.
 *
 * @module dsh-memory/store
 */

import { createHash } from 'node:crypto'
import { accessSync, chmodSync, constants as fsConstants, existsSync, mkdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { stemText } from './stemmer.js'

/** Сколько записей `searchEntries` отдаёт, если `limit` не задан. */
const DEFAULT_SEARCH_LIMIT = 10

/**
 * Минимальная длина заголовка verified-answer, при которой допускается
 * совпадение «заголовок — фрагмент/префикс запроса» (иначе «да»/«нет»
 * совпадали бы с любым запросом) — задача 077.
 */
const ANSWER_TITLE_MIN_CHARS = 12

/** Нормализовать запрос/заголовок для Q&A-канала: регистр, пробелы, trim. */
function normalizeAnswerText(value) {
  return String(value ?? '').toLowerCase().replace(/\s+/gu, ' ').trim()
}

/** Убрать хвостовое усечение (… или ...), которое пишет write-back в заголовок. */
function stripTruncationMark(value) {
  return value.replace(/[.…]+$/u, '').trim()
}

/** Таймаут ожидания блокировки БД по умолчанию. */
const DEFAULT_BUSY_TIMEOUT_MS = 250
/** Worker-соединению нужен больший запас: индексация идёт дольше хода. */
export const WORKER_BUSY_TIMEOUT_MS = 5_000
export const HOST_BUSY_TIMEOUT_MS = DEFAULT_BUSY_TIMEOUT_MS

/**
 * Ошибка доступа к файлу памяти (права/владелец/read-only ФС).
 *
 * Код `MEMORY_DB_READONLY` — единственный публичный контракт: вызывающий
 * (инструмент/хук) показывает понятную причину, а не сырое
 * `attempt to write a readonly database`.
 */
export class MemoryAccessError extends Error {
  /**
   * @param {string} code — машинный код (`MEMORY_DB_READONLY`).
   * @param {string} message — человекочитаемая причина и подсказка.
   * @param {{ path?: string, uid?: number, mode?: number, hint?: string }} [details] — детали без секретов.
   */
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'MemoryAccessError'
    this.code = code
    Object.assign(this, details)
  }
}

/** Допустимые статусы записи (спека §5.1). */
export const ENTRY_STATUSES = Object.freeze(['draft', 'verified', 'stale'])

/** Версия схемы: растёт вместе с {@link MIGRATIONS}. */
export const SCHEMA_VERSION = 12

/**
 * Миграции по порядку. `version` — номер шага, он же пишется в
 * `PRAGMA user_version`; SQL шага целиком выполняется в одной транзакции.
 *
 * Схема повторяет спецификацию (§5.1): `sources`, `entries`, `entries_fts`
 * (FTS5 с синхронизацией триггерами), `metrics`.
 *
 * @type {ReadonlyArray<{ version: number, name: string, sql: string }>}
 */
const MIGRATIONS = [
  {
    version: 1,
    name: 'initial schema',
    sql: `
      CREATE TABLE sources (
        path       TEXT PRIMARY KEY,
        sha256     TEXT NOT NULL,
        indexed_at INTEGER NOT NULL,
        mtime      INTEGER NOT NULL
      );

      CREATE TABLE entries (
        id          INTEGER PRIMARY KEY,
        namespace   TEXT NOT NULL,
        kind        TEXT NOT NULL,
        title       TEXT NOT NULL,
        text        TEXT NOT NULL,
        status      TEXT NOT NULL DEFAULT 'draft',
        confidence  REAL NOT NULL DEFAULT 0,
        source_path TEXT,
        source_ref  TEXT,
        author      TEXT,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        hash        TEXT NOT NULL UNIQUE
      );

      CREATE INDEX entries_namespace ON entries(namespace);
      CREATE INDEX entries_namespace_status ON entries(namespace, status);

      CREATE VIRTUAL TABLE entries_fts USING fts5(
        title,
        text,
        content='entries',
        content_rowid='id'
      );

      CREATE TRIGGER entries_fts_insert AFTER INSERT ON entries BEGIN
        INSERT INTO entries_fts(rowid, title, text) VALUES (new.id, new.title, new.text);
      END;

      CREATE TRIGGER entries_fts_delete AFTER DELETE ON entries BEGIN
        INSERT INTO entries_fts(entries_fts, rowid, title, text)
          VALUES ('delete', old.id, old.title, old.text);
      END;

      CREATE TRIGGER entries_fts_update AFTER UPDATE ON entries BEGIN
        INSERT INTO entries_fts(entries_fts, rowid, title, text)
          VALUES ('delete', old.id, old.title, old.text);
        INSERT INTO entries_fts(rowid, title, text) VALUES (new.id, new.title, new.text);
      END;

      CREATE TABLE metrics (
        ts      INTEGER NOT NULL,
        event   TEXT NOT NULL,
        payload TEXT
      );
    `,
  },
  {
    version: 3,
    name: 'lexical indexes: stemmed unicode61 + trigram',
    sql: `
      ALTER TABLE entries ADD COLUMN title_lex TEXT;
      ALTER TABLE entries ADD COLUMN text_lex TEXT;

      CREATE VIRTUAL TABLE entries_fts_lex USING fts5(
        title_lex,
        text_lex,
        content='entries',
        content_rowid='id'
      );

      INSERT INTO entries_fts_lex(entries_fts_lex) VALUES ('rebuild');

      CREATE TRIGGER entries_fts_lex_insert AFTER INSERT ON entries BEGIN
        INSERT INTO entries_fts_lex(rowid, title_lex, text_lex)
          VALUES (new.id, new.title_lex, new.text_lex);
      END;

      CREATE TRIGGER entries_fts_lex_delete AFTER DELETE ON entries BEGIN
        INSERT INTO entries_fts_lex(entries_fts_lex, rowid, title_lex, text_lex)
          VALUES ('delete', old.id, old.title_lex, old.text_lex);
      END;

      CREATE TRIGGER entries_fts_lex_update AFTER UPDATE ON entries BEGIN
        INSERT INTO entries_fts_lex(entries_fts_lex, rowid, title_lex, text_lex)
          VALUES ('delete', old.id, old.title_lex, old.text_lex);
        INSERT INTO entries_fts_lex(rowid, title_lex, text_lex)
          VALUES (new.id, new.title_lex, new.text_lex);
      END;

      CREATE VIRTUAL TABLE entries_fts_trigram USING fts5(
        title,
        text,
        content='entries',
        content_rowid='id',
        tokenize='trigram'
      );

      INSERT INTO entries_fts_trigram(entries_fts_trigram) VALUES ('rebuild');

      CREATE TRIGGER entries_fts_trigram_insert AFTER INSERT ON entries BEGIN
        INSERT INTO entries_fts_trigram(rowid, title, text) VALUES (new.id, new.title, new.text);
      END;

      CREATE TRIGGER entries_fts_trigram_delete AFTER DELETE ON entries BEGIN
        INSERT INTO entries_fts_trigram(entries_fts_trigram, rowid, title, text)
          VALUES ('delete', old.id, old.title, old.text);
      END;

      CREATE TRIGGER entries_fts_trigram_update AFTER UPDATE ON entries BEGIN
        INSERT INTO entries_fts_trigram(entries_fts_trigram, rowid, title, text)
          VALUES ('delete', old.id, old.title, old.text);
        INSERT INTO entries_fts_trigram(rowid, title, text) VALUES (new.id, new.title, new.text);
      END;
    `,
  },
  {
    version: 4,
    name: 'embeddings for optional hybrid search',
    sql: `
      CREATE TABLE embeddings (
        entry_id   INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
        model      TEXT    NOT NULL,
        dim        INTEGER NOT NULL,
        vector     BLOB    NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (entry_id, model)
      );

      CREATE INDEX embeddings_model ON embeddings(model);
    `,
  },
  {
    version: 2,
    name: 'entry sources',
    sql: `
      CREATE TABLE entry_sources (
        entry_id INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
        path     TEXT NOT NULL DEFAULT '',
        ref      TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (entry_id, path, ref)
      ) WITHOUT ROWID;

      CREATE INDEX entry_sources_path ON entry_sources(path);
      CREATE INDEX entry_sources_ref ON entry_sources(ref);
    `,
  },
  {
    version: 5,
    name: 'source chunks lookup by namespace/path/author',
    sql: `
      CREATE INDEX IF NOT EXISTS entries_source_lookup
        ON entries(namespace, source_path, author);
    `,
  },
  {
    version: 8,
    name: 'workspace on sources for shared-namespace isolation',
    sql: `
      ALTER TABLE sources ADD COLUMN workspace TEXT;
      CREATE INDEX sources_workspace ON sources(workspace);
    `,
  },
  {
    version: 12,
    name: 'unique identity per namespace',
    sql: `
      DELETE FROM entries
        WHERE identity IS NOT NULL
          AND id NOT IN (SELECT max(id) FROM entries WHERE identity IS NOT NULL GROUP BY namespace, identity);
      CREATE UNIQUE INDEX entries_identity_unique ON entries(namespace, identity) WHERE identity IS NOT NULL;
    `,
  },
  {
    version: 11,
    name: 'entry identity and stale reason',
    sql: `
      ALTER TABLE entries ADD COLUMN identity TEXT;
      ALTER TABLE entries ADD COLUMN stale_reason TEXT;
      CREATE INDEX entries_identity ON entries(namespace, identity);
    `,
  },
  {
    version: 10,
    name: 'write quota persistence',
    sql: `
      CREATE TABLE write_quota (
        id         INTEGER PRIMARY KEY,
        namespace  TEXT NOT NULL,
        quota_key  TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX write_quota_lookup ON write_quota(namespace, quota_key, created_at);
    `,
  },
  {
    version: 9,
    name: 'composite primary key sources(workspace,path)',
    sql: `
      CREATE TABLE sources_v9 (
        workspace  TEXT NOT NULL DEFAULT '',
        path       TEXT NOT NULL,
        sha256     TEXT NOT NULL,
        indexed_at INTEGER NOT NULL,
        mtime      INTEGER NOT NULL,
        PRIMARY KEY (workspace, path)
      );
      INSERT INTO sources_v9 (workspace, path, sha256, indexed_at, mtime)
        SELECT COALESCE(workspace, ''), path, sha256, indexed_at, mtime FROM sources;
      DROP TABLE sources;
      ALTER TABLE sources_v9 RENAME TO sources;
      CREATE INDEX sources_workspace ON sources(workspace);
    `,
  },
  {
    version: 7,
    name: 'archive for dedupe and retention',
    sql: `
      CREATE TABLE archive (
        id           INTEGER PRIMARY KEY,
        entry_id     INTEGER,
        namespace    TEXT NOT NULL,
        kind         TEXT NOT NULL,
        title        TEXT NOT NULL,
        text         TEXT NOT NULL,
        status       TEXT NOT NULL,
        confidence   REAL NOT NULL DEFAULT 0,
        source_path  TEXT,
        source_ref   TEXT,
        author       TEXT,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL,
        hash         TEXT NOT NULL,
        class        TEXT,
        version      INTEGER NOT NULL DEFAULT 1,
        superseded_by INTEGER,
        sources      TEXT NOT NULL DEFAULT '[]',
        archived_at  INTEGER NOT NULL,
        reason       TEXT NOT NULL,
        merged_into  INTEGER
      );
    `,
  },
  {
    version: 6,
    name: 'entry class, decision versioning',
    sql: `
      ALTER TABLE entries ADD COLUMN class TEXT NOT NULL DEFAULT 'facts';
      ALTER TABLE entries ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE entries ADD COLUMN superseded_by INTEGER;
      UPDATE entries SET class = CASE
        WHEN kind = 'decision' THEN 'decisions'
        WHEN author = 'indexer' THEN 'facts'
        WHEN kind IN ('answer') THEN 'cards'
        WHEN author LIKE 'cascade:%' OR author LIKE 'model%' OR author LIKE 'triage%' THEN 'cards'
        ELSE 'facts'
      END;
      CREATE INDEX entries_class ON entries(namespace, class);
      CREATE INDEX entries_superseded ON entries(namespace, superseded_by);
    `,
  },
]

/**
 * Хэш записи: `sha256(kind|title|text)`, как в спецификации (§5.1). Поле
 * `hash` в БД уникально — по нему потом дедуплицирует `memory.write`.
 *
 * @param {string} kind — тип записи (`doc`, `decision`, `fact`, `answer`, `code-note`).
 * @param {string} title — заголовок записи.
 * @param {string} text — полный текст.
 * @returns {string} hex-представление SHA-256.
 */
export function entryHash(kind, title, text) {
  return createHash('sha256')
    .update(`${requireString(kind, 'kind')}|${requireString(title, 'title')}|${requireString(text, 'text')}`, 'utf8')
    .digest('hex')
}

/**
 * Путь к файлу БД: `db_path` из конфига — каталог, namespace — имя файла.
 * `~` раскрывается в домашний каталог, разделители пути в namespace
 * заменяются на `_`, чтобы namespace не мог вывести файл за пределы каталога.
 *
 * @param {string} dbPath — каталог из конфига (`db_path`, например `~/.dsh/memory`).
 * @param {string} namespace — namespace воркспейса.
 * @returns {string} абсолютный путь к файлу `<dbPath>/<namespace>.db`.
 */
export function databaseFile(dbPath, namespace) {
  const directory = expandHome(requireString(dbPath, 'dbPath'))
  return join(resolve(directory), `${namespaceSlug(namespace)}.db`)
}

/**
 * Текущий uid процесса (POSIX); на Windows/недоступном API — `null`.
 *
 * @returns {number | null} uid или `null`.
 */
function currentUid() {
  return typeof process.getuid === 'function' ? process.getuid() : null
}

/**
 * Принадлежит ли файл текущему пользователю. Если uid недоступен, считаем
 * «своим», чтобы не блокировать Windows.
 *
 * @param {{ uid?: number }} stat — `fs.Stats`.
 * @returns {boolean} true, если владелец — текущий пользователь.
 */
function ownedByCurrentUser(stat) {
  const uid = currentUid()
  return uid === null || stat.uid === uid
}

/**
 * Режим файла в восьмеричном виде для сообщения об ошибке.
 *
 * @param {number} mode — `fs.Stats.mode`.
 * @returns {string} например `0644`.
 */
function formatMode(mode) {
  return `0${(Number(mode) & 0o777).toString(8).padStart(3, '0')}`
}

/**
 * Можно ли писать в путь (файл или каталог).
 *
 * @param {string} path — путь.
 * @returns {boolean} true, если `access(W_OK)` проходит.
 */
function isWritable(path) {
  try {
    accessSync(path, fsConstants.W_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Создать каталог БД и закрыть его права до `0700`, если владелец — мы.
 * Чужой каталог не трогаем: только проверяем, что в него можно писать.
 *
 * @param {string} directory — каталог `db_path`.
 * @returns {void}
 */
function ensurePrivateDirectory(directory) {
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw new MemoryAccessError(
      'MEMORY_DB_READONLY',
      `dsh-memory: не удалось создать каталог БД ${directory}: ${error instanceof Error ? error.message : String(error)}`,
      { path: directory, hint: 'проверьте права на каталог db_path или задайте другой db_path' },
    )
  }

  const stat = statSync(directory)
  if (!ownedByCurrentUser(stat)) {
    if (!isWritable(directory)) {
      throw new MemoryAccessError(
        'MEMORY_DB_READONLY',
        `dsh-memory: каталог БД ${directory} принадлежит uid=${stat.uid} (режим ${formatMode(stat.mode)}), запись невозможна. Задайте свой db_path.`,
        { path: directory, uid: stat.uid, mode: stat.mode & 0o777 },
      )
    }
    return
  }

  try {
    chmodSync(directory, 0o700)
  } catch {
    // Каталог уже рабочий; не превращаем невозможность chmod в отказ.
  }
}

/**
 * Проверить существующий файл БД и, если он наш и закрыт от записи, вернуть
 * права `0600`. Чужой файл не трогаем — отдаём структурированную ошибку.
 *
 * @param {string} file — файл БД.
 * @param {string} directory — его каталог.
 * @returns {boolean} true, если файл уже существовал.
 */
function ensureDatabaseAccess(file, directory) {
  let stat
  try {
    stat = statSync(file)
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw new MemoryAccessError(
      'MEMORY_DB_READONLY',
      `dsh-memory: файл БД ${file} недоступен: ${error instanceof Error ? error.message : String(error)}`,
      { path: file },
    )
  }

  if (!ownedByCurrentUser(stat)) {
    throw new MemoryAccessError(
      'MEMORY_DB_READONLY',
      `dsh-memory: БД ${file} принадлежит uid=${stat.uid} (режим ${formatMode(stat.mode)}), запись невозможна. Исправьте владельца файла или задайте свой db_path.`,
      { path: file, uid: stat.uid, mode: stat.mode & 0o777, hint: 'файл должен принадлежать пользователю DSH' },
    )
  }

  // Явный chmod, а не надежда на umask: 444 при своём uid — частая причина
  // `attempt to write a readonly database` после бэкапа/restore.
  try {
    chmodSync(file, 0o600)
  } catch (error) {
    throw new MemoryAccessError(
      'MEMORY_DB_READONLY',
      `dsh-memory: не удалось выставить 0600 на ${file}: ${error instanceof Error ? error.message : String(error)}`,
      { path: file, uid: stat.uid, mode: stat.mode & 0o777 },
    )
  }

  if (!isWritable(file)) {
    throw new MemoryAccessError(
      'MEMORY_DB_READONLY',
      `dsh-memory: файл БД ${file} не открывается на запись (режим ${formatMode(stat.mode)}). Исправьте права/ФС или задайте свой db_path.`,
      { path: file, uid: stat.uid, mode: stat.mode & 0o777 },
    )
  }

  if (!isWritable(directory)) {
    try {
      chmodSync(directory, 0o700)
    } catch {
      // ниже проверим фактическую запись
    }
    if (!isWritable(directory)) {
      throw new MemoryAccessError(
        'MEMORY_DB_READONLY',
        `dsh-memory: каталог БД ${directory} недоступен для записи; WAL и миграции невозможны.`,
        { path: directory },
      )
    }
  }

  return true
}

/**
 * Выставить `0600` на файл БД и его WAL/SHM, если владелец — текущий uid.
 *
 * @param {string} file — файл БД.
 * @returns {void}
 */
function tightenDatabaseFiles(file) {
  for (const path of [file, `${file}-wal`, `${file}-shm`]) {
    try {
      const stat = statSync(path)
      if (ownedByCurrentUser(stat)) chmodSync(path, 0o600)
    } catch {
      // WAL/SHM может ещё не существовать — это нормально.
    }
  }
}

/**
 * Открыть хранилище: создать каталог, включить WAL, применить миграции.
 *
 * Синхронный: `node:sqlite` синхронный, а объём памяти проекта небольшой.
 * Ошибка открытия (нет прав, битый файл) пробрасывается как есть — вызывающий
 * решает, молчать ли (в плагине — да, ход не ломается).
 *
 * @param {object} options — параметры открытия.
 * @param {string} options.dbPath — каталог с файлами БД (поле `db_path` конфига).
 * @param {string} options.namespace — namespace воркспейса; все запросы фильтруются по нему.
 * @param {number} [options.busyTimeoutMs] — сколько ждать снятия блокировки БД.
 * @param {() => number} [options.now] — часы для `created_at`/`updated_at` (подменяются в тестах).
 * @param {boolean} [options.readOnly] — открыть существующую БД без миграций/chmod/WAL (CLI-аудит).
 * @param {boolean} [options.shared] — это shared-слой (docs-индексация запрещена).
 * @returns {MemoryStore} открытое хранилище.
 */
export function openStore(options) {
  const { dbPath, namespace, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS, now = () => Date.now(), onChange, readOnly = false, shared = false } = options ?? {}
  const file = databaseFile(dbPath, namespace)
  const timeout = Number.isSafeInteger(busyTimeoutMs) && busyTimeoutMs >= 0 ? busyTimeoutMs : DEFAULT_BUSY_TIMEOUT_MS
  const directory = dirname(file)

  if (readOnly) {
    if (!existsSync(file)) {
      throw new MemoryAccessError('MEMORY_DB_READONLY', `dsh-memory: БД ${file} не найдена; read-only режим не создаёт файл`, { path: file })
    }
    let db
    try {
      db = new DatabaseSync(file, { readOnly: true })
      db.exec(`PRAGMA busy_timeout = ${timeout}`)
      db.exec('PRAGMA foreign_keys = ON')
      db.exec('PRAGMA query_only = ON')
    } catch (error) {
      db?.close()
      throw error
    }
    return new MemoryStore(db, { namespace, file, now, onChange, readOnly: true, shared })
  }

  ensurePrivateDirectory(directory)
  ensureDatabaseAccess(file, directory)

  let db
  try {
    db = new DatabaseSync(file)
    tightenDatabaseFiles(file)
    db.exec(`PRAGMA busy_timeout = ${timeout}`)
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('PRAGMA journal_mode = WAL')
    migrate(db)
    tightenDatabaseFiles(file)
  } catch (error) {
    db?.close()
    throw error
  }
  try {
    return new MemoryStore(db, { namespace, file, now, onChange, shared })
  } catch (error) {
    // Схема уже смигрирована, но конструктор мог упасть на backfill: держать
    // дескриптор открытым нельзя, иначе файл останется заблокированным.
    db.close()
    throw error
  }
}

/**
 * Применить недостающие миграции. Идемпотентно: всё, что уже записано в
 * `PRAGMA user_version`, повторно не выполняется.
 *
 * @param {DatabaseSync} db — открытая БД.
 * @returns {void}
 */
function migrate(db) {
  const row = db.prepare('PRAGMA user_version').get()
  const current = Number(row?.user_version ?? 0)
  if (current > SCHEMA_VERSION) {
    throw new Error(`dsh-memory: файл БД новее плагина (схема ${current}, поддерживается ${SCHEMA_VERSION})`)
  }
  for (const migration of [...MIGRATIONS].sort((left, right) => left.version - right.version)) {
    if (current >= migration.version) continue
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(migration.sql)
      // PRAGMA не принимает параметр — версия подставляется из константы миграции.
      db.exec(`PRAGMA user_version = ${migration.version}`)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}

/**
 * Открытое хранилище одного namespace.
 *
 * Все методы выборки фильтруют по namespace, все вставки его проставляют.
 * `database` — аварийный люк для CLI и тестов (проверка схемы, служебные
 * запросы); прикладной код должен ходить через методы.
 */
export class MemoryStore {
  /** @type {DatabaseSync} */
  #db
  /** @type {string} */
  #namespace
  /** @type {string} */
  #file
  /** @type {() => number} */
  #now
  /** @type {((change: { namespace: string, action: string, ids: number[] }) => void) | null} */
  #onChange
  #shared = false
  /** @type {boolean} */
  #readOnly

  /**
   * @param {DatabaseSync} db — открытая БД с применёнными миграциями.
   * @param {{ namespace: string, file: string, now: () => number, onChange?: Function, readOnly?: boolean }} options — параметры хранилища.
   */
  constructor(db, { namespace, file, now, onChange, readOnly = false, shared = false }) {
    this.#db = db
    this.#namespace = namespace
    this.#file = file
    this.#now = now
    this.#onChange = typeof onChange === 'function' ? onChange : null
    this.#readOnly = readOnly === true
    this.#shared = shared === true
    if (!this.#readOnly) this.#backfillLexIndex()
  }

  /**
   * Запретить запись в read-only хранилище (`dsh-memory metrics` и аудит).
   *
   * Read-only открывается без миграций/chmod/WAL, поэтому любая мутация — это
   * ошибка вызывающего кода, а не сбой БД: отдаём `MemoryAccessError`, а не
   * сырое `attempt to write a readonly database`.
   *
   * @returns {void}
   */
  #assertWritable() {
    if (!this.#readOnly) return
    throw new MemoryAccessError(
      'MEMORY_DB_READONLY',
      `dsh-memory: хранилище ${this.#file} открыто read-only; запись запрещена`,
      { path: this.#file },
    )
  }

  /**
   * Уведомить подписчиков об изменении записей (для backfill эмбеддингов).
   * Ошибка слушателя не должна ломать запись.
   *
   * @param {string} action — insert/update/invalidate/stale.
   * @param {number[]} [ids] — затронутые id.
   * @returns {void}
   */
  #notify(action, ids = []) {
    if (this.#onChange === null) return
    try {
      this.#onChange({ namespace: this.#namespace, action, ids })
    } catch {
      // слушатель не должен ронять запись
    }
  }

  /**
   * Дозаполнить `title_lex`/`text_lex` для записей, созданных до миграции 3
   * (или вставленных в обход `insertEntry`). Идёт один раз при открытии и
   * синхронизирует FTS-триггеры обновлением строк.
   *
   * @returns {void}
   */
  #backfillLexIndex() {
    // Миграция 3 заполняет лексические колонки lower(title/text) и строит по ним
    // индекс (валидный, но без стемминга). Здесь доводим до Snowball-основ; для
    // свежих строк insertEntry уже пишет основы и UPDATE не нужен.
    const rows = this.#db
      .prepare("SELECT id, title, text, title_lex, text_lex FROM entries WHERE title_lex IS NULL OR text_lex IS NULL OR title_lex = '' OR text_lex = ''")
      .all()
    if (rows.length === 0) return
    const update = this.#db.prepare('UPDATE entries SET title_lex = ?, text_lex = ? WHERE id = ?')
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of rows) {
        const titleLex = stemText(row.title)
        const textLex = stemText(row.text)
        if (titleLex !== row.title_lex || textLex !== row.text_lex) {
          update.run(titleLex, textLex, row.id)
        }
      }
      this.#db.exec('COMMIT')
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  /** Namespace, к которому привязано хранилище. */
  get namespace() {
    return this.#namespace
  }

  /** Путь к файлу БД. */
  get file() {
    return this.#file
  }

  /** Это shared-слой? */
  get isShared() {
    return this.#shared === true
  }

  /** Открыто ли хранилище в read-only режиме (без записи/миграций). */
  get readOnly() {
    return this.#readOnly
  }

  /** Аварийный люк к `node:sqlite` (диагностика, служебные запросы CLI). */
  get database() {
    return this.#db
  }

  /**
   * Вставить запись. `hash` считается из `kind|title|text`, если не передан.
   * Дубликат по `hash` — ошибка `UNIQUE constraint failed`: слияние записей —
   * дело `memory.write` (задача 005), а хранилище держит инвариант схемы.
   *
   * @param {object} entry — запись.
   * @param {string} entry.kind — тип записи.
   * @param {string} entry.title — заголовок.
   * @param {string} entry.text — полный текст.
   * @param {string} [entry.status] — `draft` | `verified` | `stale`, по умолчанию `draft`.
   * @param {number} [entry.confidence] — уверенность 0..1, по умолчанию 0.
   * @param {string | null} [entry.sourcePath] — файл-источник.
   * @param {string | null} [entry.sourceRef] — коммит/задача/URL.
   * @param {string | null} [entry.author] — кто записал (id сессии или логин).
   * @param {number} [entry.createdAt] — время создания, мс; по умолчанию часы хранилища.
   * @param {number} [entry.updatedAt] — время обновления, мс; по умолчанию `createdAt`.
   * @param {string} [entry.hash] — готовый хэш; по умолчанию считается из полей.
   * @returns {{ id: number, hash: string }} id и хэш вставленной записи.
   */
  insertEntry(entry = {}) {
    this.#assertWritable()
    const kind = requireString(entry.kind, 'kind')
    const title = requireString(entry.title, 'title')
    const text = requireString(entry.text, 'text')
    const hash = entry.hash === undefined ? entryHash(kind, title, text) : requireString(entry.hash, 'hash')
    const createdAt = entry.createdAt ?? this.#now()
    const updatedAt = entry.updatedAt ?? createdAt

    const info = this.#db
      .prepare(`
        INSERT INTO entries
          (namespace, kind, title, text, title_lex, text_lex, status, confidence, source_path, source_ref, author, created_at, updated_at, hash, class, version, superseded_by, identity)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        this.#namespace,
        kind,
        title,
        text,
        stemText(title),
        stemText(text),
        entry.status ?? 'draft',
        entry.confidence ?? 0,
        entry.sourcePath ?? null,
        entry.sourceRef ?? null,
        entry.author ?? null,
        createdAt,
        updatedAt,
        hash,
        entry.class ?? classForEntry(entry),
        Number(entry.version ?? 1),
        entry.supersededBy ?? null,
        entry.identity ?? null,
      )
    const id = Number(info.lastInsertRowid)
    this.#notify('insert', [id])
    return { id, hash }
  }

  /**
   * Найти запись по id в своём namespace.
   *
   * @param {number} id — идентификатор записи.
   * @returns {Record<string, unknown> | null} строка или `null`, в том числе если запись чужая.
   */
  getEntry(id) {
    const row = this.#db.prepare('SELECT * FROM entries WHERE id = ? AND namespace = ?').get(id, this.#namespace)
    return row === undefined ? null : { ...row }
  }

  /**
   * Найти запись по хэшу в своём namespace (основа дедупликации `memory.write`).
   *
   * @param {string} hash — хэш записи.
   * @returns {Record<string, unknown> | null} строка или `null`.
   */
  findEntryByHash(hash) {
    const row = this.#db
      .prepare('SELECT * FROM entries WHERE hash = ? AND namespace = ?')
      .get(requireString(hash, 'hash'), this.#namespace)
    return row === undefined ? null : { ...row }
  }

  /**
   * Записать/заменить вектор записи для модели (задача 016). Вектор — BLOB
   * float32 little-endian; `dim` выводится из длины, вход проверяется.
   *
   * @param {object} input — вектор.
   * @param {number} input.entryId — id записи в namespace.
   * @param {string} input.model — id модели/версии.
   * @param {Float32Array | number[]} input.vector — компоненты.
   * @param {number} [input.createdAt] — время, мс; по умолчанию часы хранилища.
   * @returns {{ entryId: number, model: string, dim: number }} записанный вектор.
   */
  upsertEmbedding({ entryId, model, vector, createdAt } = {}) {
    this.#assertWritable()
    const id = requireEntryId(entryId)
    const modelId = requireString(model, 'embedding.model')
    const values = Float32Array.from(vector ?? [])
    if (values.length === 0 || values.some((value) => !Number.isFinite(value))) {
      throw new TypeError('dsh-memory: embedding.vector должен быть непустым массивом конечных чисел')
    }
    const exists = this.#db.prepare('SELECT 1 AS ok FROM entries WHERE id = ? AND namespace = ?').get(id, this.#namespace)
    if (exists === undefined) {
      throw new Error(`dsh-memory: запись ${id} не найдена в namespace "${this.#namespace}"`)
    }
    const blob = new Uint8Array(values.buffer, values.byteOffset, values.byteLength)
    this.#db
      .prepare(`
        INSERT INTO embeddings (entry_id, model, dim, vector, created_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(entry_id, model) DO UPDATE SET
          dim = excluded.dim,
          vector = excluded.vector,
          created_at = excluded.created_at
      `)
      .run(id, modelId, values.length, blob, createdAt ?? this.#now())
    return { entryId: id, model: modelId, dim: values.length }
  }

  /**
   * Прочитать вектор записи.
   *
   * @param {number} entryId — id записи.
   * @param {string} model — id модели.
   * @returns {{ entryId: number, model: string, dim: number, vector: Float32Array, created_at: number } | null} вектор или null.
   */
  getEmbedding(entryId, model) {
    const row = this.#db
      .prepare(`
        SELECT embeddings.* FROM embeddings
        JOIN entries ON entries.id = embeddings.entry_id
        WHERE embeddings.entry_id = ? AND embeddings.model = ? AND entries.namespace = ?
      `)
      .get(requireEntryId(entryId), requireString(model, 'embedding.model'), this.#namespace)
    return row === undefined ? null : this.#embeddingRow(row)
  }

  /**
   * Все векторы модели в namespace — для brute-force косинуса (задача 016).
   *
   * @param {string} model — id модели.
   * @returns {Array<{ entryId: number, model: string, dim: number, vector: Float32Array, created_at: number }>} векторы.
   */
  listEmbeddings(model) {
    return this.#db
      .prepare(`
        SELECT embeddings.* FROM embeddings
        JOIN entries ON entries.id = embeddings.entry_id
        WHERE embeddings.model = ? AND entries.namespace = ?
        ORDER BY embeddings.entry_id
      `)
      .all(requireString(model, 'embedding.model'), this.#namespace)
      .map((row) => this.#embeddingRow(row))
  }

  /**
   * Записи без вектора выбранной модели — вход фонового бэкфилла.
   *
   * @param {string} model — id модели.
   * @returns {Array<Record<string, unknown>>} записи без embeddings.
   */
  listEntriesWithoutEmbedding(model) {
    return this.#db
      .prepare(`
        SELECT entries.* FROM entries
        LEFT JOIN embeddings ON embeddings.entry_id = entries.id AND embeddings.model = ?
        WHERE entries.namespace = ? AND entries.status != 'stale' AND embeddings.entry_id IS NULL
        ORDER BY entries.id
      `)
      .all(requireString(model, 'embedding.model'), this.#namespace)
      .map((row) => ({ ...row }))
  }

  /**
   * Удалить вектор записи/модели.
   *
   * @param {number} entryId — id записи.
   * @param {string} model — id модели.
   * @returns {boolean} true, если строка была.
   */
  deleteEmbedding(entryId, model) {
    this.#assertWritable()
    const info = this.#db
      .prepare('DELETE FROM embeddings WHERE entry_id = ? AND model = ?')
      .run(requireEntryId(entryId), requireString(model, 'embedding.model'))
    return Number(info.changes) > 0
  }

  /**
   * Преобразовать строку embeddings в вектор.
   *
   * @param {Record<string, unknown>} row — строка БД.
   * @returns {{ entryId: number, model: string, dim: number, vector: Float32Array, created_at: number }} вектор.
   */
  #embeddingRow(row) {
    const bytes = row.vector instanceof Uint8Array ? row.vector : Uint8Array.from(row.vector ?? [])
    const vector = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
    return { entryId: Number(row.entry_id), model: row.model, dim: Number(row.dim), vector, created_at: Number(row.created_at) }
  }

  /**
   * Полнотекстовый поиск FTS5 (`MATCH`) по своему namespace, сортировка по
   * `bm25` (меньше — лучше). `stale` не возвращается никогда; `kinds`,
   * `status: "verified"` и TTL (`expiresBefore`) сужают выборку. Пустой или
   * синтаксически невалидный запрос даёт пустой массив (поиск не должен ронять
   * ход), а поломка БД (например, нет таблицы FTS) — исключение: её нельзя
   * выдавать за «ничего не найдено».
   *
   * @param {string} query — запрос FTS5.
   * @param {object} [options] — фильтры.
   * @param {number} [options.limit] — топ-k.
   * @param {readonly string[]} [options.kinds] — только эти `kind`.
   * @param {'verified' | 'all'} [options.status] — `verified` — только проверенные.
   * @param {Record<string, number>} [options.expiresBefore] — TTL: для указанных `kind` запись живёт, пока `created_at > cutoff` (мс).
   * @param {Record<string, number>} [options.classExpiresBefore] — TTL по классам (cards/facts).
   * @returns {Array<Record<string, unknown>>} найденные строки с полем `score`.
   */
  searchEntries(query, options = {}) {
    return this.#searchFts('entries_fts', query, options)
  }

  /**
   * Лексический поиск по стеммированному индексу (`entries_fts_lex`, задача 020).
   * Запрос должен быть уже собран из основ (Snowball/мягкие основы/синонимы).
   *
   * @param {string} query — FTS5-запрос по основам.
   * @param {object} [options] — те же фильтры, что у `searchEntries`.
   * @returns {Array<Record<string, unknown>>} строки с `score` (bm25).
   */
  searchLex(query, options = {}) {
    return this.#searchFts('entries_fts_lex', query, options)
  }

  /**
   * Поиск по trigram-индексу (`entries_fts_trigram`, задача 020): переживает
   * опечатки и подстроки. Запрос — OR триграмм; окончательный ранжир делает
   * вызывающий слой по similarity.
   *
   * @param {string} query — FTS5-запрос из триграмм.
   * @param {object} [options] — те же фильтры, что у `searchEntries`.
   * @returns {Array<Record<string, unknown>>} строки с `score` (bm25).
   */
  searchTrigram(query, options = {}) {
    return this.#searchFts('entries_fts_trigram', query, options)
  }

  /**
   * Все verified-ответы этого namespace (без фильтра по заголовку) — для отбора
   * числовых ответов в L1-контексте на парафразах (задача 081: «произведение
   * 47 и 19» → answer «47 × 19»). TTL применяет вызывающий слой (isExpired).
   *
   * @param {{ limit?: number }} [options] — предел.
   * @returns {Array<Record<string, unknown>>} записи `kind = 'answer'`.
   */
  listVerifiedAnswers({ limit = 20 } = {}) {
    const size = Number.isSafeInteger(limit) && limit > 0 ? limit : 20
    return this.#db
      .prepare(`
        SELECT entries.*
        FROM entries
        WHERE entries.namespace = ? AND entries.status = 'verified' AND entries.kind = 'answer' AND entries.superseded_by IS NULL
        ORDER BY entries.updated_at DESC
      `)
      .all(this.#namespace)
      .slice(0, size)
  }

  /**
   * Все verified-знания namespace (кроме чанков индексатора) — для
   * авто-консолидации (089): проверка trusted-источников и конфликтов по
   * заголовку/числам. Индексатор (`author = 'indexer'`) не знание.
   *
   * @param {{ limit?: number }} [options] — предел.
   * @returns {Array<Record<string, unknown>>} verified-записи.
   */
  listVerifiedKnowledge({ limit = 2000 } = {}) {
    const size = Number.isSafeInteger(limit) && limit > 0 ? limit : 2000
    return this.#db
      .prepare(`
        SELECT entries.*
        FROM entries
        WHERE entries.namespace = ? AND entries.status = 'verified' AND COALESCE(entries.author, '') <> 'indexer'
        ORDER BY entries.updated_at DESC, entries.id DESC
      `)
      .all(this.#namespace)
      .slice(0, size)
  }

  /**
   * Отдельный канал Q&A: `verified`-записи `kind = 'answer'`, в заголовке
   * которых встречается запрос (задача 020). Точное совпадение заголовка идёт
   * первым; общий ранжир/скор назначает `memory.search`.
   *
   * @param {string} query — запрос (сравнивается без регистра).
   * @param {{ limit?: number }} [options] — предел.
   * @returns {Array<Record<string, unknown>>} записи с `title_rank` (0 — точное совпадение).
   */
  searchVerifiedAnswersByTitle(query, { limit = 5 } = {}) {
    if (typeof query !== 'string' || query.trim() === '') return []
    const size = Number.isSafeInteger(limit) && limit > 0 ? limit : 5
    const normalized = normalizeAnswerText(query)
    // SQLite lower() не складывает кириллицу, поэтому сравнение делаем в JS:
    // verified-ответов немного, а `%`/`_` в запросе не должны быть LIKE-шаблоном.
    // Совпадение двустороннее (077): write-back сохраняет заголовок как
    // усечённый вопрос, поэтому запрос может быть длиннее заголовка — без
    // обратного сравнения тот же вопрос терял свой verified-ответ. Обратное
    // сравнение — только ПРЕФИКС (запрос начинается с заголовка): вхождение в
    // любом месте глушило L2/L3 на составном запросе («напомни: <вопрос> и ещё
    // <задача>») и отдавало неполный ответ.
    return this.#db
      .prepare(`
        SELECT entries.*
        FROM entries
        WHERE entries.namespace = ? AND entries.status = 'verified' AND entries.kind = 'answer' AND entries.superseded_by IS NULL
        ORDER BY entries.updated_at DESC
      `)
      .all(this.#namespace)
      .filter((row) => {
        const title = normalizeAnswerText(row.title)
        if (title === '') return false
        if (title.includes(normalized)) return true
        const trimmedTitle = stripTruncationMark(title)
        return trimmedTitle.length >= ANSWER_TITLE_MIN_CHARS && normalized.startsWith(trimmedTitle)
      })
      .sort((left, right) => {
        const leftKey = normalizeAnswerText(left.title)
        const rightKey = normalizeAnswerText(right.title)
        const leftRank = leftKey === normalized ? 0 : 1
        const rightRank = rightKey === normalized ? 0 : 1
        return leftRank - rightRank || Number(right.updated_at) - Number(left.updated_at)
      })
      .slice(0, size)
      .map((row) => ({ ...row, title_rank: normalizeAnswerText(row.title) === normalized ? 0 : 1 }))
  }

  /**
   * Общий FTS-запрос по указанной таблице (raw/lex/trigram).
   *
   * @param {'entries_fts' | 'entries_fts_lex' | 'entries_fts_trigram'} table — FTS-таблица.
   * @param {string} query — MATCH-запрос.
   * @param {object} [options] — фильтры.
   * @returns {Array<Record<string, unknown>>} строки с `score`.
   */
  #searchFts(table, query, { limit = DEFAULT_SEARCH_LIMIT, kinds, status, expiresBefore, classExpiresBefore } = {}) {
    if (typeof query !== 'string' || query.trim() === '') return []
    const size = Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_SEARCH_LIMIT
    const params = [query, this.#namespace]
    let sql = `
      SELECT entries.*, bm25(${table}) AS score
      FROM ${table}
      JOIN entries ON entries.id = ${table}.rowid
      WHERE ${table} MATCH ? AND entries.namespace = ? AND entries.status != 'stale'
        AND entries.superseded_by IS NULL
    `
    if (status === 'verified') sql += " AND entries.status = 'verified'"
    if (Array.isArray(kinds) && kinds.length > 0) {
      sql += ` AND entries.kind IN (${kinds.map(() => '?').join(', ')})`
      params.push(...kinds)
    }
    if (expiresBefore !== null && typeof expiresBefore === 'object') {
      const cutoffs = Object.entries(expiresBefore).filter(([, cutoff]) => Number.isFinite(cutoff))
      if (cutoffs.length > 0) {
        sql += ` AND (entries.class IS NOT NULL OR (CASE entries.kind ${cutoffs.map(() => 'WHEN ? THEN entries.created_at > ?').join(' ')} ELSE 1 END))`
        for (const [kind, cutoff] of cutoffs) params.push(kind, cutoff)
      }
    }
    if (classExpiresBefore !== null && typeof classExpiresBefore === 'object') {
      const cutoffs = Object.entries(classExpiresBefore).filter(([, cutoff]) => Number.isFinite(cutoff))
      if (cutoffs.length > 0) {
        sql += ` AND (entries.kind IN ('doc', 'code-note') OR (CASE entries.class ${cutoffs.map(() => 'WHEN ? THEN entries.created_at > ?').join(' ')} ELSE 1 END))`
        for (const [entryClass, cutoff] of cutoffs) params.push(entryClass, cutoff)
      }
    }
    sql += ' ORDER BY score LIMIT ?'
    params.push(size)

    try {
      return this.#db.prepare(sql).all(...params).map((row) => ({ ...row }))
    } catch (error) {
      if (isFtsQueryError(error)) return []
      throw error
    }
  }

  /**
   * Обновить поля записи в своём namespace (белый список колонок). Нужно
   * `memory.write` (confidence, провенанс) и будущим `memory.verify` /
   * `memory.invalidate` (status).
   *
   * @param {number} id — идентификатор записи.
   * @param {object} patch — что менять; неизвестные ключи игнорируются.
   * @param {string} [patch.status] — `draft` | `verified` | `stale`.
   * @param {number} [patch.confidence] — уверенность 0..1.
   * @param {string | null} [patch.sourcePath] — основной файл-источник.
   * @param {string | null} [patch.sourceRef] — основной ref источника.
   * @param {number} [patch.updatedAt] — время обновления, мс.
   * @returns {Record<string, unknown> | null} обновлённая строка или `null`, если записи нет в namespace.
   */
  updateEntry(id, patch = {}) {
    this.#assertWritable()
    const entryId = requireEntryId(id)
    validateEntryPatch(patch)
    const columns = {
      status: 'status',
      confidence: 'confidence',
      sourcePath: 'source_path',
      sourceRef: 'source_ref',
      updatedAt: 'updated_at',
      class: 'class',
      version: 'version',
      supersededBy: 'superseded_by',
      staleReason: 'stale_reason',
      title: 'title',
      text: 'text',
      hash: 'hash',
      identity: 'identity',
    }
    const assignments = []
    const values = []
    for (const [key, column] of Object.entries(columns)) {
      if (patch[key] === undefined) continue
      assignments.push(`${column} = ?`)
      values.push(patch[key])
    }
    if (assignments.length === 0) return this.getEntry(entryId)

    const info = this.#db
      .prepare(`UPDATE entries SET ${assignments.join(', ')} WHERE id = ? AND namespace = ?`)
      .run(...values, entryId, this.#namespace)
    if (Number(info.changes) === 0) return null
    this.#notify('update', [entryId])
    return this.getEntry(entryId)
  }

  /**
   * Добавить провенанс к записи (union по источнику, дубликаты игнорируются).
   * Вызывается после `insertEntry`/`updateEntry`; хранит полный список
   * источников, тогда как `entries.source_path`/`source_ref` — основной.
   *
   * @param {number} entryId — идентификатор записи.
   * @param {ReadonlyArray<{ path?: string, ref?: string }>} sources — источники.
   * @returns {number} сколько новых связей добавлено.
   */
  addEntrySources(entryId, sources = []) {
    this.#assertWritable()
    const id = requireEntryId(entryId)
    const exists = this.#db.prepare('SELECT 1 AS ok FROM entries WHERE id = ? AND namespace = ?').get(id, this.#namespace)
    if (exists === undefined) {
      throw new Error(`dsh-memory: запись ${id} не найдена в namespace "${this.#namespace}"`)
    }
    const insert = this.#db.prepare('INSERT OR IGNORE INTO entry_sources (entry_id, path, ref) VALUES (?, ?, ?)')
    let added = 0
    for (const source of sources) {
      const info = insert.run(id, source?.path ?? '', source?.ref ?? '')
      added += Number(info.changes)
    }
    return added
  }

  /**
   * Прочитать полный провенанс записи из своего namespace.
   *
   * @param {number} entryId — идентификатор записи.
   * @returns {Array<{ path: string | null, ref: string | null }>} источники в порядке `path`, `ref`.
   */
  listEntrySources(entryId) {
    const id = requireEntryId(entryId)
    return this.#db
      .prepare(`
        SELECT entry_sources.path AS path, entry_sources.ref AS ref
        FROM entry_sources
        JOIN entries ON entries.id = entry_sources.entry_id
        WHERE entries.id = ? AND entries.namespace = ?
        ORDER BY entry_sources.path, entry_sources.ref
      `)
      .all(id, this.#namespace)
      .map((row) => ({ path: row.path === '' ? null : row.path, ref: row.ref === '' ? null : row.ref }))
  }

  /**
   * Пометить `stale` записи своего namespace, связанные с источником: путь
   * (`entries.source_path` или `entry_sources.path`) или ref (`entries.source_ref`
   * или `entry_sources.ref`). Уже stale записи повторно не считаются — возврат
   * равен числу записей, которые стали stale этим вызовом. Нужно
   * `memory.invalidate` (задача 006).
   *
   * @param {{ path?: string | null, ref?: string | null }} source — что инвалидировать; нужен хотя бы один.
   * @param {number} [updatedAt] — время изменения, мс; по умолчанию часы хранилища.
   * @returns {number} сколько записей стало stale.
   */
  invalidateBySource({ path = null, ref = null } = {}, updatedAt) {
    this.#assertWritable()
    const sourcePath = path === null || path === undefined ? null : requireString(path, 'path')
    const sourceRef = ref === null || ref === undefined ? null : requireString(ref, 'ref')
    if (sourcePath === null && sourceRef === null) {
      throw new TypeError('dsh-memory: invalidate нужен path или ref')
    }
    const info = this.#db
      .prepare(`
        UPDATE entries SET status = 'stale', updated_at = ?
        WHERE namespace = ? AND status != 'stale' AND (
          (? IS NOT NULL AND source_path = ?)
          OR (? IS NOT NULL AND source_ref = ?)
          OR id IN (
            SELECT entry_sources.entry_id FROM entry_sources
            WHERE (? IS NOT NULL AND entry_sources.path = ?)
               OR (? IS NOT NULL AND entry_sources.ref = ?)
          )
        )
      `)
      .run(
        updatedAt ?? this.#now(),
        this.#namespace,
        sourcePath,
        sourcePath,
        sourceRef,
        sourceRef,
        sourcePath,
        sourcePath,
        sourceRef,
        sourceRef,
      )
    const affected = Number(info.changes)
    if (affected > 0) this.#notify('invalidate', [])
    return affected
  }

  /**
   * Записать или обновить источник индексатора (`sources`). Ключ — путь от
   * корня воркспейса: повторная индексация обновляет `sha256`/`mtime`.
   *
   * @param {object} source — источник.
   * @param {string} source.path — путь от корня воркспейса.
   * @param {string} source.sha256 — хэш файла.
   * @param {number} [source.mtime] — время изменения файла, мс; по умолчанию «сейчас».
   * @param {number} [source.indexedAt] — время индексации, мс; по умолчанию «сейчас».
   * @returns {void}
   */
  upsertSource({ path, sha256, mtime, indexedAt, workspace = '' } = {}) {
    this.#assertWritable()
    const now = this.#now()
    this.#db
      .prepare(`
        INSERT INTO sources (workspace, path, sha256, indexed_at, mtime)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(workspace, path) DO UPDATE SET
          sha256 = excluded.sha256,
          indexed_at = excluded.indexed_at,
          mtime = excluded.mtime
      `)
      .run(workspace ?? '', requireString(path, 'source.path'), requireString(sha256, 'source.sha256'), indexedAt ?? now, mtime ?? now)
  }

  /**
   * Прочитать источник индексатора по пути.
   *
   * @param {string} path — путь от корня воркспейса.
   * @returns {Record<string, unknown> | null} строка `sources` или `null`.
   */
  getSource(path, { workspace } = {}) {
    const key = requireString(path, 'source.path')
    if (workspace === undefined) {
      const any = this.#db.prepare('SELECT * FROM sources WHERE path = ?').get(key)
      return any === undefined ? null : { ...any }
    }
    // Точный workspace важнее legacy-строки workspace=''.
    let row = this.#db.prepare('SELECT * FROM sources WHERE path = ? AND workspace = ?').get(key, workspace)
    if (row === undefined) row = this.#db.prepare("SELECT * FROM sources WHERE path = ? AND workspace = ''").get(key)
    return row === undefined ? null : { ...row }
  }

  /**
   * Все источники индексатора (задача 014): по ним находится исчезнувший файл.
   *
   * @returns {Array<Record<string, unknown>>} строки `sources`, отсортированы по пути.
   */
  listSources({ workspace } = {}) {
    const rows = workspace === undefined
      ? this.#db.prepare('SELECT * FROM sources ORDER BY path').all()
      : this.#db.prepare("SELECT * FROM sources WHERE workspace = ? OR workspace = '' ORDER BY path").all(workspace)
    return rows.map((row) => ({ ...row }))
  }

  /**
   * Удалить источник индексатора (файл удалён/исключён из обхода).
   *
   * @param {string} path — путь от корня воркспейса.
   * @returns {boolean} true, если строка была.
   */
  deleteSource(path, { workspace } = {}) {
    this.#assertWritable()
    const key = requireString(path, 'source.path')
    const info = workspace === undefined
      ? this.#db.prepare('DELETE FROM sources WHERE path = ?').run(key)
      : this.#db.prepare('DELETE FROM sources WHERE path = ? AND workspace = ?').run(key, workspace)
    return Number(info.changes) > 0
  }

  /**
   * Пометить чанки индексатора по файлу `stale` (задача 014). Записи
   * `memory.write` с тем же `source_path` не трогаются — у них свой жизненный
   * цикл (`memory.invalidate`), а индексатор отвечает только за свои чанки.
   *
   * @param {string} sourcePath — путь от корня воркспейса.
   * @param {number} [updatedAt] — время пометки, мс; по умолчанию часы хранилища.
   * @returns {number} сколько чанков переведено в `stale`.
   */
  staleIndexedChunks(sourcePath, updatedAt, reason = 'source_changed', { includeStale = false } = {}) {
    this.#assertWritable()
    const info = this.#db
      .prepare(`UPDATE entries SET status = 'stale', stale_reason = ?, updated_at = ? WHERE namespace = ? AND source_path = ? AND author = 'indexer'${includeStale ? '' : " AND status != 'stale'"}`)
      .run(reason, updatedAt ?? this.#now(), this.#namespace, requireString(sourcePath, 'sourcePath'))
    const affected = Number(info.changes)
    if (affected > 0) this.#notify('stale', [])
    return affected
  }

  /**
   * Удалить stale-записи старше TTL (задача 043). Перед удалением проверяет
   * namespace; возвращает число удалённых.
   *
   * @param {number} cutoff — timestamp, раньше которого stale считается мусором.
   * @returns {number} сколько удалено.
   */
  deleteStaleBefore(cutoff) {
    this.#assertWritable()
    const threshold = Number(cutoff)
    if (!Number.isFinite(threshold)) throw new TypeError('dsh-memory: deleteStaleBefore нужен timestamp')
    const info = this.#db
      .prepare("DELETE FROM entries WHERE namespace = ? AND status = 'stale' AND updated_at < ?")
      .run(this.#namespace, threshold)
    if (Number(info.changes) > 0) this.#notify('delete', [])
    return Number(info.changes)
  }

  /**
   * Схлопнуть FTS-индексы после массового удаления, чтобы VACUUM вернул место.
   *
   * @returns {void}
   */
  optimizeFts() {
    this.#assertWritable()
    for (const table of ['entries_fts', 'entries_fts_lex', 'entries_fts_trigram']) {
      try { this.#db.exec(`INSERT INTO ${table}(${table}) VALUES ('optimize')`) } catch { /* таблицы может не быть */ }
    }
  }

  /**
   * Перенести WAL в основной файл и обрезать его (после VACUUM).
   *
   * @returns {void}
   */
  checkpointTruncate() {
    this.#assertWritable()
    try { this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* не критично */ }
  }

  /**
   * Выполнить VACUUM (вне транзакции); возвращает размер файла после.
   *
   * @returns {number} размер БД в байтах после VACUUM.
   */
  vacuum() {
    this.#assertWritable()
    this.#db.exec('VACUUM')
    return statSync(this.#file).size
  }

  /**
   * Записать событие в `metrics` (задача 007). `payload` сериализуется в JSON:
   * схема §5.1 хранит `event` и `payload`, а поля события (query_hash, hits,
   * latency_ms и т.п.) — внутри payload.
   *
   * @param {string} event — тип события (`search`, `write`, `verify`, `route`).
   * @param {Record<string, unknown>} [payload] — данные события.
   * @param {number} [ts] — время события, мс; по умолчанию часы хранилища.
   * @returns {boolean} true, если записано; false при BUSY (метрика пропущена).
   */
  recordMetric(event, payload = {}, ts) {
    this.#assertWritable()
    try {
      this.#db
        .prepare('INSERT INTO metrics (ts, event, payload) VALUES (?, ?, ?)')
        .run(ts ?? this.#now(), requireString(event, 'event'), JSON.stringify(payload ?? {}))
      return true
    } catch (error) {
      // Метрика вспомогательная: при BUSY (host busy_timeout=250мс) ход не
      // должен ждать/падать из-за неё.
      if (/SQLITE_BUSY|database is locked/iu.test(String(error?.message ?? error))) return false
      throw error
    }
  }

  /**
   * Прочитать события `metrics` в порядке записи. Битый JSON в payload не роняет
   * чтение (payload = null): таблица может содержать старые/ручные строки.
   *
   * @param {{ event?: string, since?: number }} [options] — фильтр по типу события и нижней границе ts (мс, включительно).
   * @returns {Array<{ ts: number, event: string, payload: Record<string, unknown> | null }>} события.
   */
  listMetrics({ event, since } = {}) {
    // 084 (ревью): since — чтобы бюджет облака не читал всю историю metrics в
    // горячем пути (окно фильтруется в SQL, а не в JS).
    const conditions = []
    const params = []
    if (event !== undefined) {
      conditions.push('event = ?')
      params.push(requireString(event, 'event'))
    }
    if (since !== undefined) {
      if (typeof since !== 'number' || !Number.isFinite(since)) throw new TypeError('dsh-memory: listMetrics.since должен быть числом (мс)')
      conditions.push('ts >= ?')
      params.push(since)
    }
    const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : ''
    const rows = this.#db.prepare(`SELECT ts, event, payload FROM metrics${where} ORDER BY ts, rowid`).all(...params)
    return rows.map((row) => ({ ts: Number(row.ts), event: row.event, payload: parseMetricPayload(row.payload) }))
  }

  /**
   * Сколько записей в namespace (все статусы).
   *
   * @returns {number} число записей.
   */
  countEntries() {
    return Number(this.#db.prepare('SELECT count(*) AS n FROM entries WHERE namespace = ?').get(this.#namespace).n)
  }

  /**
   * Перенести запись в архив (без физического удаления данных) и убрать из
   * активной выдачи/FTS. Провенанс сохраняется JSON-снимком.
   *
   * @param {number} id — id записи.
   * @param {{ reason?: string, mergedInto?: number | null, now?: number }} [options] — причина/канон.
   * @returns {boolean} true, если запись архивирована.
   */
  archiveEntry(id, { reason = 'retention', mergedInto = null, now = this.#now() } = {}) {
    this.#assertWritable()
    const entryId = requireEntryId(id)
    const entry = this.getEntry(entryId)
    if (entry === null) return false
    const sources = this.listEntrySources(entryId)
    const info = this.#db.prepare(`
      INSERT INTO archive
        (entry_id, namespace, kind, title, text, status, confidence, source_path, source_ref, author,
         created_at, updated_at, hash, class, version, superseded_by, sources, archived_at, reason, merged_into)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.id, entry.namespace, entry.kind, entry.title, entry.text, entry.status, entry.confidence,
      entry.source_path, entry.source_ref, entry.author, entry.created_at, entry.updated_at, entry.hash,
      entry.class, entry.version ?? 1, entry.superseded_by ?? null, JSON.stringify(sources), now,
      String(reason), mergedInto,
    )
    if (Number(info.changes) === 0) return false
    this.#db.prepare('DELETE FROM entries WHERE id = ? AND namespace = ?').run(entryId, this.#namespace)
    this.#notify('delete', [entryId])
    return true
  }

  /**
   * Архивировать подходящие записи по предикату.
   *
   * @param {string} where — SQL-предикат по `entries`.
   * @param {unknown[]} params — параметры предиката.
   * @param {string} reason — причина архива.
   * @param {number} [now] — время.
   * @returns {number} сколько записей архивировано.
   */
  archiveWhere(where, params = [], reason = 'retention', now = this.#now()) {
    this.#assertWritable()
    const rows = this.#db.prepare(`SELECT id FROM entries WHERE namespace = ? AND (${where})`).all(this.#namespace, ...params)
    let archived = 0
    for (const row of rows) if (this.archiveEntry(row.id, { reason, now })) archived += 1
    return archived
  }

  /**
   * Сколько записей в архиве namespace.
   *
   * @param {string} [reason] — фильтр по причине.
   * @returns {number} количество.
   */
  countArchived(reason) {
    try {
      const row = reason === undefined
        ? this.#db.prepare('SELECT count(*) AS n FROM archive WHERE namespace = ?').get(this.#namespace)
        : this.#db.prepare('SELECT count(*) AS n FROM archive WHERE namespace = ? AND reason = ?').get(this.#namespace, reason)
      return Number(row?.n) || 0
    } catch {
      // Pre-v7 БД в read-only аудите не имеет archive: считаем 0, не падаем.
      return 0
    }
  }

  /**
   * Прочитать архивную запись по исходному id.
   *
   * @param {number} entryId — исходный id.
   * @returns {Record<string, unknown> | null} архивная строка.
   */
  getArchived(entryId) {
    const row = this.#db.prepare('SELECT * FROM archive WHERE namespace = ? AND entry_id = ? ORDER BY id DESC LIMIT 1').get(this.#namespace, requireEntryId(entryId))
    return row === undefined ? null : { ...row }
  }

  /**
   * Сколько новых записей memory_write за окно (namespace/quota_key).
   *
   * @param {number} cutoff — начало окна (мс).
   * @param {string} [quotaKey] — ключ сессии/воркспейса.
   * @returns {number} количество.
   */
  countQuotaWrites(cutoff, quotaKey) {
    const row = quotaKey === undefined
      ? this.#db.prepare('SELECT count(*) AS n FROM write_quota WHERE namespace = ? AND created_at > ?').get(this.#namespace, cutoff)
      : this.#db.prepare('SELECT count(*) AS n FROM write_quota WHERE namespace = ? AND quota_key = ? AND created_at > ?').get(this.#namespace, quotaKey, cutoff)
    return Number(row?.n) || 0
  }

  /** Время самой старой записи в окне (для reset_at) или null. */
  oldestQuotaWrite(cutoff, quotaKey) {
    const row = quotaKey === undefined
      ? this.#db.prepare('SELECT min(created_at) AS ts FROM write_quota WHERE namespace = ? AND created_at > ?').get(this.#namespace, cutoff)
      : this.#db.prepare('SELECT min(created_at) AS ts FROM write_quota WHERE namespace = ? AND quota_key = ? AND created_at > ?').get(this.#namespace, quotaKey, cutoff)
    return row?.ts === null || row?.ts === undefined ? null : Number(row.ts)
  }

  /**
   * Зафиксировать новую запись memory_write.
   *
   * @param {string} quotaKey — ключ.
   * @param {number} at — время.
   * @returns {void}
   */
  recordQuotaWrite(quotaKey, at = this.#now(), { cutoff = at - 24 * 60 * 60 * 1_000 } = {}) {
    this.#assertWritable()
    // Opportunistic cleanup: строки старше окна не нужны для rolling-квоты.
    this.#db.prepare('DELETE FROM write_quota WHERE namespace = ? AND created_at <= ?').run(this.#namespace, cutoff)
    this.#db.prepare('INSERT INTO write_quota (namespace, quota_key, created_at) VALUES (?, ?, ?)').run(this.#namespace, quotaKey, at)
  }

  /**
   * Сколько записей в namespace по статусам.
   *
   * @returns {Array<{ status: string, count: number }>} счётчики по статусам (только непустые).
   */
  countEntriesByStatus() {
    return this.#db
      .prepare('SELECT status, count(*) AS n FROM entries WHERE namespace = ? GROUP BY status')
      .all(this.#namespace)
      .map((row) => ({ status: row.status, count: Number(row.n) }))
  }

  /**
   * Сколько записей в namespace по авторам. Нужно, чтобы отделить чанки
   * индексатора от ручных/модельных знаний в `memory_stats`: `by_status`
   * смешивает эти классы.
   *
   * @returns {Array<{ author: string, count: number }>} счётчики; пустой автор — `''`.
   */
  countEntriesByAuthor() {
    return this.#db
      .prepare("SELECT coalesce(author, '') AS author, count(*) AS n FROM entries WHERE namespace = ? GROUP BY coalesce(author, '') ORDER BY n DESC")
      .all(this.#namespace)
      .map((row) => ({ author: String(row.author), count: Number(row.n) }))
  }

  /**
   * Счётчик записей по source_path (`(none)` для записей без источника).
   *
   * @returns {Array<{ path: string, count: number }>} счётчики.
   */
  countEntriesBySource() {
    return this.#db.prepare("SELECT COALESCE(source_path, '') AS path, count(*) AS count FROM entries WHERE namespace = ? AND status != 'stale' GROUP BY COALESCE(source_path, '') ORDER BY path").all(this.#namespace)
  }

  /**
   * Сколько записей каждого класса.
   *
   * @returns {Array<{ class: string, count: number }>} строки.
   */
  countEntriesByClass() {
    return this.#db.prepare('SELECT class, count(*) AS count FROM entries WHERE namespace = ? GROUP BY class').all(this.#namespace)
  }

  /**
   * Статистика indexer vs knowledge: чанки индексатора отдельно от знаний.
   *
   * @returns {{ indexer_chunks: number, knowledge_entries: number, knowledge_verified: number, knowledge_draft: number }} счётчики.
   */
  countKnowledgeStats() {
    const row = this.#db.prepare(`
      SELECT
        sum(CASE WHEN author = 'indexer' THEN 1 ELSE 0 END) AS indexer_chunks,
        sum(CASE WHEN author <> 'indexer' OR author IS NULL THEN 1 ELSE 0 END) AS knowledge_entries,
        sum(CASE WHEN (author <> 'indexer' OR author IS NULL) AND status = 'verified' THEN 1 ELSE 0 END) AS knowledge_verified,
        sum(CASE WHEN (author <> 'indexer' OR author IS NULL) AND status = 'draft' THEN 1 ELSE 0 END) AS knowledge_draft
      FROM entries WHERE namespace = ?
    `).get(this.#namespace)
    return {
      indexer_chunks: Number(row?.indexer_chunks) || 0,
      knowledge_entries: Number(row?.knowledge_entries) || 0,
      knowledge_verified: Number(row?.knowledge_verified) || 0,
      knowledge_draft: Number(row?.knowledge_draft) || 0,
    }
  }

  /**
   * Сколько draft старше отсечки.
   *
   * @param {number} cutoff — время мс.
   * @returns {number} количество.
   */
  countDraftsOlderThan(cutoff) {
    return Number(this.#db.prepare("SELECT count(*) AS n FROM entries WHERE namespace = ? AND status = 'draft' AND created_at < ?").get(this.#namespace, cutoff).n)
  }

  /**
   * Последняя версия decision с тем же заголовком (не superseded).
   *
   * @param {string} title — заголовок.
   * @returns {Record<string, unknown> | null} запись.
   */
  findLatestDecision(title) {
    const row = this.#db.prepare("SELECT * FROM entries WHERE namespace = ? AND kind = 'decision' AND title = ? AND superseded_by IS NULL ORDER BY version DESC LIMIT 1").get(this.#namespace, requireString(title, 'title'))
    return row === undefined ? null : { ...row }
  }

  /**
   * Пометить старую decision замещённой новой версией.
   *
   * @param {number} id — старая запись.
   * @param {number} supersededBy — новая запись.
   * @returns {boolean} true, если обновлена.
   */
  supersedeDecision(id, supersededBy) {
    this.#assertWritable()
    const entryId = requireEntryId(id)
    const newId = requireEntryId(supersededBy)
    const info = this.#db.prepare("UPDATE entries SET superseded_by = ?, status = 'stale', updated_at = ? WHERE id = ? AND namespace = ? AND kind = 'decision'")
      .run(newId, this.#now(), entryId, this.#namespace)
    if (Number(info.changes) > 0) this.#notify('update', [entryId])
    return Number(info.changes) > 0
  }

  /**
   * Найти запись по identity в namespace.
   *
   * @param {string} identity — identity hash.
   * @returns {Record<string, unknown> | null} запись.
   */
  listEntriesBySource(sourcePath) {
    return this.#db.prepare('SELECT * FROM entries WHERE namespace = ? AND source_path = ? ORDER BY id').all(this.#namespace, requireString(sourcePath, 'sourcePath')).map((row) => ({ ...row }))
  }

  findEntryByIdentity(identity) {
    const row = this.#db.prepare('SELECT * FROM entries WHERE namespace = ? AND identity = ? ORDER BY id DESC LIMIT 1').get(this.#namespace, requireString(identity, 'identity'))
    return row === undefined ? null : { ...row }
  }

  /**
   * Пометить verified-записи источника stale, draft — удалить/архивировать.
   *
   * @param {string} sourcePath — путь источника.
   * @param {{ reason?: string, now?: number }} [options] — причина/время.
   * @returns {{ stale: number, removed: number }} счётчики.
   */
  reconcileSource(sourcePath, { reason = 'source_changed', now = this.#now(), removeDrafts = true } = {}) {
    this.#assertWritable()
    const path = requireString(sourcePath, 'sourcePath')
    const rows = this.#db.prepare("SELECT id, status FROM entries WHERE namespace = ? AND source_path = ? AND (author IS NULL OR author <> 'indexer')").all(this.#namespace, path)
    let stale = 0
    let removed = 0
    let touched = 0
    let reverify = 0
    for (const row of rows) {
      if (row.status === 'verified') {
        this.#db.prepare('UPDATE entries SET status = ?, stale_reason = ?, updated_at = ? WHERE id = ?').run('stale', reason, now, row.id)
        stale += 1
        if (reason === 'source_changed') {
          const original = this.getEntry(row.id)
          if (original !== null) {
            try {
              this.insertEntry({
                kind: original.kind,
                title: `${original.title} [reverify]`,
                text: original.text,
                status: 'draft',
                confidence: original.confidence,
                sourcePath: original.source_path,
                sourceRef: original.source_ref,
                author: original.author,
                class: original.class,
                createdAt: now,
                updatedAt: now,
                hash: entryHash(original.kind, `${original.title} [reverify]`, original.text),
              })
              reverify += 1
            } catch { /* reverify draft уже есть */ }
          }
        }
      } else if (row.status === 'draft') {
        if (removeDrafts) {
          this.#db.prepare('DELETE FROM entries WHERE id = ?').run(row.id)
          removed += 1
        } else {
          this.#db.prepare('UPDATE entries SET updated_at = ?, version = version + 1 WHERE id = ?').run(now, row.id)
          touched += 1
        }
      }
    }
    if (stale + removed + touched > 0) {
      try { this.recordMetric(reason, { stale, removed, touched, reverify }) } catch { /* metric */ }
      this.#notify('update', [])
    }
    return { stale, removed, touched, reverify }
  }

  /**
   * Максимальный `indexed_at` среди sources (для refresh TTL автоиндексации).
   * `null`, если sources ещё нет.
   *
   * @returns {number | null} timestamp мс.
   */
  latestSourceIndexedAt() {
    const row = this.#db.prepare('SELECT max(indexed_at) AS latest FROM sources').get()
    if (row?.latest === null || row?.latest === undefined) return null
    const latest = Number(row.latest)
    return Number.isFinite(latest) ? latest : null
  }

  /**
   * Сколько чанков индексатора у источника, включая stale. Индексатор
   * использует это как страховку: запись `sources` могла появиться из
   * `memory_write` до первого индексирования; после invalidate все чанки
   * stale, но файл уже индексировался и не должен оживать автоматически.
   *
   * @param {string} sourcePath — путь от корня воркспейса.
   * @returns {number} число чанков (`author='indexer'`, включая stale).
   */
  countIndexedChunks(sourcePath) {
    return Number(this.#db
      .prepare("SELECT count(*) AS n FROM entries WHERE namespace = ? AND source_path = ? AND author = 'indexer'")
      .get(this.#namespace, requireString(sourcePath, 'sourcePath')).n)
  }

  /**
   * Удалить чанки индексатора для источника (`source_path`). Предикат узкий —
   * `kind = 'doc' AND author = 'indexer'`: записи `memory.write` с тем же
   * `source_path` (провенанс, задача 005) при переиндексации файла обязаны
   * выжить, терять `verified`-факты нельзя.
   *
   * Нужно индексатору: при изменении файла старые чанки уходят, чтобы не
   * нарушать `UNIQUE(hash)` и не оставлять сирот. TTL/`stale` — задача 014;
   * здесь замена версии файла.
   *
   * @param {string} sourcePath — путь от корня воркспейса.
   * @returns {number} сколько чанков удалено.
   */
  deleteIndexedChunks(sourcePath) {
    const info = this.#db
      .prepare("DELETE FROM entries WHERE namespace = ? AND source_path = ? AND kind = 'doc' AND author = 'indexer'")
      .run(this.#namespace, requireString(sourcePath, 'sourcePath'))
    return Number(info.changes)
  }

  /**
   * Выполнить синхронную операцию в транзакции: `COMMIT` при успехе,
   * `ROLLBACK` при любой ошибке. Нужно индексатору, чтобы замена чанков файла
   * (удаление старых → вставка новых → отметка источника) была атомарной и
   * сбой не оставлял файл без индекса.
   *
   * @template T
   * @param {() => T} callback — работа внутри транзакции.
   * @returns {T} результат `callback`.
   */
  transaction(callback) {
    this.#assertWritable()
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = callback()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.#db.exec('ROLLBACK')
      } catch {
        // Транзакцию уже откатило SQLite — исходная ошибка важнее.
      }
      throw error
    }
  }

  /** Закрыть БД; повторный вызов безопасен. */
  close() {
    if (this.#db.isOpen) this.#db.close()
  }
}

/**
 * Проверить, что значение — непустая строка, и вернуть её.
 *
 * @param {unknown} value — проверяемое значение.
 * @param {string} field — имя поля для сообщения об ошибке.
 * @returns {string} исходная строка.
 */
function requireString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`dsh-memory: поле "${field}" должно быть непустой строкой`)
  }
  return value
}

/**
 * Проверить, что значение — идентификатор записи (целое ≥ 1).
 *
 * @param {unknown} value — проверяемое значение.
 * @returns {number} идентификатор.
 */
function requireEntryId(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError('dsh-memory: id записи должен быть целым ≥ 1')
  }
  return value
}

/**
 * Проверить поля `updateEntry` (контракт для `memory.write`/`verify`/
 * `invalidate`): статус из списка, confidence 0..1, провенанс — строка/null.
 *
 * @param {unknown} patch — объект изменений.
 * @returns {void}
 */
function validateEntryPatch(patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new TypeError('dsh-memory: updateEntry ждёт объект изменений')
  }
  if (patch.status !== undefined && !ENTRY_STATUSES.includes(patch.status)) {
    throw new TypeError(`dsh-memory: status должен быть одним из ${ENTRY_STATUSES.join(', ')}; получено "${patch.status}"`)
  }
  if (patch.confidence !== undefined
    && (typeof patch.confidence !== 'number' || !Number.isFinite(patch.confidence) || patch.confidence < 0 || patch.confidence > 1)) {
    throw new TypeError('dsh-memory: confidence должна быть числом 0..1')
  }
  for (const field of ['sourcePath', 'sourceRef']) {
    const value = patch[field]
    if (value !== undefined && value !== null && (typeof value !== 'string' || value.trim() === '')) {
      throw new TypeError(`dsh-memory: ${field} должен быть непустой строкой или null`)
    }
  }
  if (patch.updatedAt !== undefined && (!Number.isSafeInteger(patch.updatedAt) || patch.updatedAt < 0)) {
    throw new TypeError('dsh-memory: updatedAt должен быть целым ≥ 0')
  }
  if (patch.class !== undefined && !['cards', 'facts', 'decisions'].includes(patch.class)) {
    throw new TypeError('dsh-memory: class должен быть cards | facts | decisions')
  }
  if (patch.version !== undefined && (!Number.isSafeInteger(patch.version) || patch.version < 1)) {
    throw new TypeError('dsh-memory: version должен быть целым ≥ 1')
  }
  if (patch.supersededBy !== undefined && patch.supersededBy !== null && (!Number.isSafeInteger(patch.supersededBy) || patch.supersededBy < 1)) {
    throw new TypeError('dsh-memory: supersededBy должен быть id или null')
  }
}

/** Класс записи по kind/author, если явно не задан. */
function classForEntry(entry) {
  if (entry?.class !== undefined) return entry.class
  if (entry?.kind === 'decision') return 'decisions'
  if (entry?.kind === 'fact') return 'facts'
  if (entry?.kind === 'answer') return 'cards'
  if (entry?.author === 'indexer') return 'facts'
  if (/^(?:cascade|model|triage)(?:$|[:/_-])/iu.test(String(entry?.author ?? ''))) return 'cards'
  return 'facts'
}

/**
 * Привести namespace к безопасному имени файла: `~` уже раскрыт, разделители
 * пути и NUL заменены, ведущие точки не дают имени стать скрытым или `..`.
 *
 * @param {string} namespace — namespace воркспейса.
 * @returns {string} имя файла без расширения.
 */
function namespaceSlug(namespace) {
  return requireString(namespace, 'namespace')
    .replace(/[\\/\0]/g, '_')
    .replace(/^\.+/, '_')
}

/**
 * Раскрыть ведущий `~` в домашний каталог.
 *
 * @param {string} value — путь из конфига.
 * @returns {string} путь без `~`.
 */
function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  return value
}

/**
 * Синтаксическая ли ошибка FTS5-запроса. Только такие ошибки хранилище
 * превращает в пустой результат; «no such table: entries_fts» или закрытая БД
 * — это поломка БД, её проглатывать нельзя. `no such column: X` — тоже ошибка
 * запроса: так FTS5 реагирует на `dsh-memory` (column filter), а не на поломку.
 *
 * @param {unknown} error — ошибка из `node:sqlite`.
 * @returns {boolean} true для ошибки синтаксиса MATCH.
 */
function isFtsQueryError(error) {
  if (error?.code !== 'ERR_SQLITE_ERROR') return false
  return /^(fts5: syntax error|unterminated string|unknown special query|no such column)/i.test(String(error.message ?? ''))
}

/**
 * Разобрать JSON-payload метрики. Битые строки (ручные вставки, старая схема)
 * дают null: чтение статистики не должно падать из-за одной строки.
 *
 * @param {unknown} raw — значение колонки `payload`.
 * @returns {Record<string, unknown> | null} объект или null.
 */
function parseMetricPayload(raw) {
  if (typeof raw !== 'string' || raw === '') return null
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}
