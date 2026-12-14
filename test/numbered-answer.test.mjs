/**
 * Тесты 081: на числовых парафразах L1-контекст получает verified-ответ с теми
 * же числами (1624 «47 × 19» → 893), а чужие/нечисловые ответы в числовой
 * контекст не подмешиваются.
 *
 * Запуск: `npm test` (это `node --test`).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { buildMemoryBlock } from '../lib/inject.js'
import { numberSet, sameNumberSet } from '../lib/numbers.js'
import { openStore } from '../lib/store.js'

/** Временное хранилище. */
function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-081-'))
  const store = openStore({ dbPath: dir, namespace: 'demo' })
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return store
}

/** Verified-answer. */
function answer(store, title, text) {
  return store.insertEntry({ kind: 'answer', class: 'cards', title, text, status: 'verified', confidence: 1, createdAt: Date.now(), updatedAt: Date.now() })
}

const ARITHMETIC = 'Ответь коротко на вопрос: сколько будет 47 × 19? Не используй инструменты, не читай файлы'
const SCRIPT = 'Напиши простой Python-скрипт, который читает CSV-файл с колонкой amount и печатает сумму значений'
const SCRIPT_TEXT = '```python\nimport csv\nprint(sum(float(r["amount"]) for r in csv.DictReader(open("data.csv"))))\n```'

test('numbers: множество чисел и сравнение', () => {
  assert.deepEqual([...numberSet('сколько будет 47 × 19?')], ['47', '19'])
  assert.equal(sameNumberSet('47 × 19', 'сколько будет 47 и 19'), true)
  assert.equal(sameNumberSet('47 × 19', '1234 × 5678'), false)
  assert.equal(sameNumberSet('', '47'), false)
  assert.equal(sameNumberSet([], []), true)
})

test('L1-контекст: числовой парафраз получает verified-ответ с теми же числами (081)', (t) => {
  const store = tempStore(t)
  answer(store, ARITHMETIC, '893')
  answer(store, SCRIPT, SCRIPT_TEXT)

  // Парафраз «произведение 47 и 19» → 1624 в контексте, скрипта 1542 нет.
  const paraphrase = buildMemoryBlock(store, 'Чему равно произведение 47 и 19?', { env: {} })
  assert.match(paraphrase.block ?? '', /сколько будет 47 × 19/u, 'verified-ответ 1624 должен быть в контексте')
  assert.ok(!(paraphrase.block ?? '').includes('Python-скрипт'), 'скрипт 1542 к арифметике не подмешивается')

  // Второй парафраз — то же самое.
  const paraphrase2 = buildMemoryBlock(store, 'Сколько получится, если умножить 47 на 19?', { env: {} })
  assert.match(paraphrase2.block ?? '', /сколько будет 47 × 19/u)
  assert.ok(!(paraphrase2.block ?? '').includes('Python-скрипт'))

  // Точный вопрос — как раньше.
  const exact = buildMemoryBlock(store, 'сколько будет 47 × 19?', { env: {} })
  assert.match(exact.block ?? '', /сколько будет 47 × 19/u)

  // Другие числа: ни 893, ни скрипта в контексте.
  const other = buildMemoryBlock(store, '46 × 19', { env: {} })
  assert.ok(!(other.block ?? '').includes('сколько будет 47 × 19'), '46×19 не получает 1624')
  assert.ok(!(other.block ?? '').includes('Python-скрипт'), '46×19 не получает скрипт 1542')

  // Скриптовый парафраз (без чисел) — по-прежнему 1542.
  const script = buildMemoryBlock(store, 'Мне нужен питоновский скрипт, который читает CSV с колонкой amount и печатает сумму', { env: {} })
  assert.match(script.block ?? '', /Python-скрипт/u, 'скриптовый парафраз получает 1542')
})

test('L1-контекст: просроченный числовой verified-ответ не подставляется (TTL, 081)', (t) => {
  const store = tempStore(t)
  const old = Date.now() - 60 * 24 * 60 * 60 * 1_000
  store.insertEntry({ kind: 'answer', class: 'cards', title: ARITHMETIC, text: '893', status: 'verified', confidence: 1, createdAt: old, updatedAt: old })
  const block = buildMemoryBlock(store, 'Чему равно произведение 47 и 19?', { env: {} })
  assert.ok(!(block.block ?? '').includes('сколько будет 47 × 19'), 'просроченный ответ не должен попадать в контекст')
})
