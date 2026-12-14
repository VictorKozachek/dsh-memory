#!/usr/bin/env node
/**
 * 087: baseline локальной L2 на том же held-out, что и LoRA-1.5B — Ollama
 * qwen2.5:0.5b (085) с теми же промптами (кандидат + вопрос).
 *
 *   node scripts/l2-lora-ollama-baseline.mjs --eval /tmp/087-data/eval.jsonl \
 *     [--model qwen2.5:0.5b] [--url http://127.0.0.1:11434] [--out /tmp/087-ollama.json]
 *
 * Сеть — только localhost (Ollama). Сервер не трогаем.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'

import { gradeAnswer, parseL2Reply, summarize } from './l2-lora-dataset.mjs'

function parseArgs(argv) {
  const options = { eval: '', model: 'qwen2.5:0.5b', url: process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434', out: '', timeoutMs: 60_000 }
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--eval') options.eval = argv[++index]
    else if (argv[index] === '--model') options.model = argv[++index]
    else if (argv[index] === '--url') options.url = argv[++index]
    else if (argv[index] === '--out') options.out = argv[++index]
    else if (argv[index] === '--timeout-ms') options.timeoutMs = Number(argv[++index])
    else throw new Error(`неизвестный аргумент ${argv[index]}`)
  }
  if (options.eval === '') throw new Error('нужен --eval <eval.jsonl>')
  return options
}

function percentile(values, p) {
  if (values.length === 0) return null
  const ordered = [...values].sort((left, right) => left - right)
  return Number(ordered[Math.max(0, Math.min(ordered.length - 1, Math.round((p / 100) * (ordered.length - 1))))].toFixed(1))
}

async function ask(url, model, prompt, timeoutMs) {
  const response = await fetch(`${url.replace(/\/$/u, '')}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream: false, options: { temperature: 0, num_predict: 96 }, messages: [{ role: 'user', content: prompt }] }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`ollama HTTP ${response.status}`)
  const payload = await response.json()
  return String(payload?.message?.content ?? '').trim()
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const examples = readFileSync(options.eval, 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
  const rows = []
  const latencies = []
  for (const example of examples) {
    const started = performance.now()
    let raw = ''
    let error = null
    try {
      raw = await ask(options.url, options.model, example.prompt, options.timeoutMs)
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure)
    }
    latencies.push(performance.now() - started)
    const parsed = parseL2Reply(raw)
    rows.push({ example, raw, parsed, grade: error === null ? gradeAnswer(example, parsed) : 'invalid', error })
  }
  const errors = rows.filter((row) => row.error !== null).length
  if (errors === rows.length) throw new Error(`Ollama недоступна: ${rows[0]?.error ?? 'unknown'}`)
  const metrics = summarize(rows)
  const report = {
    model: options.model,
    source: options.eval,
    total: rows.length,
    errors,
    ...metrics,
    latencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95), mean: Number((latencies.reduce((sum, value) => sum + value, 0) / latencies.length).toFixed(1)) },
  }
  if (options.out !== '') writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log(JSON.stringify(report, null, 2))
}

await main()
