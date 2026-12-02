# Живой замер near-dup dedupe и retention-архива (2026-12-02)

Копия `~/.dsh/memory/aif-project.db` (оригинал не трогался), namespace
`aif-project`. Оригинал: 49 869 entries, 454 МБ (до миграции v7).

## Dedupe

Точные команды (default `--limit=100000`; в прогоне указан явно):

```bash
node bin/dsh-memory.js dedupe --dry-run --db-path /tmp/dsh-053-aif --namespace aif-project --limit 50000 --json
node bin/dsh-memory.js dedupe --apply --db-path /tmp/dsh-053-aif --namespace aif-project --limit 50000 --json
node bin/dsh-memory.js doctor --db-path /tmp/dsh-053-aif --namespace aif-project --maintain --json
```

- dry-run: `groups=3783`, изменений 0;
- apply: `merged=15715`, entries **49 869 → 34 154**, архив **15 715**;
- canonical: `verified` > `draft`, больше источников, старше/длиннее;
- `entry_sources` объединены, дубли в `archive` с `reason='near-duplicate'`,
  `merged_into=canonical`.

## Retention

`doctor --maintain` на копии после dedupe: архивирован 1 брошенный draft,
VACUUM: **660 439 040 → 442 769 408 байт**; entries 34 154 → **34 153**,
archive **15 716**.

## Конфиг и CLI

- `config.dedupe.threshold` применяется сервисом `memory.dedupe` (и всеми
  вызовами, которые передают config); standalone CLI `dsh-memory dedupe` не
  загружает профиль DSH и использует `--threshold` (default 0.9).
- `config.retention.cards_days`/`draft_age_days` применяются autoindex-worker;
  `doctor --maintain` в standalone CLI использует `--cards-days/--draft-days`
  (defaults 21/7), потому что CLI не читает профиль плагина.

## Цель ≤15k

**Не достигнута только dedupe:** после apply осталось **34 153** активных
записей (из них `indexer_chunks=34 153`; knowledge-записей 0 после архивации
draft). Dedupe дал −15 715 записей; retention дал −1. Чтобы дойти до ≤15k,
нужны лимиты/переиндексация индексатора (исключить `.cargo-home`,
`registry`, `CHANGELOG`), а не near-dup merge. Не выдаю это за дедуп.

Search hit_rate до/после — **0.929** (42 поиска на копии), `memory_search` не
видит архивные записи. Оригинальная `~/.dsh/memory` не изменялась; DSH не
перезапускался.
