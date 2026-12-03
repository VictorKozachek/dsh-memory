# Identity-дедуп и stale источника (ТЗ §5.3, задача 067)

Идентичность: `sha256(normalize(text) + source.path + source.ref + class)`,
где normalize — NFKC/lowercase/схлопнутые пробелы; path/ref нормализуются
(слеши/trim). UNIQUE `(namespace, identity)` (схема v12) гарантирует одну
запись; гонка ловится по constraint и превращается в update существующей
(тест forced-miss);
legacy identity NULL backfill при повторе. Повторная запись с той же
identity обновляет существующую (`version+1`, `updated_at`, union
`entry_sources`), а не создаёт дубль.

- Изменение источника: `verified` → `stale`, `stale_reason=source_changed`,
  создаётся draft `<title> [reverify]` для повторной проверки, в поиск/инъекцию
  stale не попадает; `draft` касается на месте (version+1),
  метрика `source_changed` пишется и при touched>0, а при следующем write
  перезаписывается по class/ref.
- Удаление источника: `verified` → `stale`, `stale_reason=source_gone`;
  `draft` удаляется; indexer-чанки получают stale_reason source_gone.
- Метрики `source_changed`/`source_gone` (в `METRIC_EVENTS`); near-dup 053
  остаётся отдельным механизмом.
