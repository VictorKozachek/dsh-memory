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
- high-entropy — только непрерывные base64-подобные токены >=32 символов;
  пути, UUID, sha/commit/digest/checksum в явном контексте (`sha256: <hex>`,
  `commit: <hex>`) и сегменты путей/имена файлов (prefix/сегменты с маленькой
  буквы, `.md`/`.tar.gz` после токена) не считаются; случайный 64-hex и
  slash-base64 (включая 31/31 и короткий первый сегмент) блокируются, включая
  `sources[].ref`. Trade-off: токен, оканчивающийся на `.md`/`.com`, считается
  путём — это осознанное исключение для root-файлов.
- Документация с placeholder-значениями (`<значение>`, `example…`,
  `abcdefghijklmnopqrstuvwxyz012345`) проходит; документ с **конкретным**
  токеном блокируется fail-closed — это осознанное исключение: безопаснее
  отказать, чем сохранить ключ. Критерий «документ, описывающий паттерн,
  пишется» выполняется для описаний/placeholder, но не для полных примеров
  ключей; для них политика fail-closed (тест `fail-closed: полные примеры`).

## Политика 2026-12-03

- `text`/`title`: строгий режим; random hex/base64 32+ с цифрами блокируется;
  placeholders/prose проходят.
- `sources.path` и `sources.ref`: строгий high-entropy; исключения — явный
  `sha`/`commit` контекст и расширение файла после токена (`.md`, `.tar.gz` и
  т.п.). URL с token-сегментом блокируется; URL/путь без секрета проходит.
- Полные примеры ключей в документации — fail-closed; criterion 2 сужен до
  placeholder/prose.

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
