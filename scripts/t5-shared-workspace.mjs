#!/usr/bin/env node
/**
 * Живая проверка T5 (задача 079): shared-факт инжектится в сессии ДРУГОГО
 * воркспейса, даже когда локальные документы сильнее по bm25.
 *
 *   DSH_HOME=~/.dsh node scripts/t5-shared-workspace.mjs [workspace= dsh-kanban]
 *
 * Берёт read-only снимок `shared.db` и `<workspace>.db` (VACUUM INTO во временный
 * каталог), поднимает плагин штатным `apply()` с конфигом живого профиля
 * (shared.enabled/inject, autoindex off) и прогоняет `agent/pre-step` с вопросом
 * T5. Живой сервер не трогаем.
 */
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { existsSync } from 'node:fs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_HOME = resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
const MEMORY_DIR = join(DSH_HOME, 'memory')
const workspaceName = process.argv[2] ?? 'dsh-kanban'
const workspace = resolve(process.env.T5_WORKSPACE ?? join(homedir(), 'projects', workspaceName))
const QUESTION = 'Что записано в shared memory smoke?'
const SHARED_TITLE = 'Shared memory smoke 2026-12-04'
const { DatabaseSync } = process.getBuiltinModule('node:sqlite')

const { apply } = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
const { PRE_STEP_EVENT } = await import(pathToFileURL(join(ROOT, 'lib', 'hook.js')).href)
const { openStore } = await import(pathToFileURL(join(ROOT, 'lib', 'store.js')).href)

const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-t5-'))
try {
  for (const name of ['shared', basename(workspace)]) {
    const source = join(MEMORY_DIR, `${name}.db`)
    if (!existsSync(source)) {
      console.log(`нет ${source} — пропускаю снимок (локальная память ${workspaceName} будет пустой)`)
      continue
    }
    try {
      // Чистый снимок, если БД читается read-only (WAL с готовым -shm).
      const db = new DatabaseSync(source, { readOnly: true })
      db.exec(`VACUUM INTO '${join(dir, `${name}.db`)}'`)
      db.close()
    } catch {
      // WAL-БД без -shm в read-only не открыть — копируем файл как есть.
      copyFileSync(source, join(dir, `${name}.db`))
    }
  }
  const listeners = []
  const services = new Map()
  const ctx = {
    on(event, handler, options) { listeners.push({ event, handler, options }); return () => {} },
    effect() { return () => {} },
    provide(name, value) { services.set(name, value); return () => {} },
    emit() {},
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    tools: { register() { return () => {} } },
  }
  // Конфиг как в живом профиле (shared включён, инъекция включена).
  apply(ctx, {
    db_path: dir,
    namespace: 'auto',
    inject: { enabled: true, top_k: 3, token_budget: 600 },
    search: { snippet_chars: 300 },
    index: { autoindex: false },
    cascade: { enabled: false },
    shared: { enabled: true, namespace: 'shared', kinds: ['fact', 'decision'], require_verified: true, inject: true },
  })
  const decision = await listeners.find((item) => item.event === PRE_STEP_EVENT).handler({
    agent: { session: { header: { cwd: workspace }, events: [] } },
    messages: [{ id: 't5', role: 'user', content: [{ type: 'text', text: QUESTION }], source: { kind: 'user' } }],
    turn: 1,
    step: 1,
    signal: { aborted: false },
  }, async () => ({ kind: 'enter', messages: [] }))
  const injected = decision.messages.map((message) => message.content?.[0]?.text ?? '').join('\n')
  console.log(`workspace: ${workspace} (namespace ${basename(workspace)})`)
  console.log(`вопрос: ${QUESTION}`)
  console.log('injected[0]:', JSON.stringify(injected.split('\n')[0] ?? ''))
  const local = openStore({ dbPath: dir, namespace: basename(workspace) })
  const routes = local.listMetrics({ event: 'route' })
    .map((row) => row.payload)
    .filter((payload) => payload.layer === 'L1')
    .map((payload) => (payload.sources ?? []).map((source) => source.source))
  local.close()
  console.log('L1 sources:', JSON.stringify(routes.slice(-1)[0] ?? []))
  const sharedStore = openStore({ dbPath: dir, namespace: 'shared' })
  const kinds = sharedStore.database.prepare('SELECT kind, count(*) AS c FROM entries GROUP BY kind').all()
  sharedStore.close()
  const sharedDocs = kinds.find((row) => row.kind === 'doc')?.c ?? 0
  console.log('shared kinds:', JSON.stringify(kinds))
  const hasFact = injected.includes(SHARED_TITLE)
  const ok = hasFact && sharedDocs === 0
  console.log(ok
    ? `PASS — «${SHARED_TITLE}» в [memory]-блоке воркспейса ${workspaceName}, shared_docs=0`
    : 'FAIL — shared-факта нет в блоке или в shared попали docs')
  process.exit(ok ? 0 : 1)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
