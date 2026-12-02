/**
 * Near-duplicate дедуп памяти (задача 053).
 *
 * Кандидаты ищутся через FTS того же namespace/kind (не O(n²)); сходство —
 * Jaccard по нормализованным токенам (lowercase, без пунктуации, пробелы
 * схлопнуты). Канон выбирается по verified > draft, числу источников, возрасту
 * и длине; источники объединяются, дубли уходят в архив с `merged_into`.
 *
 * @module dsh-memory/dedupe
 */

/** Порог сходства по умолчанию. */
export const DEDUPE_THRESHOLD = 0.9

/** Сколько кандидатов смотреть на одну запись. */
const CANDIDATE_LIMIT = 50

/** Нормализация текста для сравнения. */
export function normalizeText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

/** Множество токенов. */
export function tokenSet(text) {
  return new Set(normalizeText(text).split(' ').filter(Boolean))
}

/** Jaccard по токенам. */
export function similarity(left, right) {
  const a = left instanceof Set ? left : tokenSet(left)
  const b = right instanceof Set ? right : tokenSet(right)
  if (a.size === 0 && b.size === 0) return 1
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const token of a) if (b.has(token)) intersection += 1
  return intersection / (a.size + b.size - intersection)
}

/** Найти группы near-дублей (union-find по парам). */
export function findDuplicateGroups(store, { threshold = DEDUPE_THRESHOLD, kind, limit = 100_000 } = {}) {
  const rows = store.database.prepare(`
    SELECT id, kind, title, text, status, created_at FROM entries
    WHERE namespace = ? AND status != 'stale' AND superseded_by IS NULL
    ${kind === undefined ? '' : 'AND kind = ?'}
    ORDER BY id LIMIT ?
  `).all(...(kind === undefined ? [store.namespace, limit] : [store.namespace, kind, limit]))
  const parent = new Map(rows.map((row) => [row.id, row.id]))
  const find = (id) => {
    let root = id
    while (parent.get(root) !== root) root = parent.get(root)
    while (parent.get(id) !== id) { const next = parent.get(id); parent.set(id, root); id = next }
    return root
  }
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(rb, ra) }
  const byId = new Map(rows.map((row) => [row.id, row]))
  const tokens = new Map(rows.map((row) => [row.id, tokenSet(`${row.title}\n${row.text}`)]))

  for (const row of rows) {
    const section = String(row.title).includes('→') ? String(row.title).split('→').pop() : String(row.title)
    const query = normalizeText(section) || normalizeText(row.text).split(' ').slice(0, 10).join(' ')
    if (query === '') continue
    let candidates
    try {
      candidates = store.searchEntries(query, { limit: CANDIDATE_LIMIT, status: 'all' })
    } catch {
      continue
    }
    for (const candidate of candidates) {
      if (candidate.id === row.id) continue
      const other = byId.get(candidate.id)
      if (other === undefined || other.kind !== row.kind) continue
      if (similarity(tokens.get(row.id), tokens.get(candidate.id)) >= threshold) union(row.id, candidate.id)
    }
  }

  const groups = new Map()
  for (const id of parent.keys()) {
    const root = find(id)
    const list = groups.get(root) ?? []
    list.push(byId.get(id))
    groups.set(root, list)
  }
  return [...groups.values()].filter((group) => group.length > 1)
}

/** Выбрать канон группы. */
export function pickCanonical(group, store) {
  return [...group].sort((left, right) => {
    const verified = Number(right.status === 'verified') - Number(left.status === 'verified')
    if (verified !== 0) return verified
    const sources = (store.listEntrySources(right.id)?.length ?? 0) - (store.listEntrySources(left.id)?.length ?? 0)
    if (sources !== 0) return sources
    const age = Number(left.created_at) - Number(right.created_at)
    if (age !== 0) return age
    return String(right.text).length - String(left.text).length
  })[0]
}

/**
 * Слить near-дубли.
 *
 * @param {import('./store.js').MemoryStore} store — хранилище.
 * @param {{ dryRun?: boolean, threshold?: number, kind?: string, limit?: number, now?: () => number }} [options] — параметры.
 * @returns {{ groups: Array<{ canonical: number, duplicates: number[] }>, merged: number, dry_run: boolean }} отчёт.
 */
export function dedupeStore(store, { dryRun = false, threshold = DEDUPE_THRESHOLD, kind, limit = 100_000, now = () => Date.now() } = {}) {
  if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new TypeError('dsh-memory: dedupe.threshold должен быть числом 0..1')
  }
  const groups = findDuplicateGroups(store, { threshold, kind, limit })
  const plan = []
  let merged = 0
  for (const group of groups) {
    const canonical = pickCanonical(group, store)
    const duplicates = group.filter((entry) => entry.id !== canonical.id).map((entry) => entry.id)
    plan.push({ canonical: canonical.id, duplicates })
    if (dryRun) continue
    for (const id of duplicates) {
      const duplicate = store.getEntry(id)
      if (duplicate === null) continue
      const sources = store.listEntrySources(id)
      store.addEntrySources(canonical.id, sources)
      if (!canonical.source_path && duplicate.source_path) store.updateEntry(canonical.id, { sourcePath: duplicate.source_path })
      if (!canonical.source_ref && duplicate.source_ref) store.updateEntry(canonical.id, { sourceRef: duplicate.source_ref })
      if (store.archiveEntry(id, { reason: 'near-duplicate', mergedInto: canonical.id, now: now() })) merged += 1
    }
  }
  if (!dryRun && merged > 0) {
    try { store.recordMetric('archive', { reason: 'near-duplicate', count: merged }) } catch { /* метрика не ломает */ }
  }
  return { groups: plan, merged, dry_run: dryRun }
}
