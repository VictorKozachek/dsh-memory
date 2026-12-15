# R&D: визуальная ассоциативная память — vision encoder + cosine/Hopfield/EBM/autoencoder + VLM fallback (091)

Статус: **R&D-спайк**, не production-путь. Прод-код (`lib/`), схемы/миграции,
конфиги и сервер DSH не менялись; веса и изображения — **вне репозитория**
(изображения/эмбеддинги в `/tmp/091/`, веса — уже лежавший в HF-кэше
`deepseek-ai/Janus-1.3B`, **новые веса не скачивались**). Ветка `task/091`.

Скрипты: `scripts/rnd-visual-encoder.py` (синтетические изображения + SigLIP-L
vision tower + Janus VLM fallback → `embeddings.json`),
`scripts/rnd-visual-memory.mjs` (cosine/Hopfield/EBM/autoencoder, known/unknown,
fallback, forgetting, приватность). Тесты: `test/rnd-visual-memory.test.mjs` (9,
без моделей/сети). Отчёт по 085 (текстовые e5-векторы): `docs/benchmark-associative-memory.md`.

## 1. Что проверяли

Вопрос владельца: вывод 085 «ассоциативная память не нужна» сделан на
**текстовых** e5-векторах; для изображений это другой режим — частичный/
зашумлённый зрительный cue, узнавание по паттерну, дешёвая локальная память
вместо постоянных вызовов большой VLM. Цепочка:

```
изображение → локальный vision encoder (SigLIP-L/16-384) → embedding (1024-d)
  → память прототипов: cosine / modern Hopfield / EBM (RBM) / autoencoder
  → уверенно узнано (порог) → локальный ответ из памяти (без VLM)
  → ниже порога/неизвестно → VLM (Janus-1.3B, локально)
  → метка → сохранение embedding+метки (trust) → следующий похожий кадр из памяти
  → периодически: дообучение линейного адаптера (probe) на verified-примерах
```

## 2. Стенд

- **Encoder**: `deepseek-ai/Janus-1.3B` vision tower (SigLIP-L/16-384,
  24×24=576 патчей, 1024-d); mean-pool патчей + L2-нормировка. Веса Janus
  уже в HF-кэше (~3.9 ГБ, скачивание не требовалось); использован локальный
  код Janus (github.com/deepseek-ai/Janus, MIT) из `/tmp/091-janus` с
  правками совместимости: `language_config._attn_implementation='eager'`
  (иначе flash_attn), `params: AttrDict` без mutable-default (Python 3.13),
  transformers 4.52.4 + torch 2.15 (MPS), timm/einops/torchvision/attrdict3.
- **VLM fallback**: Janus-1.3B understanding (image + вопрос, greedy,
  max_new_tokens=12), локально, без облака/ключей.
- **Датасет** (синтетика PIL, seed 42, 384×384, белый фон; файлы вне репо):
  8 known-классов (circle, square, triangle, diamond, star, cross, ring, bars)
  + 5 unknown (heart, arrow, moon, bolt, pentagon). 100 изображений:
  8 прототипов (по 1 clean на класс), 16 calibration (jitter1, noise10),
  56 test (7 вариантов × 8: jitter2, noise20, noise35, occl30, occl45,
  partial-центр-кроп, view-поворот/масштаб), 20 unknown (clean, noise25,
  occl30, view).
- **Замеры**: 100 изображений закодированы за 13.6 с на MPS
  (**136 мс/изобр.**, включая батч 8; 4.1 с загрузка модели); VLM fallback:
  5 вызовов 0.82–2.61 с (**~1.6 с/вызов**), ответы: `Heart`, `Arrow`,
  `...crescent moon.`, `...lightning bolt.`, `...pentagon.` — все 5
  нормализуются в правильные метки.
- **Прототипы**: 1 clean-эмбеддинг на класс; память — только embeddings
  (8×1024×4 ≈ **32 КБ**), изображения не хранятся.

## 3. Cosine vs Hopfield vs EBM vs autoencoder

Порог каждой модели калибруется как минимум score на calibration (100%
recall на калибровке), затем измеряются test known (56) и unknown (20).
`accepted` = score ≥ порога; `false-recognition` = доля unknown, принятых
памятью как знакомые; latency — среднее на запрос (Node, 3 повтора).

| метод | порог | top-1 known | accepted known | false-recognition | мс/запрос | память/обучение |
|---|---:|---:|---:|---:|---:|---|
| **cosine** | 0.876 | **0.982** | 0.732 | **0.000** (0/20) | **0.034** | 32 КБ, обучения нет |
| modern Hopfield β=16, 1 шаг | 0.425* | 0.982 | 0.714 | 0.000 | 0.046 | 32 КБ, обучения нет |
| EBM (RBM, top-128 бит, 60% cue) | 0.820 | 0.732 | 0.875 | 0.450 (9/20) | 0.164 | 4.3k параметров, 22.5 мс обучения |
| autoencoder (1024→32 tanh→1024) | 0.868 | 0.875 | 0.732 | 0.250 (5/20) | 0.559 | 66.6k параметров, 535 мс обучения |

\* у Hopfield confidence — max softmax-вес внимания (не cosine); поэтому
порог 0.425. При β=16 argmax совпадает с cosine (top-1 0.982), но
уверенность softmax хуже разделяет unknown (диапазон шире) — выигрыша нет.

Cosine по вариантам (top-1 / accepted):

| вариант | top-1 | accepted |
|---|---:|---:|
| jitter2 | 1.000 | 1.000 |
| noise20 | 1.000 | 0.375 |
| noise35 | 1.000 | 0.000 |
| occl30 | 0.875 | 0.750 |
| occl45 | 1.000 | 1.000 |
| partial | 1.000 | 1.000 |
| view | 1.000 | 1.000 |

Ключевой факт: **узнавание по эмбеддингу устойчиво** (top-1 0.982; шум до
noise35/окклюзия/кроп/поворот дают правильный argmax), а консервативный порог
0.876 (минимум на калибровке) отсекает сильный шум (noise20/35) и
окклюзию-30% → эти кадры уходят в fallback; false-recognition на неизвестных
= 0. Порог — главный рычаг:

| порог | accepted known | accepted&correct | false-recognition |
|---:|---:|---:|---:|
| 0.800 | 1.000 | 0.982 | 0.300 |
| 0.840 | 0.875 | 0.875 | 0.100 |
| 0.860 | 0.768 | 0.768 | 0.050 |
| **0.876** | 0.732 | 0.732 | **0.000** |
| 0.900 | 0.554 | 0.554 | 0.000 |
| 0.940 | 0.375 | 0.375 | 0.000 |

Т.е. «дешёвая память без VLM» и «не принимать незнакомое» — прямой trade-off;
на синтетике без ложных срабатываний остаётся 73% test-кадров (при 100%
top-1 среди уверенных). Незнакомые классы (unknown max 0.865) близки к
порогу (margin 0.011) — на реальных фото нужен запас/калибровка на своём
домене и, возможно, центрирование/дообучение.

**Вывод.** На плотных SigLIP-эмбеддингах cosine-прототипы — лучший метод по
качеству, скорости и памяти. Modern Hopfield при большом β вырождается в
cosine-argmax (как и в 085 на тексте); EBM/RBM и autoencoder-латентности
требуют обучения/сэмплирования, дают хуже top-1 и заметный false-recognition
(RBM 0.45, AE 0.25) — для «памяти образов» они не нужны. «Регенеративные»
сети могут чистить паттерн, но источником истины быть не должны; в прод
кандидат — cosine + калибруемый порог (+ VLM fallback).

## 4. VLM fallback и сохранение нового

Cosine-порог 0.876, fallback-симуляция: unknown-классы heart/arrow/moon
доучиваются из VLM, bolt/pentagon остаются unseen:

- known test: 41/56 (73.2%) отвечено из памяти (все 41 — правильно);
- fallback: 12 запросов 3 новых классов → **5 вызовов VLM** (первый кадр
  класса/неуверенные), все 5 меток VLM верны; 7/12 дальнейших кадров
  обслужены **из памяти** (7/7 меток верны), прототипов 8 → 13;
- доля без большой модели: известные 73.2%, в целом (known test + новые
  классы) **70.6%**; после доучивания unseen bolt/pentagon:
  **0/8 false-recognition** (порог не пустил);
- экономика: VLM ~1.6 с/вызов против ~0.034 мс cosine-памяти (~4–5 порядков);
  на новых классах VLM вызван 5 раз вместо 12, на знакомых — 0.

**Trust/риск.** В симуляции метка VLM авто-сохранялась (trust), т.к. все
ответы были верны. Если VLM ошибётся, ошибка запомнится и следующие кадры
будут узнаваться с неверной меткой (false label). Для medical/security и
любых чувствительных изображений: не авто-сохранять без согласия/проверки;
хранить `source`, `ts`, `confidence`, метку как draft/pending до verify;
поддержать `memory_demote`/удаление (как 089); не отправлять изображения в
облако без явного opt-in (здесь fallback локальный).

## 5. Обновление/forgetting

Линейный адаптер (softmax-probe, 8 классов, prototypes+calibration = 24
примера) на known test: **0.982**; после добавления 3 новых VLM-классов и
переобучения на old+new: **0.982 (Δ=0)**; обучение 87 → 113 мс. Прототипы
append-only, старые метки не перезаписываются; на синтетике forgetting не
наблюдается. Ограничение: 24 примера/8 классов, линейная голова; на реальных
данных нужен held-out по объектам/условиям и контроль старого test перед
выкаткой адаптера.

## 6. Приватность/мультитенантность (демонстрация)

- Тенант A (circle/square) не видит heart тенанта B: ближайший свой прототип
  cosine 0.746 < 0.876 → `accepted:false`; в памяти хранятся только
  embeddings, не изображения.
- Явный `shareVisualPrototype` → запрос A с heart: `accepted:true`,
  `label:heart`, `origin:tenant-b`; после `remove`/отзыва — снова
  `accepted:false`. Shared — только явно разрешённые прототипы; per-tenant
  namespace; удаление/отзыв удаляет прототип.
- В прод: embeddings per-tenant, shared только по явному opt-in (не общий
  индекс по умолчанию), `forget(tenant|prototype)`, шифрование at-rest,
  отдельный consent на загрузку/облачный VLM; изображения не коммитить в
  память (только embedding + метаданные). Схем/миграций в этой R&D-задаче не
  было — это работа оркестратора/следующей задачи.

## 7. Решение: что в прод, что R&D

**Кандидат в прод (отдельная задача, не здесь):**
1. `lib/visual-memory` (или плагин embeddings): vision tower → 1024-d
   embedding → per-tenant cosine-прототипы + калибруемый порог; память
   только embeddings; known/unknown/false-recognition по метрикам выше.
2. Vision encoder для прода — **отдельная маленькая ONNX-модель**
   (CLIP/SigLIP-base), а не 3.9 ГБ Janus-чекпойнт: Janus-1.3B на MPS даёт
   136 мс/изобр. и ~4 ГБ весов (включая LLM/генератор), для постоянного
   процесса DSH это тяжело. SigLIP-L качество проверено; выбор/скачивание
   прод-энкодера — с согласия владельца, веса вне репо.
3. VLM fallback — локальный, по порогу/неизвестному; метки с `source`,
   `ts`, `confidence`; trust-политика 089: авто-сохранение только по
   согласию/для нечувствительных доменов, medical/security — draft/verify;
   demote/invalidate/delete.
4. Точка входа изображений в DSH: вложения/изображения в сообщениях
   пользователя — нужен API/хук плагина (сейчас память текстовая):
   `observeImage(tenant, image, {source, consent})` → embedding+label;
   `recognizeImage(tenant, image)` → ответ из памяти/уверенность/fallback;
   `forgetImage(tenant, prototype|all)`. Для DSH — отдельная карточка
   (интеграция/схема/UI согласия), в этой задаче только R&D-прототип.
5. Обновление: append прототипов + периодическое дообучение адаптера на
   verified-примерах с held-out по объектам; без катастрофического
   забывания (здесь Δ=0), но проверять старый test.

**Остаётся R&D:** modern Hopfield (≈cosine, лишний β/итерации), классическая
Hopfield (хуже по ёмкости — 085), EBM/RBM и autoencoder-латентности (хуже
качество, false-recognition 0.25–0.45, обучение/сэмплирование), генеративные
«очистители» паттерна (не источник истины).

**Ограничения R&D:** синтетические 2D-фигуры на белом фоне, 8 классов,
1 прототип/класс, «view» = поворот/масштаб (не 3D-ракурс), 16 calibration
(маленький margin 0.011), VLM-метки только по 5 clean-кадрам, RBM/AE — R&D-
масштаба, latency — Node (без учёта VLM-очередей/конкуренции), RSS/память
процесса не замерялись (вес Janus ~3.9 ГБ на диске).

## 8. Тесты/воспроизведение

`test/rnd-visual-memory.test.mjs` (9, без моделей/сети): нормализация
VLM-ответов; cosine/Hopfield-ранжирование, порог/метрики known/unknown;
EBM (top-K биты, CD-1, частичный cue); autoencoder (латент/реконструкция);
линейный адаптер/forgetting-метрика; мультитенантность (изоляция/shared/
отзыв); VLM fallback (вызов только при отказе, сохранение, unseen);
threshold sweep; сводка `runVisualExperiment`.

```
npm test                                              # 616/616 Node 25.1.0 и 24.21.0
python3 -m venv /tmp/091-venv && /tmp/091-venv/bin/pip install ... torch transformers==4.52.4 timm einops torchvision attrdict3 pillow
# код Janus (github.com/deepseek-ai/Janus) → /tmp/091-janus; патчи: eager attention,
# vq_model.py, utils, params без mutable-default; модель — из HF-кэша (локальный snapshot)
/tmp/091-venv/bin/python scripts/rnd-visual-encoder.py \
  --janus-code /tmp/091-janus --model-dir /tmp/091-janus/model \
  --out /tmp/091/embeddings.json --images-dir /tmp/091/images
node scripts/rnd-visual-memory.mjs --embeddings /tmp/091/embeddings.json --out /tmp/091/report.json
```

Сервер DSH не перезапускался; `package.json`/lock/схемы/миграции/AGENTS.md/
README/PLAN.md/.kanban не менялись; `git push` не делался; веса/ключи в
репозиторий не добавлены.
