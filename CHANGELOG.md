# Changelog

## 0.1.3

- **089, доверие к памяти**: авто-консолидация draft→verified по
  source-backed/«запомни»/консенсусу; trust-режим `trust_l2`/`trust_l3`
  (owner opt-in) — автоматическое verified ответов L2/L3 без кнопок, включая
  high-risk; аудит, конфликты, `memory_demote`; safe default trust выключен.
- **090, answer-compat**: проверка типа вопроса, ключевых сущностей, чисел и
  операторов; список симптомов больше не отвечает на диагностический вопрос,
  «Звёздная ночь» не получает «Леонардо»; длинные цитаты вопроса не
  перебивают короткий ответ.
- **091, визуальная память (R&D)**: SigLIP + cosine/Hopfield/EBM/autoencoder +
  VLM fallback; cosine — лучший, 0 false-recognition на синтетике; R&D, не
  production.
- **092, стабильность ONNX**: `ELECTRON_RUN_AS_NODE=1` для дочерних
  ONNX-worker/download (не запускать второй Electron/DSH), batch_size 8 против
  пика памяти; fallback FTS5; headless-проверка; исправлены падения
  `onnxruntime`/`sharp` при включённых embeddings.
- **Документация**: `docs/CONCEPT.md` — концепт проекта, слои, поток запроса,
  доверие, экономика, границы; ссылка из README.
- Тесты: `npm test` — 632/632 (Node 24/25).

## 0.1.2

Релиз 0.1.2 (0.1.0 → 0.1.2); коммит `6d46aeb` не переписывался.

- **Источники и свежесть**: `sources` с `sha256`/`mtime`, инкрементальная
  переиндексация, mtime-проба в over-cap, negative cache, stale источников
  (`source_changed`/`source_gone`), TTL свежести.
- **Статистика**: стабильный контракт `memory_stats` — `by_status`,
  `injected_tokens`, `by_source` (счётчик записей), `by_namespace`,
  `by_source_tokens` (токены инъекции по источникам, сумма ≤ injected).
- **Дедуп/merge**: identity `sha256(normalize text + source.path + ref + class)`,
  повторная запись → `version+1`/`updated_at`, union источников; near-dup 053.
- **Policy**: `.memory-policy.json` v1 из workspace и `<DSH_HOME>`,
  canonical/exclude/stale_after_days/quota/dedup, `source_not_canonical`.
- **Квота**: 200 новых записей/24ч (`policy.quota.writes_per_day`),
  `memory/quota-exceeded`, persistence/конкурентные сессии, счётчик в stats.
- **Shared**: только facts/decisions, отдельный shared namespace, promote prior
  без расхода локальной квоты.
- **Надёжность**: readonly/права на файл БД, миграции, secret-фильтр
  (`MemorySecretError`), блокировка source/debug путей.
- **Инъекция**: source-идентификаторы (entry id/hash/path/ref/kind) в payload,
  без текстов/секретов; `by_source_tokens` в metrics CLI/JSON.

Тесты: `npm test` на Node 24/25.
