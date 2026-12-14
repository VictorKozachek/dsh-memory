# Общая память: shared facts/decisions (спека 006)

Локальный слой (`<db_path>/<workspace>.db`) хранит всё: docs, cards, answers,
факты и решения. Общий слой (`<db_path>/shared.db`, namespace `shared`) —
только `fact`/`decision`.

## Конфиг

```yaml
shared:
  enabled: false              # включить в профиле; на сервере уже общий слой
  namespace: shared
  db_path: ~/.dsh/memory      # тот же каталог, отдельный shared.db
  kinds: [fact, decision]
  require_verified: true
  inject: true
  promote_on_verify: true
```

## Поведение

- `memory_search`/инъекция ищут в local + shared, дедуп **только по `hash`**,
  поле `scope: local|shared`; `k`/600-токенный бюджет общие. Строки
  `searchMemory` приходят без `hash` — они не дедуплицируются и не теряются:
  раньше `mergeSharedResults` оставлял только hashed-строки, и при включённом
  shared пропадали все локальные результаты (задача 076).
- Порядок слияния — **по рангу внутри своего корпуса** (задача 079): bm25 из
  разных БД несравним (локальный корпус большой, shared маленький — у shared
  score ≈ 0, и по сырому score shared-факт всегда тонул под локальными docs и
  не попадал в инъекцию в другом воркспейсе, T5). Оба списка сортируются по
  своему score, затем чередуются: shared-ранг i идёт перед локальным рангом i.
  Сырой `score` строки сохраняется (bm25 своего корпуса), а не-enumerable
  `rankScore` использует инъекция, чтобы не пересортировать обратно.
- `memory_write({scope:"shared"})` — только `fact`/`decision`, всегда draft,
  secret-фильтр, дедуп по hash и union `entry_sources`.
- `memory_verify` локального fact/decision зеркалит в shared как verified
  (если `promote_on_verify`), повтор идемпотентен; shared-draft можно
  верифицировать явно `memory_verify({scope:"shared", id, verified_by})`.
- `shared.kinds` ограничивает и запись, и shared-поиск; `require_verified:false`
  допускает shared-draft в поиск; `inject:false` отключает только инъекцию, не
  `memory_search`.
- Cards/answers/autowrite/TTL остаются локальными.
- `shared.enabled=false` или битый `shared.db` → warn и local-only, ход не
  падает.
- `dsh-memory share --from <namespace> [--dry-run|--apply]` переносит только
  verified facts/decisions; dry-run не создаёт `shared.db`.
