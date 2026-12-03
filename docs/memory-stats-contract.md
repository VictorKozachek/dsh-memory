# Контракт `memory_stats` (ТЗ §5.4)

Поля не переименовываются; добавления только новые.

```json
{
  "namespace": "demo",
  "entries": 4,
  "archived": 0,
  "by_status": {"draft": 1, "verified": 3, "stale": 0},
  "by_author": {},
  "class_counts": {},
  "by_source": {"docs/a.md": 2, "(none)": 1},
  "by_namespace": {"demo": 4},
  "indexer_chunks": 0,
  "knowledge_entries": 0,
  "knowledge_verified": 0,
  "knowledge_draft": 0,
  "drafts_aged": 0,
  "writes_24h": 0,
  "quota_limit": 200,
  "quota_remaining": 200,
  "quota_reset_at": 0,
  "injected_tokens": 0,
  "by_source_tokens": {"docs/a.md": 12, "docs/b.md": 8},
  "saved_route_tokens": 0,
  "saved_retrieval_tokens": 0,
  "saved_basis": "none",
  "net_tokens": 0,
  "tokens_saved_estimate": 0,
  "hit_rate": 0,
  "search_count": 0,
  "search_hits": 0,
  "avg_search_ms": null,
  "p50_search_ms": null,
  "p95_search_ms": null,
  "top_misses": [],
  "dispatch": {"count": 0, "fallback_rate": 0, "p50_ms": null, "p95_ms": null, "by_role": {}},
  "shared": {"entries": 0, "verified": 0, "draft": 0, "hit_rate": 0, "injected_tokens": 0,
  "by_source_tokens": {"docs/a.md": 12, "docs/b.md": 8}, "by_namespace": {"shared": 0}}
}
```

- `by_source_tokens` — токены инъекции по источникам (`source_path`, иначе
  `source_ref`, иначе kind, `(none)`); сумма ≤ `injected_tokens`, остаток —
  общий блок. В route/search/inject payload только id/hash/пути/kind и токены,
  без текста/секретов; `memory_stats.shared.by_source_tokens` не входит в
  контракт shared (top-level только).
- `by_source` — **счётчик записей** по `source_path`, не токены; записи без
  источника попадают в `(none)`; archived/stale в `by_source` не входят
  (только активные entries). Cascade с ref-only уходит в `(none)` — это
  ожидаемо, у записи нет source_path.
- `by_namespace` — счётчик активных записей по namespace; `metrics --json`
  суммирует в `totals.by_namespace` (одинаковые namespace складываются, не
  затираются); `memory_stats.shared` содержит свой `by_namespace` и описан в
  схеме shared.
- Повторная запись/dedup/update не увеличивают `by_source`.
- Токены по источникам — задача 069 (`by_source_tokens`), payload route/inject
  не меняется.
