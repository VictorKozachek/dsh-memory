# Авто-консолидация памяти: source-backed / low-risk без ручного verify (089)

Ответ на вопрос владельца «зачем я должен подтверждать, разве память не должна
запоминать сама?». Разделяем «запомнить» и «доверять»: write-back L2/L3
по-прежнему пишет `draft` (L1 его не видит), но консолидация теперь
автоматически повышает `draft` → `verified` там, где это доказуемо и
аудируется. Дефолт «verified только доверенное» сохранён: без правила запись
остаётся `draft`.

## Правила (порядок применения)

1. **Явное «запомни/подтверждаю»** пользователя в ходе (`Запомни: …`,
   «подтверждаю», «сохрани в память», `remember this`) →
   `verified_by: human` (можно без источника — human-исключение verify).
   Работает и для high-risk: человек подтвердил.
2. **source-backed**: у draft есть trusted-источник — `entry:<id>` на
   verified-запись вики, либо `source_path`/`source_ref`, совпадающий с
   verified-записью (документ из verified-wiki). Синтетические
   `cascade:L2`/`cascade:L3` trusted **не** считаются. Работает и для
   high-risk. `verified_by: verifier:consolidation:source-backed`.
3. **Консенсус**: тот же текст ответа независимо записан другим слоем каскада
   (`cascade:L2` ↔ `cascade:L3`, не тот же L2) и домен low-risk.
   `verified_by: verifier:consolidation:consensus`.
4. Иначе — `draft`; причина в аудите: `no-trusted-source`,
   `high-risk-unsourced` (медицина/право/финансы/безопасность/персональные
   данные), `rule-disabled`, `consolidation-disabled`.
5. **Конфликт** с существующим verified-ответом (тот же вопрос: тот же
   заголовок или те же числа+оператор по 088, но другой текст ответа) —
   всегда `rejected`, даже с trusted-источником/явным «запомни». Тот же ответ
   (тот же текст) конфликтом не считается.

Проверка конфликта идёт до правил; если правила выключены конфигом —
`draft`. `verified` ставится только через существующий `verifyMemory` (тот же
путь и политика), консолидация лишь решает, когда его вызвать.

## Что изменено

- `lib/consolidation.js` (новый): `classifyRisk` (high-risk домены),
  `explicitRememberRequest`, `trustedSources`, `findConflict`,
  `provenanceFromInjection`, `consolidateMemory`, `demoteMemory`.
- `lib/hook.js`: после write-back L2/L3 (каскад и host L3) вызывается
  консолидация с `layer`, `explicitRemember` и провенансом из L1-инъекции;
  host-L3 write-back теперь прикладывает `entry:<id>` verified-записей,
  попавших в контекст (source-backed), вместо только `cascade:L3`.
- `lib/config.js`: секция `consolidation: { enabled: true, explicit_remember:
  true, source_backed: true, consensus: true }` (можно выключить целиком или
  по правилу). Дефолт `verify.require_source_for_verified: true` не менялся.
- `lib/store.js`: `listVerifiedKnowledge()` — verified-знания без чанков
  индексатора (trusted-источники/конфликты).
- `lib/metrics.js`: `consolidationSummary()` и поле `consolidation` в
  `memoryStats` (`auto_verified`, `draft`, `rejected`, `demoted`, `by_rule`).
- `lib/tools.js`: инструмент **`memory_demote`** (откат verified → draft,
  аудит; `memory_invalidate` по источнику не менялся), `memory_stats`
  показывает счётчики консолидации.
- `scripts/consolidation-live.mjs` — живая проба на снимке живой БД.
- Аудит: событие `metrics` `consolidation` на каждое решение — `id`, `decision`,
  `rule`, `reason`, `verified_by`/`by`, `risk`, `risk_domains`, `author`,
  `layer`, `version`, `ttl_days`, `sources_trusted`, `conflict_id`.

## Тесты

- `test/consolidation.test.mjs` (8): risk-домены, явное «запомни» и отрицание,
  trusted-источники (`entry:<id>`, path, ref; draft/cascade — нет),
  provenance из инъекции, все правила и приоритеты, конфликты (включая
  парафраз по 088 и «тот же ответ — не конфликт»), конфиг-выключение,
  `demoteMemory`, сводка `memoryStats.consolidation`.
- `test/hook.test.mjs` (+6): source-backed L3 → verified → L1; unsourced L2 →
  draft и повторный L2; high-risk без источника → draft, явное «запомни» →
  human-verified → L1; консенсус L2↔L3 low-risk → verified; конфликтующий
  ответ → rejected, не L1; demote → draft → L1 перестаёт отвечать.
- `test/tools.test.mjs` (memory_demote: verified → draft, аудит, ошибка),
  `test/metrics.test.mjs` (поле consolidation), `test/config.test.mjs`
  (дефолт/кастом/невалидные поля).
- `npm test`: **603/603** на Node 25.1.0 и 603/603 на 24.21.0 (база 588,
  +15; порог карточки 588+).

## Живой прогон

`DSH_HOME=~/.dsh node scripts/consolidation-live.mjs` — **PASS** (read-only
снимок живой БД, сервер не трогали):

- A: в снимке **173 draft**, прогон `consolidateMemory` по всем — **0** стали
  verified (`draft: 173`), в т.ч. 2056/2058/2059 («гастрит кошки») остались
  draft; аудит `auto_verified=0, draft=173`.
- B (хук на снимке, L2 — шпион, L3 — кадры assistant-stream):
  - source-backed: verified-ответ 1624 (47×19→893) в инъекции → L3 «893» →
    **verified**, провенанс `entry:1624`, аудит `source-backed`; повторный
    вопрос → **L1 893** (L2=0);
  - high-risk без источника («Какая дозировка лекарства от давления?») →
    **draft**, `high-risk-unsourced`, risk=high, domains=`["medicine"]`;
    повтор → снова L2;
  - явное «Запомни: …» (тот же medical ответ) → **verified (human)**,
    `explicit-remember`; (identity-дедуп подтвердил существующий draft);
  - ложный ответ «7006652» на «умножить 47 на 19» при verified 1624=893 →
    **rejected (conflict)**, `conflict_id=2069`, остался draft;
  - `memory_demote` → draft; тот же вопрос → снова L2 (L1 не отдаёт).
- Итог снимка: `auto_verified=2, draft=175, rejected=2, demoted=1`
  (`source-backed:1, explicit-remember:1, conflict:2, demote:1, none:175`).

## Политика и ограничения

- **AGENTS.md/README не менялись** (общие файлы/корпус): там всё ещё
  написано «verified ставится только memory_verify … reviewer/verifier/
  tester/human». Авто-консолидация использует те же допустимые метки
  (`human`, `verifier:consolidation:*`) и тот же `verifyMemory`; оркестратору
  стоит дописать в политику строку про авто-консолидацию 089. `draft` в L1
  никогда не попадает — это неизменно.
- High-risk — эвристика по ключевым словам (русские термины): консервативна
  (ложные срабатывания вроде «бюджет/токен» только оставляют draft), но не
  заменяет эксперта. Домены: medicine, law, finance, security, personal.
- Trusted-источник — только verified-вики (entry:<id>, source_path/source_ref
  verified-записи). Внешние URL/коммиты без verified-записи trusted не
  считаются; «независимый retrieval/guard» как источник пока не подключён
  (консенсус L2↔L3 — отдельное правило). Провенанс из инъекции сверяет
  source_path/source_ref/kind и `scope`: shared-строки (entry_id может совпасть
  с локальным) не выдаются за локальный trusted-источник — в `result.sources`
  добавлен `scope`.
- Консенсус требует тот же текст ответа и другой слой каскада; host-L3 и L2
  пишут `title` по-разному для длинных/многострочных запросов (L2 —
  усечённый заголовок, L3 — весь запрос), поэтому дедуп/консенсус для них
  может не сработать — как и раньше.
- `writeMemory` при дедупе по identity сохраняет старый заголовок: «Запомни:
  …» с тем же текстом ответа подтверждает существующий draft (title исходного
  вопроса) — это осознанно (тот же ответ), видно в live-пробе.
- Shared-память авто-консолидацией не покрыта (shared promote идёт при
  ручном verify, как в 006); demote для shared доступен инструментом.
- Схемы/миграции не менялись (аудит — в `metrics`, TTL записи — по
  существующим правилам 080, `ttl_days` в аудите). Прод-дефолты 077/080/081/
  082/086/088 не менялись.
- `consolidation.enabled` по умолчанию `true` — это и есть запрошенная
  авто-консолидация доверенных случаев; недоверенные/high-risk остаются
  draft. Владелец может выключить секцию целиком или по правилам.

## Воспроизведение

```bash
npm test
DSH_HOME=~/.dsh node scripts/consolidation-live.mjs
```
