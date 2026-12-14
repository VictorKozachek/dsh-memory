# dsh-memory

Долгосрочная память проекта и каскадное расходование токенов для агентов DeepSeek Harness (DSH).

**English version:** [README.en.md](README.en.md)

**Версия:** 0.1.2 — см. [CHANGELOG.md](CHANGELOG.md).

> **Статус: MVP, фаза 5 и локальный RAG готовы.** Память (SQLite FTS5 + лексика:
> стеммер, trigram, синонимы), инструменты `memory.*` (доступны агенту через
> `ctx.tools`) с TTL и метриками, инъекция top-k, мягкий каскад L1→L2→L3,
> верификация. **Локальный RAG — по умолчанию**: пакет
> `@vkozachek/dsh-memory-embeddings` включает локальную ONNX-модель
> (`multilingual-e5-small`) в дочернем процессе при явном `DSH_MEMORY_ONNX_HOME`;
> веса заранее в `~/.dsh/memory/models` (скачивание — `doctor --download`, на пути хода запрещено);
> облачные провайдеры — опция.
> Роутер L2→L3 и диспетчер ролей реализованы за флагами: приёмка —
> [`docs/dispatcher-calibration.md`](docs/dispatcher-calibration.md), дизайн —
> [`docs/router-design.md`](docs/router-design.md), [`docs/roles-design.md`](docs/roles-design.md).

## Проблема

Каждая агентская сессия начинается с нуля: агент заново читает документацию и код и повторно
отвечает на те же вопросы, а знания не переживают сессию. Токены уходят на повторное чтение.

## Что делает

Проект задуман как память и каскад, которые:

- сохраняют знания между сессиями, чтобы не читать и не выводить одно и то же заново;
- ищут ответ по каскаду: бесплатные источники → RAG-память → дешёвая сабмодель → основная модель;
- пишут в память только проверенное: у записи есть провенанс и статус, галлюцинация не станет истиной;
- показывают эффект в цифрах: hit-rate памяти, оценка сэкономленных токенов, добавка к задержке.

## Установка и первый запуск

```bash
dsh plugin --profile web add @vkozachek/dsh-memory   # затем перезапустить DSH Web
```

- настраивать ничего не нужно: память локальная (SQLite FTS5), сеть не используется, ключи не требуются;
- `dsh-memory index` — индексация markdown-документации вручную (инкрементально, с отсечением секретов);
- контракт `memory_stats` (`by_source` — count, `by_namespace`,
  `by_source_tokens` — токены), см.
  [`docs/memory-stats-contract.md`](docs/memory-stats-contract.md);
- identity-дедуп `sha256(normalize text)+path+ref+class` и stale источника
  (`source_changed`/`source_gone`), см. [`docs/memory-identity.md`](docs/memory-identity.md);
- docs индексируются по умолчанию; `docs/**` исключается только политикой
  `.memory-policy.json`/конфигом;
- `.memory-policy.json` v1 — canonical/exclude/stale_after_days/quota/dedup;
  квота `quota.writes_per_day` (default 200) — новые записи за 24ч, см.
  [`docs/memory-quota.md`](docs/memory-quota.md);
  workspace-файл дополняет `<DSH_HOME>/memory-policy.json`, см.
  [`docs/memory-policy.md`](docs/memory-policy.md);
- автоиндексация: первый ход и refresh по TTL (`index.refresh_ttl_ms`, по
  умолчанию 10 минут) планируют индексацию markdown в worker-потоке (event loop
  хода не блокируется), прогресс — в лог; неизменённые файлы не
  переиндексируются (sha256+mtime), новые/изменённые находятся дешёвой
  path/mtime-пробой уже на ближайшем ходе (TTL — верхняя граница для полного
  refresh); path/mtime-проба троттлится `index.probe_ttl_ms` (5с), а
  skip-пути (secrets/ошибки/над cap) кэшируются как negative cache; удаление
  файла обнаруживается пробой, но source/stale обновляются на refresh-TTL;
  отключается `DSH_MEMORY_AUTOINDEX=off` или `index.autoindex: false`;
- планируется позже (вне фазы 0): `dsh-memory doctor` (путь БД, namespace,
  файлы/чанки, отсеянные секреты) и `dsh-memory index --dry-run`;
- векторы в основной пакет не входят: отдельный
  `@vkozachek/dsh-memory-embeddings` включает локальный RAG по умолчанию при
  явном `DSH_MEMORY_ONNX_HOME` с `@xenova/transformers` (вне app.asar/плагина);
  модель считается в дочернем процессе, веса заранее в кэше (`~/.dsh/memory/models`),
  скачивание — CLI/doctor, не на пути хода. Облачные провайдеры — опция; дизайн
  и границы доверия — [docs/embeddings-design.md](docs/embeddings-design.md),
  приёмка локального RAG — [docs/benchmark-local-rag.md](docs/benchmark-local-rag.md).

### Первый запрос

```bash
# 1. Индексация markdown-документации воркспейса (CLI из пакета).
#    --json печатает отчёт: files / indexed / chunks / revived / stale / removed / skipped / secrets.
#    --namespace задаёт имя памяти; без него берётся имя каталога воркспейса.
dsh-memory index --workspace . --namespace dsh-memory --json

# 2. Поиск по памяти. В профиле DSH это делает инструмент memory_search;
#    в checkout пакета тот же вызов проверяется напрямую:
node --input-type=module -e "
  import { openStore } from './lib/store.js'
  import { searchMemory } from './lib/search.js'
  const store = openStore({ dbPath: '~/.dsh/memory', namespace: 'dsh-memory' })
  console.log(searchMemory(store, { query: 'каскад L0 L1 L2 L3', k: 3 }))
"
```

Запрос `memory_search` выглядит так: `{ "query": "каскад L0 L1 L2 L3", "k": 3 }`;
ответ — массив сниппетов `[{ id, title, snippet, source_path, source_ref, status,
confidence, score }]`, полный текст документа в выдачу не попадает.

## Как это работает

```text
запрос агента
  │
  ▼
[L0] детерминированные источники: доска, карточки, grep/glob  — 0 токенов
  │ промах
  ▼
[L1] RAG-память: SQLite FTS5, top-k сниппетов                 — 0 токенов
  │ промах
  ▼
[L2] дешёвая сабмодель: ANSWER | NO_ANSWER, max_tokens        — мало токенов
  │ NO_ANSWER
  ▼
[L3] основная модель из настроек сессии                       — дорого
  │
  ▼
ответ → write-back: дистилляция → draft → проверка → verified
```

- **L0 — детерминированные источники.** Доска задач, карточки, `grep`/`glob` по файлам: 0 токенов.
- **L1 — RAG-память.** Top-k сниппетов из локального индекса SQLite FTS5. Тоже 0 токенов модели.
- **L2 — дешёвая сабмодель.** Отвечает по контракту `ANSWER | NO_ANSWER`, только если уверена.
- **L3 — основная модель.** Модель из настроек сессии, вызывается только после `NO_ANSWER` на L2.
- **write-back.** Успешный ответ дистиллируется в запись, получает провенанс и статус `draft`;
  после PASS ревью/теста или подтверждения человеком запись становится `verified` и живёт на L1.

**Правило каскада.** Перед ответом моделью — `memory_search` (L1). Промах — пресет `triage`
(L2: дешёвая модель `deepseek-flash`, контракт `ANSWER | NO_ANSWER`; маркеры распознаются
с хвостовой пунктуацией — `NO_ANSWER.` это отказ, а не ответ). `NO_ANSWER` — основная
модель (L3). В живом ходе `lib/hook.js` при промахе L1 вызывает `runCascade`:
L2 считается через host `ctx.llm.stream` по пресету `triage`, при `ANSWER` ответ
уходит в ход (L3 не вызывается), при `NO_ANSWER`/ошибке/таймауте управление
возвращается AgentLoop — модель сессии L3. Ответ L2/L3 дистиллируется в память
как `draft` с источником (write-back), `verified` ставится только подтверждением (006/013).

L2 вызывается и при контекстной инъекции: `[memory]`-блок — это контекст, а не
готовый ответ. Обходит L2 только L1-ответ — verified-запись `kind=answer`; она
же экономит L3. Q&A-канал сравнивает заголовок ответа с запросом в обе стороны:
заголовок содержит запрос **или** запрос начинается с заголовка без хвостового
«…» (write-back усекает заголовок, поэтому запрос может быть длиннее). Обратное
сравнение — только префикс: составной запрос с известным вопросом в середине
(«напомни: <вопрос> и ещё <задача>») не глушит L2/L3 неполным ответом; заголовки
короче 12 символов по вхождению не матчатся (077). Обычные docs/facts после
инъекции проходят через L2, а при `NO_ANSWER`/ошибке ход уходит в L3.

Лексически близкий verified-ответ **не отдаётся молча**: он может отвечать на
другую задачу (сортировка против суммирования), поэтому из L1 без L2 отвечаем
только при точном/префиксном совпадении заголовка (077), а похожий кандидат
уходит в L2 как подсказка — L2 сам решает, отвечает ли кандидат на вопрос (та же
задача/язык/формат), иначе отвечает сам или `NO_ANSWER` → L3 (078, режим
«L2 с кандидатом»). L1-ответ ищется только по Q&A-каналу (заголовок
verified-answer), без FTS/trigram-фолбэка; если в вопросе есть числа (операнды),
набор чисел заголовка ответа обязан совпадать: «сколько будет 47 × 19?» не
получает 7006652 из «1234 × 5678» по общим словам (080). TTL применяется как
раньше: просроченный ответ (`isExpired`, `cards_days` из `retention`, дефолт 21)
не отдаётся из L1 — ход идёт в L2. Ответ L2 с `finish=max-tokens` (а также `tool-calls` и
любой не-`stop`) считается **неполным**: он не принимается за `ANSWER`, draft по
нему не пишется, ход уходит в L3. Бюджет L2 — `cascade.max_tokens` (по умолчанию
800), чтобы кодовые ответы помещались и не деградировали в L3; таймаут L2 —
`cascade.timeout_ms` (по умолчанию 15000: кодовый ответ с кандидатом занимает
3–4.5 с, при 5 с ход получал provider-error и платил задержку впустую).

Диагностика L2 (`L2-attempt`/`L2-debug`) различает `not-attempted` и `no-answer`:
если ответ нашёл собственный L1-поиск каскада, L2 не вызывается, и это видно как
`not-attempted`/`attempted:false`, а не как пустой поток. Живая проверка L2 без
перезапуска DSH — `node scripts/l2-live-probe.mjs` (провайдеры/модели профиля,
реальный `llm.stream`, путь хука 17×23).

Ключевое правило — **в память пишется только проверенное**. Иначе галлюцинация сохранится в RAG
и будет тиражироваться дешевле, чем проверялась, а заметить её станет труднее.

Запись от модели (write-back каскада) создаётся только как `draft` и `confidence ≤ 0.6`;
write-back обязан передавать `author` вида `cascade:*`/`model*`/`triage*`, иначе запись
неотличима от человеческой. `verified` ставится исключительно `memory_verify`: нужен
источник и подтвердитель — PASS ревью/теста (`reviewer:…`/`verifier:…`/`tester:…`) или
человек (`human`); голый id сессии не принимается, чтобы сессия не могла подтвердить саму
себя. `memory_write` не умеет писать `verified` напрямую. Ручное исключение: только
`human` может подтвердить запись без источника при `requireSource: false` — это явный
человеческий акт, а не PASS ревью/теста.

## Память (RAG)

Поиск лексический, без векторов и сети: FTS5 по стеммированному индексу
(русский Snowball + мягкие основы), trigram-индекс для опечаток и подстрок,
синонимы из `data/synonyms.json` (выключаются `search.synonyms: false`) и
отдельный канал `verified` Q&A: ответы с совпадением в заголовке идут выше
обычных сниппетов (только в лексическом движке и статусе `verified`). Чистый `unicode61` остаётся как движок сравнения
(`engine: "unicode61"` / `dsh-memory bench --compare`).

| Свойство | Как планируется |
|---|---|
| Хранилище | SQLite, файл `~/.dsh/memory/<namespace>.db`: `entries` (`kind` = `doc`, `decision`, `fact`, `answer`, `code-note`), `entries_fts` (FTS5), `sources`, `metrics` |
| Namespace | воркспейс (рабочее пространство): память разных проектов не смешивается |
| Статусы | `draft` — черновик, `verified` — проверено, `stale` — устарело |
| Провенанс | `source_path` и `source_ref`, автор, время создания и обновления |
| Дедупликация | `hash = sha256(kind\|title\|text)` уникален: при совпадении растёт confidence и обновляются источники |
| Индексация | `.kanban/tasks/*.md` и `docs/adr/*` → `decision` (TTL 180 дней), README компонентов и прочая документация → `doc`; фронтматтер карточек не мешает, чанки режутся по `##` |
| Инвалидация | изменился sha256 файла или файл удалён → чанки индексатора становятся `stale` (текст остаётся в БД для аудита, но не выдаётся поиском); `stale` не выдаётся никогда. Удаление источников действует в пределах namespace: штатно `namespace: auto` — один namespace на воркспейс |
| TTL | `decision` — 180 дней, `fact` — 60, `answer` — 30 |

## Инструменты

| Инструмент | Назначение | Вход → выход |
|---|---|---|
| `memory_search` | поиск по памяти | `{ query, k?, kinds?, status?, namespace? }` → `[{ id, title, snippet, source_path, source_ref, status, confidence, score }]`, сниппет ≤ 300 символов |
| `memory_write` | записать знание | `{ text, title, kind, sources[], confidence?, status? }` → `{ id, deduped, status }` |
| `memory_invalidate` | пометить устаревшее | `{ path?, ref? }` → `{ affected }` |
| `memory_verify` | подтвердить запись | `{ id, verified_by }` → `{ id, status: "verified" }` |
| `memory_stats` | метрики памяти | `{}` → `{ entries, by_status, by_author, hit_rate, search_count, avg_search_ms, injected_tokens, saved_route_tokens, saved_retrieval_tokens, saved_basis, net_tokens, top_misses, dispatch }` |

Инструменты регистрируются в `ctx.tools`, когда сервис `tools` становится
доступен: `apply` ждёт его через `ctx.inject(['tools'], …)` (сервис может
появиться позже apply, как в профиле desktop). Если `tools` не появился, плагин
грузится как раньше — API-модули `memory.*` остаются доступны через `ctx.memory`.
## Слэш-команда `/analytics`

Если в профиле доступен `ctx.commands`, плагин регистрирует `/analytics`:
отчёт по текущей сессии — ходы, вызовы модели, input/output/cacheRead/cacheWrite/
total, средние на ход, инъекции памяти и dedupe, топ read/grep/glob/bash и модели.
Поддерживаются `/analytics 2026-11-19`, `/analytics 2026-11-18 2026-11-19` и
`/analytics 2026-11-18T10:00 2026-11-19T18:00`; неверный период возвращает
подсказку. Команда только читает события сессии и метрики, модель/сеть не вызывает.
Без сервиса `commands` плагин загружается как раньше.

`memory_search` по умолчанию отдаёт только `verified`; `status: "all"` добавляет `draft`
с пометкой статуса.
`memory_write` без источника — только `draft` с confidence < 0.5; при совпадении хэша растёт confidence.

## Инъекция контекста

- запрос берётся из первых 200 символов последнего сообщения пользователя;
- не более 3 записей на ход, суммарный бюджет ≤ 600 токенов;
- формат блока: `[memory] title — snippet (source, status)`;
- ничего не найдено — блок не добавляется, 0 токенов;
- отключается флагом окружения `DSH_MEMORY_INJECT=off`;
- добавка к задержке ≤ 50 мс, ход не блокируется.

## Диспетчер и специализированные сабмодели (дизайн-спайк 018)

Диспетчер с реестром специалистов может заменить одну дешёвую сабмодель на L2: запрос он получает после
промаха L0/L1, делит на подтемы и раздаёт специалистам.

```text
запрос агента после промаха L0/L1
       │
       ▼
 ┌───────────┐
 │ диспетчер │  тематика → подтемы → маршрутизация по ролям
 └─────┬─────┘
       ├──▶ developer   разработка ПО
       ├──▶ designer    дизайн
       ├──▶ reviewer    ревью кода developer
       ├──▶ tester      тестирование всех видов
       └──▶ scientist   физика, математика, химия
       │
       ▼
 агрегация: сбор ответов, разрешение конфликтов
       ├── ответ есть ───▶ ответ агенту, write-back в общую память
       └── ответа нет ───▶ эскалация на L3
```

| Роль | Зона ответственности |
|---|---|
| developer | разработка ПО: реализация, отладка, рефакторинг; правки по замечаниям ревьювера |
| designer | дизайн: интерфейсы, UX, визуальные и интерактивные решения |
| reviewer | строгое непредвзятое ревью кода developer; замечания возвращает автору, сам код не правит |
| tester | тестирование всех видов: модульное, интеграционное, сценарное (end-to-end), граничные случаи |
| scientist | физика, математика, химия, биология и смежные дисциплины |

Специалист отвечает из своих знаний и RAG-памяти, при отсутствии ответа эскалирует на L3.
Диспетчер собирает ответы, разрешает конфликты и решает, нужна ли эскалация; цикл developer → reviewer →
исправления идёт до PASS, write-back попадает в общую verified-память. Ни один специалист не подписывает
собственную работу: ревью делает reviewer, тесты — tester, независимо от developer.

Роли расширяются через реестр: роль — это промпт, модель и зона ответственности; новая специализация
добавляется без переделки диспетчера. Статус: **дизайн-спайк 018** — реестр, протокол, агрегация и
разрешение конфликтов в [docs/roles-design.md](docs/roles-design.md), прототип маршрутизации на моках —
[lib/roles.js](lib/roles.js); дефолт не меняется, реализация — фаза 5. Риски: задержка, стоимость
координации, ошибки маршрутизации, конфликтующие ответы, версионирование промптов и ролей.

## Конфигурация

Блок `dsh-memory` в `~/.dsh/cordis.patch.yml`; дефолты и разбор окружения живут в
`lib/config.js`, конфиг ряда и `DSH_MEMORY_*` перекрывают их.

```yaml
dsh-memory:
  namespace: auto                                  # auto = имя воркспейса
  db_path: ~/.dsh/memory
  inject: { enabled: true, top_k: 3, token_budget: 600, budget_ms: 500 }
  search:
    default_status: verified
    snippet_chars: 300
    synonyms: true
    recency_days: 60                               # half-life recency, 0 = выключить
    class_priority: { decisions: 1.2, facts: 1.1, cards: 0.9, doc: 1.0, "code-note": 1.0 }
  workspaces:                                      # per-namespace override (056)
    dsh-memory: { inject: { top_k: 5, token_budget: 600 }, search: { recency_days: 45 } }
  index:
    include: ["**/*.md"]
    exclude: [".git/**", "node_modules/**", "target/**", "worktrees/**", "dist/**", "build/**", "tmp/**", ".cache/**"]
    max_chunk_tokens: 800
    max_files: 5000                                # per-workspace лимит файлов
    max_bytes: 67108864                            # 64 МБ markdown на воркспейс
    refresh_ttl_ms: 600000                         # TTL свежести индекса, 10 мин
    probe_ttl_ms: 5000                             # не чаще path/mtime-пробы
    autoindex: true
  embeddings: { enabled: false, model: "" }   # legacy-поле основного пакета; локальный RAG — в dsh-memory-embeddings (enabled:true)
  verify: { require_source_for_verified: true }
  shared: { enabled: false, namespace: shared, db_path: ~/.dsh/memory, kinds: [fact, decision], require_verified: true, inject: true, promote_on_verify: true }
  retention: { cards_days: 21, draft_age_days: 7, autowrite_per_turn: 3 }
  # dedupe.threshold: 0.9 — near-duplicate merge (memory.dedupe); CLI — --threshold
  # standalone CLI doctor TTL — --cards-days/--draft-days (профиль DSH не читает)
  router: { enabled: false, confidence_threshold: 0.6, timeout_ms: 5000 }
  dispatcher:
    enabled: false                                 # фаза 5, по умолчанию выключен
    strategy: priority                             # single | priority | concat | vote
    timeout_ms: 5000
    plan_timeout_ms: 5000                          # таймаут planner (026)
    max_subtasks: 8                                # лимит подтем (026)
    shared_namespace: false                        # роли пишут в свой namespace (029)
    default_role: ""                               # роль для подтемы без явной маршрутизации
    roles: []                                      # [{ name, prompt, model, namespace, ... }]
  cascade:
    enabled: false                                 # мягкий каскад L1 → L2 (triage) → L3
    preset: triage                                 # presets/triage.json: дешёвая модель, ANSWER | NO_ANSWER
    model: ""                                      # перекрывает модель пресета (deepseek-flash)
    max_tokens: 800                                # обрезка (finish=max-tokens) = неполный ответ → L3
    timeout_ms: 15000                              # таймаут одного L2-вызова (078)
    write_back: true                               # ответ L2/L3 → memory_write (draft с источником)
  metrics_export:
    enabled: false                                 # регулярный экспорт среза в файл (071)
    path: ""                                       # пусто = <db_path>/metrics.json
    interval_ms: 60000                             # таймер обновления, 60 с
    max_age_days: 7                                # TTL: old file -> metrics.json.1; 0 = без ротации
```

Переменные окружения: `DSH_MEMORY_DB`, `DSH_MEMORY_INJECT`, `DSH_MEMORY_TOP_K`.

### Ранжирование и per-workspace настройки (056)

Порядок выдачи — `базовая релевантность (bm25/RRF) × recency × класс × статус`;
точное совпадение заголовка с запросом даёт буст 1.5. Recency — half-life
`search.recency_days` (по умолчанию 60 дней, `0` выключает; минимум 0.2, чтобы
старая документация не исчезала), считается от `updated_at`/`created_at`.
Классы по умолчанию: `decisions` 1.2, `facts` 1.1, `cards` 0.9; `doc` и
`code-note` — 1.0. Статус: `verified` 1.1, `draft` 0.9; `stale` и архив в
выдачу не попадают. Без изменения весов порядок эквивалентен прежнему bm25/RRF,
гибридные каналы не меняются.

`workspaces.<namespace>.inject.top_k/token_budget` и
`workspaces.<namespace>.search.recency_days/class_priority` перекрывают
глобальные значения только для своего namespace (override одного воркспейса не
протекает в другой). Невалидное поле игнорируется с `warn` и остаётся
глобальное значение. Жёсткие потолки: `top_k ≤ 10`, `token_budget ≤ 600`;
`class_priority` мержится с глобальной картой. Инъекция не превышает бюджет:
не влезающая в бюджет `cards`-строка вытесняется первой, а её место занимает
следующий по рангу факт/решение из пула кандидатов; адаптивность по
повтору/hit-rate сохранена. Подробности, тесты и локальный замер AIF-216 —
[docs/ranking-056.md](docs/ranking-056.md).

Инъекция дедуплицируется по hash блока в последних сообщениях сессии; повтор
вопроса/высокий hit-rate уменьшают top-k и сниппет, жёсткий потолок — 600
токенов на ход.

`dsh-memory doctor` показывает размер БД и число записей по namespace;
`doctor --maintain` удаляет stale по TTL и делает VACUUM по порогу.
`dsh-memory metrics [--json] [--out FILE]` выгружает честный срез по всем
namespace (entries, injected/saved/net, hit-rate, avg search ms, top misses).
`--out` пишет атомарно (временный файл → rename) с правами `0600`.
Каталог `~/.dsh/memory` при открытии закрывается до `0700`, файлы БД — до
`0600`; БД с режимом `0444` своего uid чинится автоматически, чужая — даёт
`MemoryAccessError` с кодом `MEMORY_DB_READONLY`. Реальный замер на копии
`~/.dsh/memory` — [docs/live-memory-retention.md](docs/live-memory-retention.md).

### Регулярный экспорт метрик (071)

`metrics_export.enabled: true` запускает фоновый экспорт среза в
`metrics_export.path` (по умолчанию `<db_path>/metrics.json`) раз в
`interval_ms` и после изменения local/shared store (дебаунс). Формат стабилен:
`{ schema: 1, generated_at, db_path, namespaces: [...], totals: {...} }` —
те же поля, что у `memory_stats`/`dsh-memory metrics` (`entries`, `by_status`,
`by_author`, `by_source`, `injected/saved/net`, `hit_rate`, `avg/p95`,
`top_misses`-хэши, `quota`). Local-строк в `namespaces` — по одной на
store/namespace (поле `workspace`), плюс одна shared со `scope: "shared"`; если
несколько воркспейсов с одинаковым namespace делят один store, они дают одну
строку, а их пути перечислены в `workspaces` (первый — в `workspace`), поэтому
`totals.entries`/`by_namespace`/`db_bytes` не удваиваются. Изменение одного
воркспейса не затирает остальные, `tracked` ограничен LRU (64) и чистится при
выгрузке. Если shared выключен, в файле только local-строки. `totals` — сумма по
всем; квота остаётся per-store (`quota_limit`, `writes_24h`, `quota_remaining`,
`quota_reset_at` в каждом элементе) и считается по policy воркспейса, как в
`memory_stats` (`quotaLimit`/`quotaKey`); для shared-строки берётся policy и
quota-ключ воркспейса, под которым shared-запись пишет квоту. Текстов
записей и запросов в файле нет; `top_misses` содержат только `query_hash`.
Запись атомарная: tmp → `fsync` → `rename` → `fsync` каталога; файл `0600`,
каталог `0700` (в том числе существующий свой). При превышении `max_age_days`
прежний файл уезжает в `metrics.json.1`, `0` — без ротации. Ошибка записи —
только `warn` в лог: ход и store продолжают работать. Агрегат можно обновить
вручную: `memory.exportMetrics(workspace)` (workspace сессии обязателен) или
`dsh-memory metrics --out FILE` (атомарно, `0600`).

Пресет `triage` — это дескриптор каскада (`presets/triage.json`: дешёвая модель,
контракт `ANSWER | NO_ANSWER`, `max_tokens`), а не DSH agent preset: маршрутизацией
управляет `lib/cascade.js`, включение — секцией `cascade` выше. После ответа L2/L3
каскад пишет дистиллят в память как `draft` с источником (`write_back`). Если провайдер
не вернул источники, запись получает синтетический `source_ref` `cascade:L2`/`cascade:L3`.
`cascade.enabled: false` — это штатная семантика «без дешёвой модели»: память (L1)
ищется всегда, затем сразу основная модель (L3).

## Бенчмарк

Бенчмарк MVP запускается одной командой и воспроизводим: фикстуры
(`bench/fixtures/project`) и 20 вопросов (`bench/questions/questions.json`)
лежат в пакете, текущая дата и сеть не используются. Числа в отчёте получены
на этой фикстуре (10 документов), а не на реальном корпусе проекта: это
приёмочный тест механики, а не обещание −44% на любом проекте.

```bash
dsh-memory bench --report docs/benchmark-mvp.md
```

«До» — полный текст источника ответа, «после» — инъекция L1 (top-k сниппетов,
бюджет 600 токенов) плюс источник при промахе. Попадание считается релевантным
только при совпадении `source_path`, поэтому слабые совпадения `matchMode: any`
не засчитываются как экономия. Цели: hit-rate ≥ 20%, экономия ≥ 25% токенов;
отчёт с числами и таблицей вопросов — [docs/benchmark-mvp.md](docs/benchmark-mvp.md).
Код возврата 0 — цели достигнуты, 1 — нет.

### Реальный корпус

Отдельный сценарий — 20 вопросов по реальным документам репозитория (README,
AGENTS, PLAN, спеки, карточки); фикстуры `bench/` из индекса исключаются, чтобы
вопросы не отвечал сам бенчмарк:

```bash
dsh-memory bench --workspace . --questions bench/questions/real.json \
  --compare --with-fixture --report docs/benchmark-real.md
```

Отчёт [docs/benchmark-real.md](docs/benchmark-real.md) содержит точные числа,
промахи и сравнение с фикстурой 015 и чистым `unicode61`. На текущем корпусе
лексический поиск даёт hit-rate около 85% и экономию около 85% (у `unicode61` —
около 65%); числа дрейфуют с ростом репозитория, промахи — широкие смысловые
вопросы. Локальный гибрид (FTS5 + e5-small) даёт те же 85% при p95 инъекции
20–30 мс и кэше модели ~129 МБ — отчёт и решение:
[docs/benchmark-local-rag.md](docs/benchmark-local-rag.md). Временная БД
используется всегда, если не задан `--db-path`; `DSH_MEMORY_DB` на `bench` не влияет.

Сравнение движков (`--compare`) идёт при **нейтральном ранжировании** (задача
073): recency, приоритет класса, статус и title-boost в сравнительном прогоне
выключены, поэтому сравнивается именно лексика, а не веса 056. Обычный прогон
бенчмарка (и продакшн-поиск) ранжирование применяет как раньше.

## Жёсткий роутер L2→L3 (017)

Экспериментальный `router` (по умолчанию выключен) маршрутизирует ход после L1:
уверенная L2 (`confidence >= confidence_threshold`) обслуживает ход, иначе
безусловно вызывается L3. Решение пишется в `metrics` как `route`; L2
буферизуется, L3 стримится; отмена/таймауты — `AbortSignal` и `timeout_ms`.
Дизайн, точка входа и ограничения — [docs/router-design.md](docs/router-design.md);
флаг выключен — поведение прежнее (прямой L3).

## Диспетчер ролей (фаза 5)

Экспериментальный `dispatcher` (по умолчанию выключен) после промаха L1 отдаёт
ход ролям: реестр берётся из `dispatcher.roles`, провайдеры ролей регистрирует
адаптер через `memory.registerRoleProvider(name, fn)`, planner — через
`memory.registerDispatcherPlanner(fn)`. Если план не покрыт ролями, роль
ошиблась/не ответила или ход отменён — hook не вмешивается, ход уходит на L3
(или завершается по отмене). Ответ диспетчера добавляется в ход как
plugin-сообщение `dsh-memory-dispatcher` и пишется в `metrics` как L2.
Write-back роли (`memory_writeRole`) идёт только `draft` с `author: role:<name>`
и `confidence ≤ 0.6` в namespace роли (или в общий при
`dispatcher.shared_namespace: true`); `verified` — только через `memory_verify`.
Флаг выключен — поведение пакета прежнее; дизайн — [docs/roles-design.md](docs/roles-design.md),
приёмка и пороги — [docs/dispatcher-calibration.md](docs/dispatcher-calibration.md).

## Эмбеддинги (опция)

Опциональный пакет
[`packages/dsh-memory-embeddings`](packages/dsh-memory-embeddings/README.md)
включает локальный RAG по умолчанию: `Xenova/multilingual-e5-small` через
ONNX/WASM; веса заранее в `~/.dsh/memory/models`, скачивание — CLI/doctor
(`doctor --download`), на пути хода загрузка запрещена; дальше офлайн.
Пакет хранит векторы в SQLite BLOB и добавляет гибридный RRF BM25 + косинус
через `memory.registerSearchChannel`; облачные OpenAI-совместимые/Ollama
провайдеры — опция. Основной пакет не получает сетевой код; весь egress — в
опциональном пакете, ключ только из env, `DSH_MEMORY_NO_NETWORK=1` запрещает
сеть/скачивание (скачанная модель работает). Сравнение качества и латентности с FTS5 —
[docs/benchmark-embeddings.md](docs/benchmark-embeddings.md); диагностика —
`dsh-memory-embeddings doctor --config <файл.json>`; дизайн и критерии —
[docs/embeddings-design.md](docs/embeddings-design.md).

Сервис `memory_search` в основном пакете **асинхронный** (ждёт async-каналы
эмбеддингов); для CLI/бенчмарка есть синхронный `memory_searchSync`, который
async-каналы пропускает.

## Метрики

| Цель | Метрика | Планка MVP |
|---|---|---|
| Повторные вопросы дешевле | токены на повторяющихся вопросах | −25% |
| Память используется | hit-rate L1 | ≥ 20% |
| Записям можно доверять | доля `verified` с провенансом | 100% |
| Нет знаний без источника | записи `verified` без источника | 0 |
| Память не тормозит ход | добавка к первому токену | ≤ 50 мс |
| Инъекция остаётся компактной | размер блока инъекции | ≤ 600 токенов |

Семантика `memory_stats`: `injected_tokens` — расход на инъекции памяти (каждый
ход добавляет снапшот-блок в историю, поэтому расход копится);
`saved_route_tokens` — экономия только там, где ход обслужен L2 вместо L3;
`saved_retrieval_tokens` — только подтверждённая A/B-замером экономия чтения
(`ab`-событие, по умолчанию 0, а не оценка сниппетов);
`net_tokens = saved_route_tokens + saved_retrieval_tokens - injected_tokens` и
может быть отрицательным; `saved_basis` (`route`/`ab`/`none`) показывает, на
чём основана цифра. Сниппеты поиска экономией не считаются — это расход
контекста. `top_misses` содержит только `query_hash`, без текста запросов.
`dsh-token-meter` (если доступен) используется как авторитетный оценщик
токенов (`estimateMessage`); канала публикации метрик в нём нет, метрики живут
в собственной таблице `metrics`.

## Границы и безопасность

Чего проект делать не собирается:

- не заменяет `AGENTS.md` и `CLAUDE.md` — правила проекта остаются правилами проекта;
- в MVP нет глобальной памяти между проектами: namespace равен воркспейсу;
- нет обучения на переписке без верификации;
- локальный RAG включён в отдельном пакете эмбеддингов; без него поиск — FTS5;
- своего интерфейса нет — всё живёт в инструментах и плагинах DSH.

Приватность: индекс локальный; основной пакет сеть не использует. Опциональный пакет эмбеддингов использует заранее подготовленный кэш весов (`doctor --download`), на пути хода загрузка запрещена; дальше работает офлайн. Облачные провайдеры — опция, `DSH_MEMORY_NO_NETWORK=1` запрещает egress/скачивание. Исключаются файлы `*.env`,
`*secret*`, `*credential*`, `.git-credentials` и ключи, опознаваемые **по форме**:
PEM-заголовок в начале строки (`-----BEGIN … PRIVATE KEY-----`), `ghp_` + 36
символов, `sk-` + 48 символов, `AKIA` + 16 заглавных. Голые упоминания маркеров и
PEM-заголовок посреди описания (README, спека, карточки задач) секретом не
считаются — иначе документация проекта выпадала бы из памяти; ключ в inline-code,
списке или fenced-блоке по-прежнему отсекается. `memory_search` отдаёт только
сниппеты. При ошибке плагин молчит, ход продолжается без памяти.

## Дорожная карта

| Фаза | Содержание | Приёмка |
|---|---|---|
| 0 | скелет плагина, `memory_search`/`memory_write`, SQLite FTS5, CLI `index` | `index` строит индекс по документации, поиск находит три известных определения |
| 1 | инъекция top-k, `memory_stats`, дедупликация, `stale` по хэшу | hit-rate ≥ 20% на 20 запросах, инъекция ≤ 600 токенов |
| 2 | статусы `draft`/`verified`, пресеты triage, правила в `AGENTS.md` | ни одной `verified`-записи без источника, экономия измерена |
| 3 | индексация `.kanban` и решений, TTL, `memory_invalidate` | устаревшие записи не выдаются |
| 4 | лексический поиск, опциональный пакет эмбеддингов, жёсткий роутер, дашборд | −25% токенов на повторяющихся вопросах без роста ошибок |
| 5 | диспетчер и специализированные сабмодели | предложение, критерии приёмки не зафиксированы |

## Статус и структура репозитория

```text
.
├── package.json        — пакет dsh-memory, dsh.bundle, npm test
├── cordis.patch.yml    — ряд монтирования плагина в профиль
├── lib/                — точка входа, конфиг, хранилище SQLite, индексатор,
│                         инструменты memory.* (search/write/verify/invalidate/stats)
├── test/               — node:test по модулям + e2e фазы 0 (fixtures/phase0)
├── README.md           — этот файл, русская версия
├── README.en.md        — английская версия
├── AGENTS.md           — протокол работы агентов: роли, worktree, карточки
├── PLAN.md             — план проекта и очередь задач
├── bin/                — CLI `dsh-memory index` и скрипты доски
├── .kanban/            — доска: карточки задач и спека нарезки 001
├── LICENSE             — MIT
└── .gitignore
```

Фаза 0 закрыта: скелет плагина (пакет, bundle-ряд, `apply`), хранилище SQLite
(схема, миграции, namespace, FTS5), индексатор документов с CLI `index`,
инструменты `memory_search` / `memory_write` / `memory_verify` /
`memory_invalidate` / `memory_stats`, TTL и события `metrics`; `npm test` — 99
тестов, включая e2e «`index` → `search` находит три известных определения» на
фикстурах `test/fixtures/phase0`. Дальше: инъекция контекста (010), метрики
`token-meter` (011), бенчмарк MVP (015). Подробная внутренняя спецификация не
публикуется.

## Лицензия

MIT, © 2026 Victor Kozachek.
