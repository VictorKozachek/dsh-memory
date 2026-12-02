# Классы записей, TTL и rate-limit автозаписей (2026-12-01)

Задача 055. Namespace остаётся один на воркспейс; класс — свойство записи,
а не отдельная БД.

## Классы и TTL

| class | Что | TTL |
|---|---|---|
| `cards` | автозаписи L2/L3, ответы, карточки задач | `retention.cards_days`, 14–30 дней, default 21 |
| `facts` | ручные факты и чанки индексатора | 60 дней |
| `decisions` | ADR/решения, с `version`/`superseded_by` | вечные |

`doc`/`code-note` не скрываются по времени: их свежесть — hash/индекс.
Просроченные `cards` не попадают в `memory_search`.

## Draft и verify

- `memory_write` всегда `draft`; `status: verified` — ошибка, не понижение.
- `memory_verify` требует источник и не повышает чанки `author='indexer'`.
- `memory_stats` разделяет `indexer_chunks` и `knowledge_verified`;
  `by_status` остаётся общим счётом, а trust-срез — отдельные поля.
- `drafts_aged` — draft старше `retention.draft_age_days` (default 7).

## Rate-limit

`retention.autowrite_per_turn` (default 3) ограничивает автозаписи на
карточку/ход. Ключ — id карточки из `#052`/`.kanban/tasks/052.md`, иначе
session id + hash запроса. При превышении — тихий пропуск и метрика
`write_rate_limited`; дубль по hash не расходует лимит.

## Живая миграция (копия БД)

На read-only/миграционной копии `dsh-memory.db` (оригинал не менялся):
schema v6, entries **846**, class_counts `cards=18, decisions=583, facts=245`,
`indexer_chunks=828`, `knowledge_entries=18`, `knowledge_verified=0`,
`knowledge_draft=18`, `drafts_aged=16`. `saved_retrieval_tokens=0`,
`saved_route=21`, `net=-26 973`. Это подтверждает, что 828 чанков индексатора
больше не выглядят как проверенные знания.
