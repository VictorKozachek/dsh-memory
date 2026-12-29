# P0 092: падение DeepSeek Harness в onnxruntime (embeddings) — причина и фикс

Статус: **исправлено в ветке `task/092`**, сервер/профиль не трогались;
semantic/embeddings в профиле остаются выключены (включать после merge и
рестарта — оркестратор/владелец). Прод-код `dsh-memory` и схемы/миграции не
менялись; изменения только в опциональном пакете `dsh-memory-embeddings`,
его конфиге/доках и тестах.

## Факты и разбор crash-репортов

DiagnosticReports 2026-12-15 23:37:26–23:39:11 (14 файлов `DeepSeek Harness-
2026-12-15-2337xx/2338xx/2339xx.ips`), все:

- `EXC_BREAKPOINT`/`SIGTRAP`; faulting thread 0 (main thread) в onnxruntime:
  `onnxruntime_binding.node` → `InferenceSession::Run` →
  `BFCArena::Extend` → `CPUAllocator::Alloc` → `posix_memalign`/`malloc`;
- загружены `libonnxruntime.1.14.0.dylib`, `onnxruntime_binding.node`,
  `sharp-darwin-arm64v8.node`, `libvips-cpp.42.dylib` (sharp статически
  импортирует `@xenova/transformers/src/utils/image.js` — он грузится и в
  текстовом worker-е);
- **все 14 упавших pid — короткоживущие дочерние процессы**: launch за 1–4 с
  до capture, `ppid` = 9986 (потом 67999) — главный процесс DSH; главные pid
  в отчётах не падали; после рестарта приложения сменился родитель, а не
  наоборот. `procName: DeepSeek Harness` — потому что `fork` использует
  `process.execPath` (бинарник Electron-приложения), а не потому, что ONNX
  исполнялся в main-процессе DSH.

Это подтверждает изоляцию worker-а (host не импортирует native — тесты
`local-onnx.test.mjs` проверяют `process.report.sharedObjects`: в host нет
onnxruntime/libvips/sharp), но выявляет две проблемы:

1. **`fork` из Electron-хоста без `ELECTRON_RUN_AS_NODE=1`** запускает
   бинарник DeepSeek Harness как **второе приложение** (полный DSH), а не как
   Node-воркер. Тогда onnxruntime/sharp оказываются в процессе с именем
   DeepSeek Harness; несколько таких процессов (повторные запросы/новые
   сессии/субагенты) конкурируют за память, и падение выглядит как падение
   приложения. В коде `local-onnx.js` env для fork этого флага не выставлял
   (хост мог передать `ELECTRON_RUN_AS_NODE` не всегда / `0`).
2. **Пик памяти ONNX**: на длинных записях (~3.6 КБ) батч 32 даёт worker RSS
   ~1.6 ГБ (`BFCArena::Extend`), батч 8 — ~0.5 ГБ (замеры headless Node,
   без GUI; см. ниже). При нескольких воркерах/падениях этого достаточно для
   OOM-подобного `SIGTRAP` в `CPUAllocator::Alloc`.

`answer-compat`/trust 090/089/091 к падению отношения не имеют: падение в
нативном onnxruntime до/независимо от логики L1; 090/091 работают поверх
уже сохранённых verified-записей.

## Что исправлено

- **`lib/providers/local-onnx.js`**:
  - новый экспортируемый `buildOnnxWorkerEnv({ env, home, cacheDir, model,
    modelPath, download })`: всегда (после `...env`) ставит
    **`ELECTRON_RUN_AS_NODE: '1'`**, `DSH_MEMORY_ONNX_*`, а
    `DSH_MEMORY_ONNX_DOWNLOAD` — `'1'` только download-воркеру, `'0'` на ходе;
  - используется в **обоих** `fork`: worker-клиент (`createOnnxWorkerClient`)
    и `downloadOnnxModel`. Хост-окружение `ELECTRON_RUN_AS_NODE=0` больше не
    может превратить воркер в запуск GUI/второго DSH.
- **Лимит памяти**: `batch_size` по умолчанию снижен **32 → 8** в
  `lib/config.js`, `lib/channel.js`, `lib/backfill.js`, `cordis.patch.yml`,
  README и `docs/embeddings-design.md`. Бэкфилл идёт батчами по 8, пик ONNX
  ниже; скорость досчёта на длинных записях ~0.5–1.4 с/батч.
- **Fallback/изоляция сохранены и проверены**: worker — отдельный процесс с
  explicit home, `execArgv: []`, `stdio: ignore/ipc`; timeout 30 с убивает
  worker (`SIGKILL`) и отклоняет запрос; `exit/error` worker-а не роняет
  host; `searchMemoryAsync`/`findSemanticAnswer` ловят ошибку канала и
  откатываются на FTS5/L2; backfill ловит ошибку батча и не отдаёт L1
  молча. `scripts/onnx-stability-check.mjs` проверяет это headless.
- **`scripts/onnx-stability-check.mjs`** (новый): headless (только системный
  node, без Electron/GUI) прогон: временная копия БД/синтетика → backfill
  батчами 8 → серия `searchMemoryAsync` (semantic + FTS) → падающий канал →
  FTS5 fallback. Сервер/профиль/~/.dsh не пишет.

## Тесты и живой прогон

- `test/local-onnx.test.mjs` (+3, всего 15): `buildOnnxWorkerEnv` форсит
  `ELECTRON_RUN_AS_NODE=1`, download=1 только download-воркеру; реальный
  fork-worker получает env `1` даже при `ELECTRON_RUN_AS_NODE=0` в окружении
  хоста; download-воркер получает `1` и `DOWNLOAD=1`; прежние тесты
  (host без native, crash/timeout не роняет host) зелёные.
- `npm test`: **632/632** на Node 25.1.0 и 632/632 на Node 24.21.0 (база 629,
  +3; порог карточки 629+).
- Headless-прогон (системный node, без Electron; реальный e5-small/ONNX из
  `~/dsh-onnx-runtime`, кэш `~/.dsh/memory/models`):
  - синтетика 80 записей, 20 запросов: backfill 80/80 за 10.6 с, 0 ошибок,
    host peak RSS 64 МБ, p50 11 мс, p95 13 мс, fallback FTS5 10 строк — PASS;
  - снимок живой БД (2171 запись, 5 без embeddings), 40 запросов: backfill
    5/5 за 1.3 с, 0 ошибок/пустых, host peak RSS 91 МБ, p50 20 мс, p95 30 мс,
    fallback FTS5 без исключения — PASS.
- Замеры пика worker (headless Node, длинные записи ~3.6 КБ): батч 32 —
  ~1.64 ГБ, 4.4 с; батч 8 — ~0.52 ГБ, 1.4 с; 4 конкурентных запроса в один
  worker не умножают пик (очередь ONNX), но несколько worker-процессов —
  умножают. Поэтому снижен батч и убран запуск «второго приложения».

## Почему не запускали Electron/GUI

Карточка после блокировки запрещает GUI-репроцессоры и запуск Electron-окон:
подтверждение причины — анализ crash-репортов + headless Node-тесты/прогон.
Прямой запуск Electron-бинарника без `ELECTRON_RUN_AS_NODE` не выполнялся.
Перед выкаткой: после merge выставить embeddings/semantic-L1 в профиле
владельца и перезапустить DSH штатно (профиль/сервер не менялись).

## Ограничения

- Crash-репорты не содержат окружения процесса; вывод «fork запускал app»
  подтверждён семантикой Electron `fork(process.execPath)` и фиксом env, а не
  GUI-экспериментом (запрещён). Если после включения останутся падения —
  следующий шаг: `ELECTRON_RUN_AS_NODE` уже форсится, проверять worker RSS на
  реальных данных/`utilityProcess`.
- `sharp` грузится в worker из `@xenova/transformers` (статический импорт),
  не в host; в host-тесте sharedObjects чист. Это ожидаемо и изолировано
  процессом.
- Батч 8 замедляет первичный backfill длинных записей (≈ в 4 раза по числу
  батчей); существующие embeddings переиспользуются, досчитываются только
  новые/изменённые.
- semantic/embeddings в профиле пока выключены; включение — после merge и
  рестарта владельцем/оркестратором. Trust L2/L3, answer-compat и остальные
  функции 077–091 не менялись.

## Воспроизведение

```bash
npm test
node scripts/onnx-stability-check.mjs --runtime-home ~/dsh-onnx-runtime \
  --cache ~/.dsh/memory/models --entries 80 --queries 20
node scripts/onnx-stability-check.mjs --runtime-home ~/dsh-onnx-runtime \
  --cache ~/.dsh/memory/models --source-db ~/.dsh/memory/dsh-memory.db --queries 40
```
