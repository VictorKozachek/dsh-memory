# L2 live test 051 — 2026-12-07

Вопрос: «сколько будет 17 × 23?» (сценарий live-test-scenario).

## Что видели

- `L2-attempt`: `reason=no-answer`, `parsed_status=NO_ANSWER`, latency ≈3 мс.
- `L2-debug`: `llm_found=true`, `has_stream=true`, `provider_created=true`,
  `chunk_count=0`, `text_len=0`, `finish=[]`, `error=null`.
- L3 ответил корректно: **391**; ход не упал.
- `injected_tokens` на L1-ходе — 67; L2-инъекции нет.

## Вывод (уточнён в 074: пустого потока не было)

**Итог 074 (2026-12-11): L2 не вызывался вообще, а поля `chunk_count=0,
finish=[], error=null` — нетронутые дефолты диагностики.** Живой прогон 051
попал в другую ветку кода:

1. инъекция L1 блока не дала (`search hits=0`), ход ушёл в `runCascade`;
2. `runCascade` сделал **свой** L1-поиск, нашёл запись (`hits=1`, route
   `L1 memory hit`, `entryId=1308`) и вернул её — до L2 дело не дошло
   (`latency 3 мс` — это L1, а не провайдер);
3. хук записал `L2-attempt reason=no-answer, parsed_status=NO_ANSWER` (маппинг
   `not-attempted` → `no-answer`) и `L2-debug` с дефолтными нулями — это и
   выглядело как «пустой поток».

Доказательства (живая БД `~/.dsh/memory/dsh-memory.db`, 2026-12-07T15:16:43Z):
`search hits=0` → `search hits=1` → `route L1 memory hit` →
`route L2-attempt {reason:"no-answer",latency_ms:3,raw:"",parsed_status:"NO_ANSWER"}` →
`L2-debug {chunk_count:0,finish:[],error:null,run_result:"{...\"layer\":\"L1\"...}"}`.

Провайдер, модель и форма вызова рабочие — проверено пробой
(`scripts/l2-live-probe.mjs`, реальный host-стек, ключ из
`$DSH_HOME/.credentials.yaml`):

- `llm.listProviders()` → `deepseek-official`; `llm.listModels('deepseek-official')`
  → `deepseek-flash`, `deepseek-v4-flash`, `deepseek-v4-pro`,
  `deepseek-v4-flash-vision-exp`;
- вызов ровно в форме `lib/llm-cascade.js` (плоские `{role:'user',content:[{type:'text',text}]}`,
  `maxTokens: 300`) → 30+ чанков, `reasoning-delta` + `text-delta` «ANSWER: 391»,
  `finish {kind:'stop'}`; `content` строкой — терминальный `finish error`
  `content.some is not a function` (не пустой поток);
- `createLlmL2Provider` на реальном сервисе → `{"answer":"ANSWER: 391"}`;
- полный хук `agent/pre-step` (пустая память, `cascade.enabled: true`) →
  L2 за 1.0 с, `route L2 triage answer`, `L2-attempt {reason:"answer",
  raw:"ANSWER: 391", parsed_status:"ANSWER"}`, `llm/stream`-перехват отдаёт
  «391», L3 не вызывается (`l3Calls=0`).

## Что исправлено в 074

- `L2-attempt` различает `not-attempted` (`parsed_status=NOT_ATTEMPTED`) и
  `no-answer`; раньше L1-хит каскада выглядел как отказ L2.
- `L2-debug` пишет `attempted`, `layer` и `reason`, поэтому «L2 не вызывался»
  больше нельзя прочитать как «пустой поток».
- регресс-тест: `cascade L1 hit: L2 не вызывается, diagnostics это показывают`.

Живое воспроизведение самого случая 051 — шаг 4 в `scripts/l2-live-probe.mjs`:
память с **verified-ответом** «память проекта», блок инъекции пуст (inject off),
L2-провайдер — шпион. Итог: провайдер вызван 0 раз, `L2-attempt
{reason:"not-attempted", parsed_status:"NOT_ATTEMPTED"}`, `L2-debug
{attempted:false, layer:"L1", reason:"l1-answer", chunk_count:0}`, `run_result`
с L1-ответом — ровно то, что раньше читалось как «пустой поток».

**Уточнение 075:** L1-ответом считается только verified-запись `kind=answer`.
Обычные docs/facts — контекстная инъекция, и после неё L2 теперь вызывается
(карточка 075): раньше `result.block !== null` вообще отключал каскад, поэтому
L2 не вызывался почти никогда. Шаг 5 пробы:
shared-контекст `[memory]` + уникальный вопрос «сколько будет 841 умножить на
37 в проекте dsh-memory?» → `L2-attempt {reason:"answer", raw:"ANSWER: 31117"}`,
`route L2`, `L2-debug {attempted:true, chunk_count:222, finish:["stop"]}`,
`llm/stream` отдаёт «31117», L3 не вызывается.

## Почему это не падение плагина

Fallback на L3 сработал, ответ получен. Пустого ответа провайдера не было:
`chunk_count=0` означал «провайдер не вызывали», а не «провайдер молчит».
L2 включается только когда мимо прошёл и инъекция, и собственный L1-поиск
каскада (`runCascade`), — это и есть штатная последовательность L1 → L2 → L3.

Диагностика `L2-debug` теперь в `main` (051b, `62c8888`, merge `3931665`) и
позволяет отличить:
- `no-llm` — нет сервиса;
- `provider-error` — ошибка/исключение;
- `chunk_count=0, finish=[]` — пустой поток (этот случай);
- `NO_ANSWER` — модель явно отказалась.

Fallback: L3 (host AgentLoop) — подтверждён live-ответом 391.

## Что дальше

- Провайдер и форма вызова проверены живой пробой 074 — L2 отвечает;
  воспроизведение: `node scripts/l2-live-probe.mjs` (без перезапуска DSH).
- Включение `cascade.enabled: true` в профиле — изменение настроек профиля и
  перезапуск приложения; это шаг оркестратора, в 074 cascade остался выключен.
- Плагин не ломает ход при NO_ANSWER/ошибке/пустом ответе L2; fallback L3
  подтверждён живым ответом 391.
