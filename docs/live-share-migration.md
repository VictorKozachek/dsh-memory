# Миграция verified facts/decisions в shared (2026-12-02)

Копия `~/.dsh/memory/dsh-memory.db` (namespace `dsh-memory`, 917 entries),
оригинал не трогался.

## Прогон

```bash
node bin/dsh-memory.js share --from dsh-memory --db-path /tmp/dsh-063 --dry-run --json
node bin/dsh-memory.js share --from dsh-memory --db-path /tmp/dsh-063 --apply --json
node bin/dsh-memory.js share --from dsh-memory --db-path /tmp/dsh-063 --apply --json
```

| Шаг | scanned | copied | merged | skipped | shared entries |
|---|---:|---:|---:|---:|---:|
| dry-run | 589 | 0 | 0 | 589 | 0 (файл не создан) |
| apply #1 | 589 | 589 | 0 | 0 | 589 |
| apply #2 | 589 | 0 | 589 | 0 | 589 |

`shared.db` после apply — 9.3 МБ; source `dsh-memory.db` 17.3 МБ. Второй apply
идемпотентен: только union источников / merged=589, новых записей нет.

Переносятся только `kind in (fact, decision)`, `status=verified`, с источником;
docs/cards/answers и секреты пропускаются. Оригинальная `~/.dsh/memory` не
менялась, DSH не перезапускался.
