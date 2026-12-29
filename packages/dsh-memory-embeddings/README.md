# dsh-memory-embeddings

Опциональный пакет к [`dsh-memory`](../../README.md): локальные или
API-эмбеддинги и гибридный поиск (BM25 + косинус). Основной пакет остаётся без
сети, ключей и провайдеров; локальный RAG включён по умолчанию, но требует
явного `DSH_MEMORY_ONNX_HOME` с установленным `@xenova/transformers`; без него
поиск — чистый FTS5.

## Установка

Пакет ставится в профиль DSH как обычный bundle:
`dsh plugin --profile <имя> add dsh-memory-embeddings` (или установка из
локального пути/пакета). Он монтируется после `dsh-memory` и использует сервис
`memory` (`storeFor`, `registerSearchChannel`).

## ONNX-рантайм

`provider: local-onnx` не импортирует натив в host: модель считает отдельный дочерний процесс из
`DSH_MEMORY_ONNX_HOME`. Установите рантайм вне app.asar/плагина и заранее
скачайте веса (CLI/doctor; на пути хода загрузка запрещена):

```bash
npm install --prefix ~/dsh-onnx-runtime @xenova/transformers@2.17.2
DSH_MEMORY_ONNX_HOME=~/dsh-onnx-runtime dsh-memory-embeddings doctor --download --config ...
# веса — в cache_dir; далее поиск работает офлайн
```

При отсутствии home/кэша — warn и FTS5; crash/timeout дочернего процесса хост не роняет.
Worker запускается с `ELECTRON_RUN_AS_NODE=1` (в fork worker и download): иначе
в Electron-хосте `fork` запускает полный DSH-процесс, и onnxruntime/sharp
оказываются в процессе DeepSeek Harness (падение выглядит как падение
приложения). Батч по умолчанию — 8 (было 32): пик ONNX-воркера ~0.5 ГБ вместо
~1.6 ГБ на длинных записях; подробности — `docs/incident-onnx-embeddings.md`.
`model_path` задаёт готовый локальный артефакт; `allow_download` относится к
CLI/doctor, на ходе игнорируется.

## Конфиг

```yaml
dsh-memory-embeddings:
  enabled: true
  provider: local-onnx         # local | local-onnx | ollama | openai-compatible
  base_url: ""
  model: Xenova/multilingual-e5-small
  model_path: ""               # локальный артефакт вместо/вместо кэша
  allow_download: true         # явное согласие на первую загрузку
  cache_dir: ~/.dsh/memory/models
  api_key_env: DSH_MEMORY_EMBEDDINGS_API_KEY
  batch_size: 8
  timeout_ms: 5000
  max_retries: 2
  hybrid_weight: 0.1
```

Примеры:

```yaml
# локально и офлайн, без ключей
dsh-memory-embeddings:
  enabled: true
  provider: local
  model: local-hash-128

# OpenAI-совместимый API; ключ берётся из env, не из конфига
dsh-memory-embeddings:
  enabled: true
  provider: openai-compatible
  base_url: https://api.example.com/v1
  model: text-embedding-3-small
  api_key_env: MY_EMBEDDINGS_KEY
```

## Поведение

- `provider: local` — встроенный офлайн-эмбеддер (`local-hash-128`): слова и
  триграммы, хэшированные в 128 измерений, L2-нормализация. Сеть и ключи не
  используются; это baseline, а не нейросетевая модель (ONNX/Ollama — отдельные
  провайдеры/открытый вопрос 021). Векторы лежат в SQLite BLOB, косинус —
  brute-force.
- `provider: local-onnx` — локальная модель **в дочернем процессе**; host не
  импортирует `@xenova/transformers`/onnxruntime/sharp. Рантайм берётся только
  из `DSH_MEMORY_ONNX_HOME` (путь внутри app.asar/плагина отвергается). По
  умолчанию `Xenova/multilingual-e5-small`: веса должны быть уже в `cache_dir`
  (скачивание — CLI/doctor, не на пути хода), `model_path` — готовый локальный
  артефакт. `DSH_MEMORY_NO_NETWORK=1`/`allow_download:false` без кэша — warn и
  FTS5; ошибка/таймаут/crash дочернего процесса не роняют host. Воркер всегда
  стартует с `ELECTRON_RUN_AS_NODE=1` (`buildOnnxWorkerEnv`): в Electron-хосте
  `fork` бинарника DSH иначе запускал бы второе приложение вместо Node-воркера
  (P0 092). Батч бэкфилла по умолчанию 8 — пик ONNX-арены ниже.
- `provider: openai-compatible` — `POST {base_url}/embeddings`; ключ читается из
  `env[api_key_env]`, в БД/логи/ошибки не попадает; ошибки редактируются.
- `provider: ollama` — локальный Ollama (`http://127.0.0.1:11434` по умолчанию).
- Без ключа/`base_url`/модели провайдер не создаётся: пакет пишет `warn`,
  `doctor`-строки объясняют причину, поиск откатывается на FTS5. Загрузка
  профиля не падает.
- `DSH_MEMORY_NO_NETWORK=1` (`true`/`on`/`yes`) запрещает egress: API и Ollama
  не вызываются, локальный провайдер работает.

## Требования для local-onnx

`@xenova/transformers` — не зависимость пакета: устанавливается в явный
DSH_MEMORY_ONNX_HOME (вне app.asar/плагина); веса заранее скачиваются в
`cache_dir` через `doctor --download`, на пути хода загрузка запрещена.
Для текстового pipeline `sharp` не используется, но если импорт
`@xenova/transformers` падает на нативном `sharp`, установите совместимый
`sharp` под платформу или задайте `model_path` с готовым артефактом.

## Doctor и приватность

При включённом сетевом провайдере пакет пишет предупреждение:
«запросы и тексты записей будут отправлены провайдеру …, ключ берётся из env
`<ENV>` (значение не показывается)». Это же отдаёт `doctorReport()` для будущей
команды `doctor`. Локальный провайдер предупреждений не требует.

## Ограничения этой версии

- Модель и кэш не входят в npm-пакет; `@xenova/transformers` не является
  зависимостью пакета — только явный `DSH_MEMORY_ONNX_HOME`. Веса готовятся
  заранее через `doctor --download` (CLI), на пути хода загрузка запрещена.
- Для локального провайдера канал синхронный; для API/Ollama — асинхронный:
  `searchMemoryAsync`/`buildMemoryBlockAsync` (hook хода) досчитывают векторы,
  считают embedding запроса и добавляют косинус к RRF. Синхронный
  `memory.search` такие каналы пропускает, не ломаясь.
- Событие `memory/entries-changed` основного пакета: async-канал помечает
  известные store грязными и досчитывает векторы только новых/изменённых
  записей на следующем поиске; локальный канал проверяет отсутствующие векторы
  лениво.
- Сервис `memory.search` в основном пакете асинхронный и ждёт async-каналы;
  для CLI/бенчмарка есть `memory.searchSync` (async-каналы пропускаются).
- `local-hash-128` — офлайн-baseline (хэши слов/триграмм), не нейросетевая
  модель. `local-onnx`/`multilingual-e5-small` — основной локальный путь; сами
  веса и `@xenova/transformers` не входят в npm-пакет (optional dependency +
  кэш `~/.dsh/memory/models`). Без загрузки/кэша остаётся FTS5; локальная
  модель также доступна через `provider: ollama` (HTTP localhost, NO_NETWORK
  его запрещает).
- Нет ANN: brute-force косинус; порог перехода на `sqlite-vec` — по замеру
  (дизайн 021, >50k векторов / p95 > 50 мс).

## Doctor

```bash
dsh-memory-embeddings doctor --config <файл.json> [--db <каталог БД> --namespace <имя>]
```

С `--db/--namespace` открывает store через `@vkozachek/dsh-memory/store` и
показывает число векторов. На apply-пути count не печатается: process.cwd
плагина не обязан совпадать с cwd хода при `namespace:auto`; используйте
doctor с явными `--db/--namespace`. Печатает, включён ли канал, провайдера/модель, `cache_dir` и статус модели
(скачана/нет), размерность, число векторов и записей без векторов, наличие
ключа в env (только имя), предупреждение о первой загрузке (~100 МБ из
Hugging Face) — ровно один раз — и причину отката на FTS5. Команда `doctor`
основного пакета — отдельная задача; этот бинарь — проверяемая точка
диагностики уже сейчас. При массовом backfill прогресс пишется в лог
(`досчёт векторов N`, `прогресс i/N`, `досчёт завершён`).

Отчёт сравнения с FTS5: [docs/benchmark-embeddings.md](../../docs/benchmark-embeddings.md).
