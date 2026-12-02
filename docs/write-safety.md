# Секрет-фильтр на записи и изоляция namespace (задача 057)

`lib/secrets.js` — единый детектор для индексатора и `memory_write`.

## Категории

`pem-private-key`, `github-pat`, `github-fine-pat`, `gitlab-pat`,
`openai-key`, `slack-token`, `aws-access-key`, `bearer-token`,
`password-assignment`, `high-entropy`.

- PEM ловится только реальным заголовком в начале строки; упоминание
  `PRIVATE KEY` в документации не блокируется.
- `ghp_` (36+), `github_pat_`, `glpat-`, `sk-` (48+), `xox[baprs]-`, `AKIA`+16,
  `Bearer` >=20, `password=`/`passwd=`/`pwd=` — по форме.
- high-entropy — только непрерывные base64/hex-подобные токены >=32 символов;
  пути, UUID сессий и обычные слова не считаются.

## Запись

`memory_write` проверяет `title`, `text`, `sources[].path/ref` **до вставки**.
При совпадении:

- бросает `MemorySecretError` (`code: MEMORY_SECRET`) со списком категорий
  (без значения секрета);
- строка не вставляется;
- пишет метрику `write_blocked` с `reason=secret` и категориями.

Сообщение об ошибке не содержит секрет; в метриках нет полного query/текста
(поиск пишет только hash).

## Изоляция

`databaseFile(dbPath, namespace)` прогоняет namespace через `namespaceSlug`
(заменяет `/`, NUL, ведущие точки), поэтому `../evil` остаётся файлом внутри
`db_path`. Каждый store фильтрует `entries.namespace`, поэтому namespace A не
читает/не пишет B.
