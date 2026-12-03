# Квота memory_write: 200 новых записей / 24ч (ТЗ §5.1)

- Считаются только **новые** записи `memory_write` (draft/verified, ручные и
  автозаписи).
- `memory_verify`, update/merge/dedup существующей записи, search/injection не
  расходуют квоту; mirror local→shared при verify использует `skipQuota` и
  идемпотентен.
- Окно — скользящие 24 часа; счётчик хранится в `write_quota` (схема v10) и
  переживает restart.
- Лимит — `policy.quota.writes_per_day` (default 200).
- Проверка и вставка записи идут в одной SQLite-транзакции, поэтому две
  сессии с общей БД не теряют счёт.
- Превышение: `MemoryQuotaError` с `code: memory/quota-exceeded`, `limit`,
  `remaining=0`, `resetAt`; запись не создаётся, метрика
  `write_quota_exceeded`.
- `memory_stats` отдаёт `writes_24h`, `quota_limit`, `quota_remaining`,
  `quota_reset_at` (ms) для того же `quotaKey`.
- При записи старые строки окна opportunistically удаляются, поэтому таблица
  `write_quota` не растёт вечно; метрика `write_quota_exceeded` содержит
  `remaining`/`reset_at`.
