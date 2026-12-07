# L2 live test 051 — 2026-12-07

Вопрос: «сколько будет 17 × 23?» (сценарий live-test-scenario).

## Что видели

- `L2-attempt`: `reason=no-answer`, `parsed_status=NO_ANSWER`, latency ≈3 мс.
- `L2-debug`: `llm_found=true`, `has_stream=true`, `provider_created=true`,
  `chunk_count=0`, `text_len=0`, `finish=[]`, `error=null`.
- L3 ответил корректно: **391**; ход не упал.
- `injected_tokens` на L1-ходе — 67; L2-инъекции нет.

## Вывод

L2-провайдер создан, `llm.stream` вернул async iterable, но поток не дал ни
одного чанка, ни `finish`, ни ошибки. Это не падение плагина: fallback на L3
сработал, ответ получен. Причина пустого потока — внешняя/неопределённая
(сервис/провайдер/модель `deepseek-official`/`deepseek-flash` или форма вызова),
в коде плагина нет основания чинить вслепую без ответа провайдера.

Диагностика `L2-debug` теперь в `main` (051b, `62c8888`, merge `3931665`) и
позволяет отличить:
- `no-llm` — нет сервиса;
- `provider-error` — ошибка/исключение;
- `chunk_count=0, finish=[]` — пустой поток (этот случай);
- `NO_ANSWER` — модель явно отказалась.

Fallback: L3 (host AgentLoop) — подтверждён live-ответом 391.

## Что дальше

- Если нужен именно L2-ответ, проверить у провайдера доступность
  `deepseek-official/deepseek-flash` и форму `llm.stream` (сообщения/опции).
- Плагин уже не ломает ход при пустом L2; карточка 051 закрывается диагностикой
  и fallback, без выдуманного «фикса».
