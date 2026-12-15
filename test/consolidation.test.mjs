/**
 * Тесты 089: авто-консолидация памяти — risk-классификация, явное «запомни»,
 * trusted-источники, правила промоушена (human/source-backed/consensus),
 * конфликты, аудит, откат и сводка метрик.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  classifyRisk,
  consolidateMemory,
  demoteMemory,
  explicitRememberRequest,
  findConflict,
  provenanceFromInjection,
  trustedSources,
} from '../lib/consolidation.js'
import { memoryStats } from '../lib/metrics.js'
import { openStore } from '../lib/store.js'
import { verifyMemory } from '../lib/verify.js'
import { writeMemory } from '../lib/write.js'

const NOW = 1_700_000_000_000

function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-089-'))
  const store = openStore({ dbPath: dir, namespace: 'demo', now: () => NOW })
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return store
}

/** Draft-ответ (как после write-back L2/L3). */
function draft(store, { title = 'Вопрос', text = 'Ответ', author = 'cascade:L2', sources = [{ ref: 'cascade:L2' }] } = {}) {
  return writeMemory(store, { kind: 'answer', title, text, sources, confidence: 0.5, author }, { now: () => NOW }).id
}

/** Verified-знание для trusted-источников/конфликтов. */
function verified(store, fields) {
  return store.insertEntry({
    kind: 'fact',
    title: 'Источник',
    text: 'проверенное знание',
    status: 'verified',
    confidence: 1,
    sourcePath: 'docs/faq.md',
    createdAt: NOW,
    updatedAt: NOW,
    ...fields,
  }).id
}

test('089: classifyRisk — медицина/право/финансы/безопасность/персональные данные', () => {
  assert.deepEqual(classifyRisk('Какие симптомы гастрита у кошки?').domains, ['medicine'])
  assert.equal(classifyRisk('Какие симптомы гастрита у кошки?').level, 'high')
  assert.equal(classifyRisk('статья 105 УК РФ (убийство)').level, 'high')
  assert.ok(classifyRisk('статья 105 УК РФ (убийство)').domains.includes('law'))
  assert.equal(classifyRisk('кредит на ипотеку под залог').level, 'high')
  assert.equal(classifyRisk('пароль от ssh и api_key в логах').level, 'high')
  assert.equal(classifyRisk('номер телефона и email в заявке').level, 'high')
  assert.equal(classifyRisk('столица Австралии — Канберра').level, 'low')
  assert.deepEqual(classifyRisk('как устроена память проекта').domains, [])
  assert.equal(classifyRisk('объясни, как устроен кэш в приложении').level, 'low')
})

test('089: explicitRememberRequest — «запомни/подтверждаю» и отрицание', () => {
  assert.equal(explicitRememberRequest('Запомни: при гастрите у кошки помогает диета'), true)
  assert.equal(explicitRememberRequest('запомните это, пожалуйста'), true)
  assert.equal(explicitRememberRequest('Подтверждаю: 47 × 19 = 893'), true)
  assert.equal(explicitRememberRequest('Сохрани в память: деплой по пятницам запрещён'), true)
  assert.equal(explicitRememberRequest('Remember this: deploy on Fridays is forbidden'), true)
  assert.equal(explicitRememberRequest('Не запомни это случайно'), false)
  assert.equal(explicitRememberRequest('Какая погода в Москве?'), false)
  assert.equal(explicitRememberRequest(''), false)
})

test('089: trustedSources — entry:<id> и путь/ref verified-вики; cascade:L* не trusted', (t) => {
  const store = tempStore(t)
  const verifiedId = verified(store, { title: 'Правила', text: 'правила проекта', sourcePath: 'docs/faq.md', sourceRef: 'faq-v1' })
  const draftId = draft(store)
  assert.deepEqual(trustedSources(store, store.getEntry(draftId)), [], 'cascade:L2 — синтетика, не trusted')

  const byEntry = writeMemory(store, { kind: 'answer', title: 'В1', text: 'О1', sources: [{ ref: `entry:${verifiedId}` }, { ref: 'cascade:L3' }], author: 'cascade:L3' }, { now: () => NOW })
  assert.deepEqual(trustedSources(store, store.getEntry(byEntry.id)), [{ ref: `entry:${verifiedId}` }])

  const byPath = writeMemory(store, { kind: 'answer', title: 'В2', text: 'О2', sources: [{ path: 'docs/faq.md' }], author: 'cascade:L3' }, { now: () => NOW })
  assert.deepEqual(trustedSources(store, store.getEntry(byPath.id)), [{ path: 'docs/faq.md' }])

  const byRef = writeMemory(store, { kind: 'answer', title: 'В3', text: 'О3', sources: [{ ref: 'faq-v1' }], author: 'cascade:L3' }, { now: () => NOW })
  assert.deepEqual(trustedSources(store, store.getEntry(byRef.id)), [{ ref: 'faq-v1' }])

  const byDraftEntry = writeMemory(store, { kind: 'answer', title: 'В4', text: 'О4', sources: [{ ref: `entry:${draftId}` }], author: 'cascade:L3' }, { now: () => NOW })
  assert.deepEqual(trustedSources(store, store.getEntry(byDraftEntry.id)), [], 'entry:<draft> — не trusted')
})

test('089: provenanceFromInjection — только verified-записи локального store', (t) => {
  const store = tempStore(t)
  const verifiedId = verified(store, {})
  const draftId = draft(store)
  const provenance = provenanceFromInjection(store, [
    { entry_id: verifiedId, source_path: 'docs/faq.md', source_ref: null, kind: 'fact' },
    { entry_id: verifiedId, scope: 'shared', source_path: 'docs/faq.md' },
    { entry_id: draftId },
    { entry_id: 999999 },
    {},
  ])
  assert.deepEqual(provenance, [{ ref: `entry:${verifiedId}` }])
  // Тот же id, но другой источник/kind (или shared) — не наш провенанс.
  assert.deepEqual(provenanceFromInjection(store, [{ entry_id: verifiedId, source_path: 'docs/other.md', kind: 'fact' }]), [])
  assert.deepEqual(provenanceFromInjection(store, [{ entry_id: verifiedId, source_path: 'docs/faq.md', kind: 'doc' }]), [])
})

test('089: source-backed → verified (в т.ч. high-risk); unsourced/high-risk → draft; явное «запомни» → human', (t) => {
  const store = tempStore(t)
  const verifiedId = verified(store, {})
  // source-backed low-risk
  const sourceId = writeMemory(store, { kind: 'answer', title: 'Как устроен кэш?', text: 'Кэш хранит частое ближе к потребителю.', sources: [{ ref: `entry:${verifiedId}` }, { ref: 'cascade:L3' }], author: 'cascade:L3' }, { now: () => NOW }).id
  const sourceResult = consolidateMemory(store, { entryId: sourceId, layer: 'L3', now: () => NOW })
  assert.equal(sourceResult.decision, 'verified')
  assert.equal(sourceResult.rule, 'source-backed')
  assert.equal(store.getEntry(sourceId).status, 'verified')
  const sourceAudit = store.listMetrics({ event: 'consolidation' }).at(-1).payload
  assert.equal(sourceAudit.decision, 'verified')
  assert.equal(sourceAudit.rule, 'source-backed')
  assert.equal(sourceAudit.verified_by, 'verifier:consolidation:source-backed')
  assert.equal(sourceAudit.sources_trusted, 1)
  assert.equal(typeof sourceAudit.version, 'number')
  assert.equal(sourceAudit.ttl_days, 21, 'answer class cards → TTL 21 д')
  assert.ok(sourceAudit.risk === 'low' || sourceAudit.risk === 'high')

  // unsourced low-risk L2 → draft
  const lowId = draft(store, { title: 'Какая столица Австралии?', text: 'Канберра', author: 'cascade:L2' })
  const lowResult = consolidateMemory(store, { entryId: lowId, layer: 'L2', now: () => NOW })
  assert.equal(lowResult.decision, 'draft')
  assert.equal(lowResult.reason, 'no-trusted-source')
  assert.equal(store.getEntry(lowId).status, 'draft')

  // high-risk без источника → draft (медицина/право)
  const medId = draft(store, { title: 'Чем лечить гастрит у кошки?', text: 'Диета и наблюдение у ветеринара.', author: 'cascade:L3', sources: [{ ref: 'cascade:L3' }] })
  const medResult = consolidateMemory(store, { entryId: medId, layer: 'L3', now: () => NOW })
  assert.equal(medResult.decision, 'draft')
  assert.equal(medResult.reason, 'high-risk-unsourced')
  assert.equal(medResult.risk, 'high')
  assert.deepEqual(medResult.risk_domains, ['medicine'])
  assert.equal(store.getEntry(medId).status, 'draft')
  const lawId = draft(store, { title: 'Что грозит за кражу по УК РФ?', text: 'статья 158 УК РФ', author: 'cascade:L3' })
  assert.equal(consolidateMemory(store, { entryId: lawId, layer: 'L3', now: () => NOW }).reason, 'high-risk-unsourced')

  // source-backed high-risk (trusted-источник) → verified
  const medSourceId = writeMemory(store, { kind: 'answer', title: 'Чем лечить гастрит у кошки?', text: 'Диета и наблюдение у ветеринара.', sources: [{ ref: `entry:${verifiedId}` }, { ref: 'cascade:L3' }], author: 'cascade:L3' }, { now: () => NOW }).id
  const medSource = consolidateMemory(store, { entryId: medSourceId, layer: 'L3', now: () => NOW })
  assert.equal(medSource.decision, 'verified')
  assert.equal(medSource.rule, 'source-backed')
  assert.equal(medSource.risk, 'high')

  // явное «запомни» → human, даже без источника и в high-risk
  const humanId = store.insertEntry({ kind: 'answer', title: 'Запомни: при гастрите у кошки помогает диета', text: 'Диета и наблюдение у ветеринара.', status: 'draft', confidence: 0.6, author: 'cascade:L3', createdAt: NOW, updatedAt: NOW }).id
  const humanResult = consolidateMemory(store, { entryId: humanId, layer: 'L3', explicitRemember: true, now: () => NOW })
  assert.equal(humanResult.decision, 'verified')
  assert.equal(humanResult.rule, 'explicit-remember')
  assert.equal(humanResult.verified_by, 'human')
  assert.equal(store.getEntry(humanId).status, 'verified')
})

test('089: consensus — только low-risk и только другой слой каскада (L2↔L3)', (t) => {
  const store = tempStore(t)
  const id = draft(store, { title: 'Какая столица Австралии?', text: 'Канберра', author: 'cascade:L2' })
  // тот же L2 повторно — не консенсус
  assert.equal(consolidateMemory(store, { entryId: id, layer: 'L2', now: () => NOW }).decision, 'draft')
  // другой слой (L3) + low-risk → verified
  const result = consolidateMemory(store, { entryId: id, layer: 'L3', now: () => NOW })
  assert.equal(result.decision, 'verified')
  assert.equal(result.rule, 'consensus')
  assert.equal(store.getEntry(id).status, 'verified')

  // high-risk: даже второй слой не промоутит
  const medId = draft(store, { title: 'Чем лечить гастрит у кошки?', text: 'Диета', author: 'cascade:L2' })
  const med = consolidateMemory(store, { entryId: medId, layer: 'L3', now: () => NOW })
  assert.equal(med.decision, 'draft')
  assert.equal(med.reason, 'high-risk-unsourced')
})

test('089: конфликт с verified (тот же вопрос, другой ответ) не промоутится; тот же ответ — не конфликт', (t) => {
  const store = tempStore(t)
  const verifiedId = verified(store, { kind: 'answer', title: 'Сколько будет 47 × 19?', text: '893', sourcePath: 'docs/math.md' })
  // ложный ответ на тот же вопрос с trusted-источником → конфликт
  const wrong = writeMemory(store, { kind: 'answer', title: 'Сколько будет 47 × 19?', text: '7006652', sources: [{ ref: `entry:${verifiedId}` }, { ref: 'cascade:L3' }], author: 'cascade:L3' }, { now: () => NOW }).id
  assert.ok(findConflict(store, store.getEntry(wrong)) !== null)
  const rejected = consolidateMemory(store, { entryId: wrong, layer: 'L3', now: () => NOW })
  assert.equal(rejected.decision, 'rejected')
  assert.equal(rejected.rule, 'conflict')
  assert.equal(rejected.conflictId, verifiedId)
  assert.equal(store.getEntry(wrong).status, 'draft')
  const audit = store.listMetrics({ event: 'consolidation' }).at(-1).payload
  assert.equal(audit.decision, 'rejected')
  assert.equal(audit.rule, 'conflict')

  // парафраз с теми же числами/оператором (088) и другим ответом → тоже конфликт
  const paraphrase = writeMemory(store, { kind: 'answer', title: 'Чему равно произведение 47 и 19?', text: '7006652', sources: [{ ref: `entry:${verifiedId}` }], author: 'cascade:L3' }, { now: () => NOW }).id
  assert.equal(consolidateMemory(store, { entryId: paraphrase, layer: 'L3', now: () => NOW }).decision, 'rejected')

  // тот же ответ (тот же текст, другой заголовок-парафраз) — не конфликт, source-backed → verified
  const same = writeMemory(store, { kind: 'answer', title: 'Чему равно произведение 47 и 19?', text: '893', sources: [{ ref: `entry:${verifiedId}` }], author: 'cascade:L3' }, { now: () => NOW }).id
  assert.equal(findConflict(store, store.getEntry(same)), null)
  assert.equal(consolidateMemory(store, { entryId: same, layer: 'L3', now: () => NOW }).decision, 'verified')

  // другой оператор — не конфликт
  const plus = writeMemory(store, { kind: 'answer', title: 'Сколько будет 47 + 19?', text: '66', sources: [{ ref: `entry:${verifiedId}` }], author: 'cascade:L3' }, { now: () => NOW }).id
  assert.equal(findConflict(store, store.getEntry(plus)), null)
})

test('089: trust-режим — trust_l3/trust_l2 auto-verified (включая high-risk); по умолчанию выключен; конфликт важнее trust', (t) => {
  const store = tempStore(t)
  // safe default: trust-флагов нет → L3 high-risk остаётся draft
  const medDraft = draft(store, { title: 'Чем лечить гастрит у кошки?', text: 'Диета', author: 'cascade:L3' })
  assert.equal(consolidateMemory(store, { entryId: medDraft, layer: 'L3', now: () => NOW }).decision, 'draft')

  // trust_l3: true → L3 auto-verified model:l3, включая медицину
  const medTrustId = writeMemory(store, { kind: 'answer', title: 'Чем лечить гастрит у кошки?', text: 'Диета и наблюдение у ветеринара.', sources: [{ ref: 'cascade:L3' }], author: 'cascade:L3' }, { now: () => NOW }).id
  const medTrust = consolidateMemory(store, { entryId: medTrustId, layer: 'L3', config: { trust_l3: true }, now: () => NOW })
  assert.equal(medTrust.decision, 'verified')
  assert.equal(medTrust.rule, 'trust-l3')
  assert.equal(medTrust.verified_by, 'model:l3')
  assert.equal(medTrust.risk, 'high')
  assert.equal(store.getEntry(medTrustId).status, 'verified')
  const medAudit = store.listMetrics({ event: 'consolidation' }).at(-1).payload
  assert.equal(medAudit.rule, 'trust-l3')
  assert.equal(medAudit.verified_by, 'model:l3')
  assert.equal(medAudit.layer, 'L3')
  assert.equal(medAudit.author, 'cascade:L3')
  assert.deepEqual(medAudit.risk_domains, ['medicine'])
  assert.equal(typeof medAudit.ttl_days, 'number')

  // trust_l3 не промоутит L2; trust_l2 — отдельный флаг (по умолчанию false → draft)
  const l2Id = writeMemory(store, { kind: 'answer', title: 'Какая столица Австралии?', text: 'Канберра', sources: [{ ref: 'cascade:L2' }], author: 'cascade:L2' }, { now: () => NOW }).id
  assert.equal(consolidateMemory(store, { entryId: l2Id, layer: 'L2', config: { trust_l3: true }, now: () => NOW }).decision, 'draft')
  const l2Trust = consolidateMemory(store, { entryId: l2Id, layer: 'L2', config: { trust_l2: true }, now: () => NOW })
  assert.equal(l2Trust.decision, 'verified')
  assert.equal(l2Trust.rule, 'trust-l2')
  assert.equal(l2Trust.verified_by, 'model:l2')

  // trust_l2=true тоже покрывает high-risk
  const l2MedId = writeMemory(store, { kind: 'answer', title: 'Какая дозировка лекарства от давления?', text: 'Дозировку подбирает врач.', sources: [{ ref: 'cascade:L2' }], author: 'cascade:L2' }, { now: () => NOW }).id
  assert.equal(consolidateMemory(store, { entryId: l2MedId, layer: 'L2', config: { trust_l2: true }, now: () => NOW }).decision, 'verified')

  // Конфликт с verified не перетирается даже при trust
  const verifiedId = verified(store, { kind: 'answer', title: 'Сколько будет 47 × 19?', text: '893', sourcePath: 'docs/math.md' })
  const wrongId = writeMemory(store, { kind: 'answer', title: 'Сколько будет 47 × 19?', text: '7006652', sources: [{ ref: `entry:${verifiedId}` }, { ref: 'cascade:L3' }], author: 'cascade:L3' }, { now: () => NOW }).id
  const conflict = consolidateMemory(store, { entryId: wrongId, layer: 'L3', config: { trust_l3: true }, now: () => NOW })
  assert.equal(conflict.decision, 'rejected')
  assert.equal(conflict.rule, 'conflict')
  assert.equal(store.getEntry(wrongId).status, 'draft')
  assert.equal(store.getEntry(verifiedId).text, '893', 'verified не перетёрт')
  assert.equal(store.getEntry(verifiedId).status, 'verified')

  // Явное «запомни» остаётся human-подтверждением даже при trust
  const humanId = writeMemory(store, { kind: 'answer', title: 'Запомни: факт', text: 'текст', sources: [{ ref: 'cascade:L3' }], author: 'cascade:L3' }, { now: () => NOW }).id
  const human = consolidateMemory(store, { entryId: humanId, layer: 'L3', explicitRemember: true, config: { trust_l3: true }, now: () => NOW })
  assert.equal(human.rule, 'explicit-remember')
  assert.equal(human.verified_by, 'human')

  // model:l3 нельзя протащить через verifyMemory/API без allowModelTrust
  const directId = writeMemory(store, { kind: 'answer', title: 'Прямой', text: 'ответ', sources: [{ ref: 'cascade:L3' }], author: 'cascade:L3' }, { now: () => NOW }).id
  assert.throws(() => verifyMemory(store, { id: directId, verified_by: 'model:l3' }), /verified_by должен/u)
  assert.equal(verifyMemory(store, { id: directId, verified_by: 'model:l3' }, { allowModelTrust: true }).status, 'verified')

  const summary = memoryStats(store, { now: NOW }).consolidation
  assert.ok(summary.trusted >= 3, `trusted=${summary.trusted}`)
  assert.equal(summary.by_rule['trust-l3'], 1)
  assert.equal(summary.by_rule['trust-l2'], 2)
})

test('089: конфиг выключает правила; аудит draft/rejected; demoteMemory и сводка', (t) => {
  const store = tempStore(t)
  const verifiedId = verified(store, {})
  // правило source_backed выключено → draft
  const offId = writeMemory(store, { kind: 'answer', title: 'Кэш?', text: 'Кэш ускоряет чтение.', sources: [{ ref: `entry:${verifiedId}` }, { ref: 'cascade:L3' }], author: 'cascade:L3' }, { now: () => NOW }).id
  const off = consolidateMemory(store, { entryId: offId, layer: 'L3', config: { source_backed: false }, now: () => NOW })
  assert.equal(off.decision, 'draft')
  assert.equal(off.reason, 'rule-disabled')
  // вся консолидация выключена
  const disabledId = draft(store, { title: 'Тема', text: 'Ответ' })
  const disabled = consolidateMemory(store, { entryId: disabledId, layer: 'L2', explicitRemember: true, config: { enabled: false }, now: () => NOW })
  assert.equal(disabled.decision, 'draft')
  assert.equal(disabled.reason, 'consolidation-disabled')

  // demote: verified → draft, аудит; идемпотентно для draft; ошибки
  const humanId = store.insertEntry({ kind: 'answer', title: 'Запомни: факт', text: 'текст', status: 'draft', author: 'cascade:L3', createdAt: NOW, updatedAt: NOW }).id
  consolidateMemory(store, { entryId: humanId, layer: 'L3', explicitRemember: true, now: () => NOW })
  assert.equal(store.getEntry(humanId).status, 'verified')
  assert.deepEqual(demoteMemory(store, { id: humanId, reason: 'ошибка', now: () => NOW }), { id: humanId, status: 'draft' })
  assert.equal(store.getEntry(humanId).status, 'draft')
  assert.deepEqual(demoteMemory(store, { id: humanId, now: () => NOW }), { id: humanId, status: 'draft' }, 'повторный demote идемпотентен')
  assert.throws(() => demoteMemory(store, { id: 999999 }), /не найдена/u)
  assert.throws(() => demoteMemory(store, { id: humanId, by: 'robot' }), /by должен быть/u)
  const demotedAudit = store.listMetrics({ event: 'consolidation' }).filter((row) => row.payload.decision === 'demoted')
  assert.equal(demotedAudit.length, 1)
  assert.equal(demotedAudit[0].payload.reason, 'ошибка')
  assert.equal(demotedAudit[0].payload.by, 'human')

  const stats = memoryStats(store, { now: NOW })
  assert.deepEqual(stats.consolidation, {
    auto_verified: 1,
    trusted: 0,
    draft: 2,
    rejected: 0,
    demoted: 1,
    by_rule: { none: 1, disabled: 1, 'explicit-remember': 1, demote: 1 },
  })
})
