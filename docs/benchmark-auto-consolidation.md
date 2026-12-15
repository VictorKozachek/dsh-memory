# Авто-консолидация памяти: trust-режим L3 + safe default (089)

Ответ на вопрос владельца «зачем я должен подтверждать, разве память не должна
запоминать сама?». Разделяем «запомнить» и «доверять»: write-back L2/L3
по-прежнему пишет `draft` (L1 его не видит), но консолидация повышает `draft`
→ `verified` по доказуемым правилам (safe default) **или** по явному
trust-режиму владельца (`consolidation.trust_l3` / `trust_l2`): тогда ответы
L3/L2 сохраняются автоматически, без кнопок, включая медицину/право/финансы/
безопасность. Trust-флаги по умолчанию **false** — safe default сохранён: без
правила/trust запись остаётся `draft`.

## Trust-режим (требование владельца 2026-12-15)

- `consolidation.trust_l3: true` (профиль владельца; по умолчанию **false**):
  ответ L3 (host big model) → `verified` с `verified_by: model:l3`, источник
  `cascade:L3`, timestamp; включая high-risk; L1 использует запись на
  следующих формулировках. `rule: trust-l3` в аудите.
- `consolidation.trust_l2` — отдельный флаг (по умолчанию **false**):
  `true` → L2-ответы (`deepseek-flash`) auto-verified `verified_by: model:l2`
  (`rule: trust-l2`, включая high-risk — владелец просил включить оба);
  `false` → L2-ответ остаётся draft, даже в trust_l3-режиме.
- Конфликт с существующим verified-ответом на тот же вопрос **важнее trust**:
  не перетирается молча, новый ответ остаётся `draft` (`rejected/conflict`);
  отдельное решение владельца — через `memory_invalidate`/`memory_demote`.
- Trust не ретроактивен: старые draft (2056/2058/2059 и т.п.) не
  верифицируются; только новые write-back после включения (и рестарта).
- `verified_by: model:l3|model:l2` принимает только `verifyMemory(...,
  { allowModelTrust: true })` из консолидации trust-правил; `memory_verify`/
  API такие метки по-прежнему отвергают.
- Аудит: `rule: trust-l3|trust-l2`, `verified_by: model:l3|model:l2`, `layer`,
  `author`, `risk`/`risk_domains`, `version`, `ttl_days`, `ts` метрики;
  откат — `memory_demote` (`verified → draft`) или `memory_invalidate`
  (stale по источнику); метрики `auto_verified`/`trusted`/`rejected` в
  `memory_stats.consolidation`.
- Для владельца после merge: `consolidation.trust_l3: true` (и при желании
  `trust_l2: true`) в профиле + рестарт DSH — за оркестратором/владельцем;
  в этой задаче профиль и сервер не трогались.

## Правила (порядок применения)

0. **Конфликт** с существующим verified-ответом (тот же вопрос: тот же
   заголовок или те же числа+оператор по 088, но другой текст ответа) —
   всегда `rejected`, даже с trusted-источником/явным «запомни»/trust. Тот же
   ответ (тот же текст) конфликтом не считается.
1. **Явное «запомни/подтверждаю»** пользователя в ходе (`Запомни: …`,
   «подтверждаю», «сохрани в память», `remember this`) →
   `verified_by: human` (можно без источника — human-исключение verify).
   Работает и для high-risk: человек подтвердил.
2. **Trust-режим** (safe default: `trust_l3/trust_l2` = false): при
   `trust_l3: true` ответ L3 → `verified_by: model:l3`; при `trust_l2: true`
   ответ L2 → `verified_by: model:l2`. Включая high-risk; конфликт уже отсеян
   шагом 0.
3. **source-backed**: у draft есть trusted-источник — `entry:<id>` на
   verified-запись вики, либо `source_path`/`source_ref`, совпадающий с
   verified-записью (документ из verified-wiki). Синтетические
   `cascade:L2`/`cascade:L3` trusted **не** считаются. Работает и для
   high-risk. `verified_by: verifier:consolidation:source-backed`.
4. **Консенсус**: тот же текст ответа независимо записан другим слоем каскада
   (`cascade:L2` ↔ `cascade:L3`, не тот же L2) и домен low-risk.
   `verified_by: verifier:consolidation:consensus`.
5. Иначе — `draft`; причина в аудите: `no-trusted-source`,
   `high-risk-unsourced` (медицина/право/финансы/безопасность/персональные
   данные), `rule-disabled`, `consolidation-disabled`.

Проверка конфликта идёт до всех правил; если правила/trust выключены
конфигом — `draft`. `verified` ставится через существующий `verifyMemory`
(консолидация лишь решает, когда его вызвать; для trust — с
`allowModelTrust: true`).

## Что изменено

- `lib/consolidation.js` (новый): `classifyRisk` (high-risk домены),
  `explicitRememberRequest`, `trustedSources`, `findConflict`,
  `provenanceFromInjection`, `consolidateMemory` (правила safe default +
  trust_l3/trust_l2 → `model:l3`/`model:l2`), `demoteMemory`.
- `lib/verify.js`: `verifyMemory(..., { allowModelTrust: true })` разрешает
  `verified_by: model:l3|model:l2` только trust-правилам консолидации;
  `memory_verify`/API эти метки по-прежнему отвергают
  (`CONFIRMER = human|reviewer:…|verifier:…|tester:…`).
- `lib/hook.js`: после write-back L2/L3 (каскад и host L3) вызывается
  консолидация с `layer`, `explicitRemember` и провенансом из L1-инъекции;
  host-L3 write-back теперь прикладывает `entry:<id>` verified-записей,
  попавших в контекст (source-backed), вместо только `cascade:L3`.
- `lib/config.js`: секция `consolidation: { enabled: true, explicit_remember:
  true, source_backed: true, consensus: true, trust_l3: false, trust_l2:
  false }` (можно выключить целиком/по правилу; trust — отдельные флаги
  владельца). Дефолт `verify.require_source_for_verified: true` не менялся.
- `lib/store.js`: `listVerifiedKnowledge()` — verified-знания без чанков
  индексатора (trusted-источники/конфликты).
- `lib/metrics.js`: `consolidationSummary()` и поле `consolidation` в
  `memoryStats` (`auto_verified`, `trusted`, `draft`, `rejected`, `demoted`,
  `by_rule`); `trusted` — verified по `trust-l3`/`trust-l2`.
- `lib/tools.js`: инструмент **`memory_demote`** (откат verified → draft,
  аудит; `memory_invalidate` по источнику не менялся), `memory_stats`
  показывает счётчики консолидации.
- `scripts/consolidation-live.mjs` — живая проба на снимке живой БД.
- Аудит: событие `metrics` `consolidation` на каждое решение — `id`, `decision`,
  `rule`, `reason`, `verified_by`/`by`, `risk`, `risk_domains`, `author`,
  `layer`, `version`, `ttl_days`, `sources_trusted`, `conflict_id`.

## Тесты

- `test/consolidation.test.mjs` (9): risk-домены, явное «запомни» и отрицание,
  trusted-источники (`entry:<id>`, path, ref; draft/cascade — нет),
  provenance из инъекции, все правила и приоритеты, конфликты (включая
  парафраз по 088 и «тот же ответ — не конфликт»), конфиг-выключение,
  `demoteMemory`, сводка, trust-режим (trust_l3/trust_l2, включая high-risk;
  конфликт важнее trust; `model:l3` нельзя протащить через `verifyMemory` без
  `allowModelTrust`).
- `test/hook.test.mjs` (+9): source-backed L3 → verified → L1; unsourced L2 →
  draft и повторный L2; high-risk без источника → draft, явное «запомни» →
  human-verified → L1; консенсус L2↔L3 low-risk → verified; конфликтующий
  ответ → rejected, не L1; demote → draft → L1 перестаёт отвечать;
  trust_l3:true → L3-ответ verified `model:l3` (high-risk) → L1 без кнопок,
  demote возвращает draft; trust_l2 — отдельный флаг (по умолчанию draft,
  при true → `model:l2` → L1); trust не перетирает verified (конфликт →
  rejected, L1 остаётся 893).
- `test/tools.test.mjs` (memory_demote: verified → draft, аудит, ошибка;
  схема consolidation.trusted), `test/metrics.test.mjs` (поле consolidation),
  `test/config.test.mjs` (дефолт/кастом/невалидные поля, trust-флаги).
- `npm test`: **607/607** на Node 25.1.0 и 607/607 на 24.21.0 (база 588,
  +19; порог карточки 588+).

## Живой прогон

`DSH_HOME=~/.dsh node scripts/consolidation-live.mjs` — **PASS** (read-only
снимок живой БД, сервер не трогали):

- A (safe default): в снимке **178 draft**, прогон `consolidateMemory` по всем
  — **0** стали verified (`draft: 178, trusted: 0`), в т.ч. 2056/2058/2059
  («гастрит кошки») остались draft; аудит `auto_verified=0, draft=178`.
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
- Итог снимка (safe default): `auto_verified=2, trusted=0, draft=180,
  rejected=2, demoted=1` (`source-backed:1, explicit-remember:1, conflict:2,
  demote:1, none:180`).
- C (trust-режим владельца: `trust_l3: true, trust_l2: true`, отдельная копия
  снимка):
  - C0: старые draft (2056/2058/2059) trust задним числом не верифицирует —
    остались draft;
  - C1: L3-ответ на «Чем лечить гастрит у кошки?» → **verified `model:l3`**
    (`rule: trust-l3`, risk=high, medicine); следующий тот же вопрос →
    **L1** без кнопок и без L2;
  - C2: L2-ответ на «Какая столица Австралии?» → **verified `model:l2`**
    (`rule: trust-l2`), сразу L1; повторный вопрос → L1 (L2=0);
  - C3: ложный L3-ответ «7006652» на «умножить 47 на 19» → **rejected
    (conflict)**, остался draft; verified 1624=893 не перетёрт, L1 отдаёт 893.
  - Итог: `auto_verified=2, trusted=2, draft=178, rejected=1`
    (`trust-l3:1, trust-l2:1, conflict:1, none:178`).

## Политика и ограничения

- **AGENTS.md/README не менялись** (общие файлы/корпус): там всё ещё
  написано «verified ставится только memory_verify … reviewer/verifier/
  tester/human». Авто-консолидация использует те же допустимые метки
  (`human`, `verifier:consolidation:*`) и тот же `verifyMemory`; trust-режим
  добавляет `verified_by: model:l3|model:l2` (только через
  `allowModelTrust: true` из trust-правил; `memory_verify` их отвергает).
  Оркестратору стоит дописать в политику строку про 089 и trust-режим
  владельца. `draft` в L1 никогда не попадает — это неизменно.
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
- `consolidation.enabled` по умолчанию `true`, но `trust_l3`/`trust_l2` —
  **false** (safe default): доверенные случаи (явное «запомни», source-backed,
  консенсус low-risk) промоутятся, недоверенные/high-risk остаются draft;
  trust-режим включается только явно в профиле владельца
  (`consolidation.trust_l3: true`, при желании `trust_l2: true`) + рестарт DSH.
  Профиль/сервер в этой задаче не трогались — за оркестратором/владельцем.

## Воспроизведение

```bash
npm test
DSH_HOME=~/.dsh node scripts/consolidation-live.mjs
```
