# `.memory-policy.json` v1 (ТЗ §5.2)

Загрузчик: `lib/policy.js`.

## Файлы

- `<DSH_HOME>/memory-policy.json` — базовая профильная (DSH_HOME или `~/.dsh`);
- `<workspace>/.memory-policy.json` — ищется вверх от воркспейса;
- массивы `canonical`/`exclude` объединяются; workspace-файл переопределяет
  только указанные им скаляры/поля (отсутствующие base-значения сохраняются);
  битый/невалидный файл → warning + дефолты.
- Валидируются и вложенные типы: `quota.*` целые ≥0, `stale_after_days.*`
  целые ≥0, `dedup.*` boolean; неверные поля warning и fallback.

## Схема v1

```json
{
  "version": 1,
  "canonical": ["AGENTS.md", "BOARD.md", "docs/specs/**", ".kanban/tasks/*.md"],
  "exclude": ["docs/**", ".git/**", "node_modules/**", "target/**", "**/.worktrees/**", "**/worktrees/**", "**/.build/**", "**/.review-*/**", "**/.cache/**"],
  "stale_after_days": { "cards/*": 14, "facts/*": 0, "decisions/*": 0 },
  "quota": { "writes_per_day": 200, "tokens_inject_budget": 600 },
  "dedup": { "enabled": true, "normalize": true }
}
```

## Поведение

- проверяются **все** `sources[].path`; relative traversal нормализуется от
  workspace (`docs/../target` → target), absolute (Unix и Windows `C:\`) путь
  приводится к workspace-relative; выход за workspace → отказ. `memory_write` с путём в `exclude`/debug (`_tmp*`,
  `*gate*`, `worktrees/`, `.worktrees/`, `.build/`, `.cache/`, `.review-*`) →
  `MemoryPolicyError`
  `source_not_canonical` с путём; canonical/backend проходят; метрика
  `write_blocked reason=source_not_canonical`.
- индексатор пропускает excluded, canonical включается даже под `docs/**`.
- policy применяется только если файл реально найден (иначе прежние
  include/exclude конфига, docs индексируются по умолчанию).
- `stale_after_days`/`quota`/`dedup` возвращаются загрузчиком потребителям
  (066/067/053).
