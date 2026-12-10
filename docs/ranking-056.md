# Ранжирование памяти и per-workspace настройки (056)

Задача 056 (P1): выдача `memory.search` и инъекция top-k должны учитывать
свежесть, класс и статус знания, а `top_k`/`token_budget`/`recency` — уметь
настраиваться на воркспейс без протекания между namespace.

## Что изменилось

| Слой | Было | Стало |
|---|---|---|
| Порядок выдачи | bm25 (FTS5) / RRF (гибрид) | `base × recency × class × status × title-boost` |
| Recency | нет | half-life `search.recency_days` (60 дней, `0` = выкл., пол 0.2) |
| Класс | нет | `decisions` 1.2, `facts` 1.1, `cards` 0.9, `doc`/`code-note` 1.0 |
| Статус | фильтр verified/all | `verified` 1.1, `draft` 0.9 |
| Заголовок | Q&A-канал по title | + точное совпадение нормализованного title: ×1.5 |
| `top_k` | глобальный 3 | глобальный + `workspaces.<ns>.inject.top_k`, потолок 10 |
| `token_budget` | глобальный 600 | глобальный + per-workspace, потолок 600 |
| `recency_days`/`class_priority` | нет | глобальные + per-workspace |
| Бюджет инъекции | стоп на первой не влезшей строке | cards вытесняются первыми, пул кандидатов шире top-k |

Ключевые свойства:

- множители положительные, поэтому знак и монотонность базового bm25/RRF
  сохраняются; при нейтральных весах порядок совпадает с прежним;
- recency считается от `updated_at`, при отсутствии — от `created_at`, в целых
  сутках (два одинаковых поиска в один день дают одинаковый `score`);
- `stale`, `superseded` и архив не попадают в выборку: SQL-фильтры
  `status != 'stale'`/`superseded_by IS NULL` и физическое удаление
  `entries` при `archiveEntry` не менялись;
- per-workspace override выбирается по точному namespace, resolver возвращает
  замороженный снимок, поэтому мутации и протекания в соседний namespace нет;
- невалидное поле workspace (не число, `top_k: 0`, отрицательный recency,
  `class_priority` не объект) игнорируется с `warn`: остаётся глобальное
  значение; значения сверх потолка обрезаются до 10/600.

Модуль: `lib/ranking.js` (`recencyFactor`, `classWeight`, `statusWeight`,
`scoreEntry`, `scoreEntries`, `normalizeClassPriority`). Конфиг и резолвер:
`lib/config.js` (`workspaceConfigFor`, `MAX_INJECT_TOP_K`,
`MAX_INJECT_TOKEN_BUDGET`). Инъекция: `lib/inject.js` (потолки, пул
кандидатов, вытеснение cards). Проводка: `lib/search.js` (score в
`finalizeSearch`), `lib/hook.js` (per-workspace значения и ранжирование),
`lib/index.js` (`memory.search`/`searchSync` берут `recency_days` и
`class_priority` для воркспейса).

## Конфиг

```yaml
dsh-memory:
  inject: { enabled: true, top_k: 3, token_budget: 600, budget_ms: 500 }
  search:
    default_status: verified
    snippet_chars: 300
    synonyms: true
    recency_days: 60
    class_priority: { decisions: 1.2, facts: 1.1, cards: 0.9, doc: 1.0, "code-note": 1.0 }
  workspaces:
    dsh-memory:
      inject: { top_k: 5, token_budget: 600 }
      search: { recency_days: 45, class_priority: { decisions: 1.3 } }
    another-project:
      inject: { top_k: 3 }
```

`workspaces` — это карта «namespace → частичный override». Namespace для
`namespace: auto` — имя каталога воркспейса. Обязательные и мержимые поля:

- `inject.top_k` — целое 1..10 (иначе warn + глобальное значение; >10 → 10);
- `inject.token_budget` — целое 1..600 (иначе warn + глобальное; >600 → 600);
- `search.recency_days` — число ≥ 0 (0 = без recency), невалидное → глобальное;
- `search.class_priority` — карта ключ → число > 0, мержится поверх глобальной
  карты; невалидные ключи/значения пропускаются с `warn`.

Жёсткие потолки применяются и к глобальным значениям, и к `DSH_MEMORY_TOP_K`,
и к per-workspace, и ещё раз в `buildMemoryBlock` (защита от прямых вызовов).

## Тесты

`test/ranking.test.mjs` (18 тестов):

- свежая запись обгоняет старую при равном bm25;
- `decisions` выше `cards`; `verified` выше `draft`;
- точный title-boost и нормализация регистра/пробелов;
- `doc`/`code-note` не наследуют `facts`-приоритет индексатора;
- `stale` и архив не попадают;
- per-workspace override применяется, изолирован, снимок заморожен;
- потолки `top_k ≤ 10`/`token_budget ≤ 600` для глобального/per-workspace/env;
- невалидный workspace-конфиг → fallback на глобальные с `warn`;
- `buildMemoryBlock` не превышает бюджет и top-k при больших входах;
- при нехватке бюджета карточка вытесняется, факт остаётся;
- место вытесненной карточки занимает факт из пула кандидатов (`top_k=1`);
- большой факт вытесняет уже выбранную карточку: карточки режутся первыми;
- порядок строк инъекции — от лучшего score, даже когда `mergeSharedResults`
  пересортировал local+shared по убыванию;
- хук берёт `workspaces.<ns>.inject.top_k`, namespace не наследует чужой override;
- `memory.search` применяет per-workspace `recency_days` на двух namespace;
- `searchRole` учитывает глобальный `search.recency_days` и override namespace роли;
- p95 поиска: ранжирование не дороже базового порядка (`< 100 мс`,
  `ranked ≤ max(2×baseline, baseline + 15 мс)` на 300 записях).

Регресс: `npm test` — 496/496 на Node 25.1.0 (было 478, добавлено 18).

## Живой замер AIF-216 (локальный, retrieval-only)

Карточка просит «5 запросов из AIF-216 — top-3 релевантнее, чем до», DSH при
этом не перезапускать. Замер сделан **без сервера и без перезапуска DSH**:

1. снимок живой БД только на чтение:
   `VACUUM INTO /tmp/056-snapshot/dsh-memory.db` (sha256 префикс
   `61a3c72747261838`, 1338 записей, namespace `dsh-memory`);
2. «до» — код `main` до задачи (`27e5f44`), распакованный в `/tmp`, тот же
   снимок;
3. «после» — код `task/056`, тот же снимок;
4. оба — `buildMemoryBlock(store, query, { topK: 3, tokenBudget: 600,
   engine: 'lexical' })`, первые 5 запросов `bench/questions/real.json`
   (набор AIF-216).

Замер перезапущен worker-сессией 056 на том же снимке (`sha256` префикс
совпал) и на текущем коде ветки; ниже — воспроизведённые числа.

| id | запрос (кратко) | до | после |
|---|---|---|---|
| r01 | почему память локальная | miss | miss |
| r02 | каскад L0 L1 L2 L3 | `README.md` #3 | `README.md` #1 |
| r03 | сколько записей/токенов в инъекции | miss | miss |
| r04 | инструменты memory.* | `README.md` #3 | `README.md` #1 |
| r05 | бенчмарк MVP | `README.md` #3 | `README.md` #2 |

Итог по 5 запросам: hit-rate не изменился (3/5), но на всех трёх попаданиях
целевой `README.md` поднялся (3→1, 3→1, 3→2). На 10 запросах того же набора:
hit-rate 6/10 → 7/10 (r06 впервые попал в top-3 — 3-е место), при этом r08–r10
(`AGENTS.md`) опустились в пределах top-3 (#2/#1/#1 → #3/#2/#2) — recency
штрафует более старые чанки, это честный отрицательный эффект, а не «победа».
Латентность блока на этом снимке: 5.2–15.2 мс «до» и 4.4–14.2 мс «после»
(роста нет).

Ограничения замера: это **не** end-to-end A/B и не живой ход DSH; измеряется
только retrieval на read-only снимке (снимок устаревает, живая БД меняется),
выборка — 5 (и справочно 10) запросов; токены блока — оценка `chars/3`, а не
usage. Для живого A/B нужен перезапуск DSH и новые пары ходов — вне рамок
задачи (DSH не перезапускали).

Команды:

```bash
# снимок только на чтение
node -e "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.env.HOME+'/.dsh/memory/dsh-memory.db',{readOnly:true});db.exec(\"VACUUM INTO '/tmp/056-snapshot/dsh-memory.db'\");db.close()"
shasum -a 256 /tmp/056-snapshot/dsh-memory.db   # префикс 61a3c72747261838

# «до»: код main на том же снимке
git archive 27e5f44 | tar -x -C /tmp/056-old-code

# прогон (codeRoot = /tmp/056-old-code или worktrees/056, dbDir = копия снимка
# с файлом dsh-memory.db): для каждого из первых 5/10 запросов
# buildMemoryBlock(store, query, { env: {}, topK: 3, tokenBudget: 600,
# engine: 'lexical' }) → sources → место (1-based) целевого README.md в top-3.
cd /tmp/056-old-code && node --input-type=module -e "…buildMemoryBlock…"
```

## Риски

- **Recency против документации**: старые, но всё ещё верные `doc`-чанки
  опускаются (r08–r10 в замере). Пол 0.2 и настройка `recency_days: 0`
  оставляют выход; для проектов, где документация важнее свежести, период
  стоит увеличить или выключить.
- **Класс `facts` у индексатора**: `doc`/`code-note` явно получают 1.0, иначе
  они наследовали бы `facts` 1.1 и вытесняли решения/факты; это зафиксировано
  тестом.
- **Синтетические score каналов**: trigram-фолбэк переведён с `-1e6` на
  нормальный масштаб `-1 - similarity`, иначе умножение на веса ломало бы
  порядок кандидатов; Q&A-канал сохраняет приоритет за счёт большого
  отрицательного score.
- **Дубли одного источника** в блоке не дедуплицируются по `source_path`:
  два чанка README могут занять два места top-3 (видно в r01/r04). Это
  поведение существовало и не входит в 056; кандидат на отдельную задачу.
- **Пул кандидатов** инъекции шире top-k (до 30) — небольшой рост числа
  `getEntry`/поиска; p95-тест и живой замер (10–19 мс на блок) роста не
  показали, но на очень больших индексах стоит следить. Пул нужен именно для
  подстановки: если карточка не влезла в бюджет, её место занимает следующий
  по рангу факт/решение (иначе бюджет остаётся недоиспользованным).
- **Порядок local+shared**: `mergeSharedResults` (062) сортирует по `score` по
  убыванию, а bm25 отрицательный, поэтому лучший кандидат оказывался последним.
  `finalizeBlock` теперь сортирует сам (по возрастанию score = от лучшего), так
  что порядок блока не зависит от слоя shared.
- **Найденный дефект вне 056** (не чинился, нужна отдельная карточка на 062):
  `mergeSharedResults` теряет локальные строки без `hash`. `searchMemory`
  возвращает `{id, title, snippet, ..., score}` без `hash`, поэтому при
  включённом shared в блок инъекции (и в `memory.search`/`searchSync`) попадают
  только shared-записи. Проверка условий 056 (cards/facts/decisions) сделана
  на локальном хранилище без shared; порядок shared проверен отдельным тестом.
- **Workspace-конфиг в профиле**, а не `.dsh-memory.yml`: карточка допускала
  «или»; YAML-парсер в пакет не добавлялся, чтобы не тянуть зависимость.
