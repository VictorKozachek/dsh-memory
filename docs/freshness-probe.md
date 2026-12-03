# Проба свежести: throttle и edge-cases (задача 061)

- `index.refresh_ttl_ms` — верхняя граница полного refresh.
- `index.probe_ttl_ms` (default 5с) — throttle дешёвой path/mtime-пробы:
  новый/изменённый файл детектируется на ближайшем ходе после истечения probe
  TTL, а не на каждом ходе.
- Negative cache: secrets/ошибки/пути, реально отсечённые `max_files`/
  `max_bytes`, не вызывают refresh каждый ход. Новый путь, которого нет в
  `limitedPaths`, проба считает новым и планирует refresh.
- `sources`-запись от `memory_write` без чанков считается новым файлом
  (`countIndexedChunks(path) === 0`) и индексируется в пределах probe TTL.
- Удаление файла обнаруживается пробой; source/stale обновляются на
  refresh-TTL (до `refresh_ttl_ms`).
- `sources` имеет composite key `(workspace,path)` (схема v9), источник
  привязан к воркспейсу; проба и deletion-loop видят только sources текущего
  workspace; legacy/memory_write source с пустым workspace удаляется вместе с
  workspace-specific source.
- shared namespace **не индексирует документы** (только facts/decisions):
  автоиндексация выключена, ручной `indexWorkspace` для shared namespace из
  config бросает ошибку; имя shared не хардкодится.
  Поэтому относительные пути A/B не перезаписывают чанки друг друга, а
  removal-проход фильтруется по workspace.
- Состояние пробы (`skipPaths`, `limitedPaths`, `lastProbeAt`) ключуется по
  `(store, workspace)`.
- `latestSourceIndexedAt()` при пустых `sources` возвращает `null` (не 0).
