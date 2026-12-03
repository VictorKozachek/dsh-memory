# Changelog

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
