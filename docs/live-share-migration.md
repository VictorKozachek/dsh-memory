# Миграция verified facts/decisions в shared (2026-12-02)

Копия `~/.dsh/memory/dsh-memory.db` (namespace `dsh-memory`, 936 entries),
оригинал не трогался.

## Команды

```bash
node bin/dsh-memory.js share --from dsh-memory --db-path /tmp/dsh-063 --dry-run --json
node bin/dsh-memory.js share --from dsh-memory --db-path /tmp/dsh-063 --apply --json
```

## План и применение

| Метрика | dry-run | apply #1 | apply #2 |
|---|---:|---:|---:|
| scanned (все entries) | 936 | 936 | 936 |
| candidates (verified fact/decision) | 602 | 602 | 602 |
| would_copy / copied | 543 | 543 | 0 |
| would_merge / merged | 0 | 0 | 543 |
| skipped | 393 | 393 | 393 |
| shared entries | 0 | 543 | 543 |

Причины пропуска (одинаковы): `kind:doc=242`, `status:stale=90`, `pii=59`,
`status:draft=2`. PII/секреты не переносятся; docs/cards/answers пропускаются.
`--dry-run` не создаёт `shared.db` и не меняет существующий. `--apply`
идемпотентен: повтор даёт merged, без дублей. `shared.db` — 8.9 МБ, source —
17.3 МБ.

Оригинальная `~/.dsh/memory` не менялась, DSH не перезапускался.
