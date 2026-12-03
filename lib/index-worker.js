/**
 * Worker-поток для фоновой индексации (задача 036): синхронный
 * `indexWorkspace` не должен держать event loop хода. Worker открывает своё
 * соединение к тому же SQLite (WAL) и сообщает summary/ошибку.
 *
 * @module dsh-memory/index-worker
 */

import { parentPort, workerData } from 'node:worker_threads'

import { indexWorkspace } from './indexer.js'
import { maintainStore } from './maintenance.js'
import { openStore, WORKER_BUSY_TIMEOUT_MS } from './store.js'

try {
  const store = openStore({ dbPath: workerData.dbPath, namespace: workerData.namespace, busyTimeoutMs: WORKER_BUSY_TIMEOUT_MS, shared: workerData.shared === true })
  try {
    const summary = indexWorkspace({
      workspace: workerData.workspace,
      store,
      include: workerData.include,
      exclude: workerData.exclude,
      maxChunkTokens: workerData.maxChunkTokens,
      maxFiles: workerData.maxFiles,
      maxBytes: workerData.maxBytes,
      policy: workerData.policy,
    })
    let maintenance = null
    try {
      maintenance = maintainStore(store, {
        cardsTtlMs: (workerData.retention?.cards_days ?? 21) * 24 * 60 * 60 * 1_000,
        draftRetentionMs: (workerData.retention?.draft_age_days ?? 7) * 24 * 60 * 60 * 1_000,
      })
    } catch (error) {
      maintenance = { error: error instanceof Error ? error.message : String(error) }
    }
    parentPort.postMessage({ ok: true, summary: { ...summary, maintenance } })
  } finally {
    store.close()
  }
} catch (error) {
  parentPort.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) })
}
