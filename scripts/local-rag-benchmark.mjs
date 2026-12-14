/**
 * Бенчмарк локального RAG (задачи 034/037): FTS5 vs гибрид с локальной ONNX-моделью
 * `Xenova/multilingual-e5-small` на реальном корпусе.
 *
 * Одна команда: `node scripts/local-rag-benchmark.mjs --report docs/benchmark-local-rag.md`.
 * Prerequisites (чистый чекаут): явный DSH_MEMORY_ONNX_HOME с установленным
 * @xenova/transformers (не зависимость пакета) и заранее скачанные веса в
 * --cache (скачивание — `doctor --download`, не на пути хода). Кэш не входит
 * в npm-пакет.
 *
 * @module scripts/local-rag-benchmark
 */

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import {
  BENCH_QUESTIONS_FILE,
  BENCH_WORKSPACE,
  createBenchStore,
  loadBenchQuestions,
  runBenchmark,
  runBenchmarkAsync,
} from '../lib/benchmark.js'
import { DEFAULT_EXCLUDE, indexWorkspace } from '../lib/indexer.js'
import { backfillEmbeddings } from '../packages/dsh-memory-embeddings/lib/backfill.js'
import { createAsyncChannel } from '../packages/dsh-memory-embeddings/lib/channel.js'
import { DEFAULT_ONNX_MODEL, createLocalOnnxProvider } from '../packages/dsh-memory-embeddings/lib/providers/local-onnx.js'

const ROOT = resolve(import.meta.dirname, '..')

/** Разобрать аргументы. */
function parseArgs(argv) {
  const options = {
    workspace: ROOT,
    questions: resolve(ROOT, 'bench', 'questions', 'real.json'),
    cache: process.env.DSH_MEMORY_MODELS ?? '/tmp/dsh-memory-models',
    onnxHome: process.env.DSH_MEMORY_ONNX_HOME ?? '',
    report: resolve(ROOT, 'docs', 'benchmark-local-rag.md'),
    weight: 0.1,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (value === '--workspace') options.workspace = resolve(argv[++index])
    else if (value === '--questions') options.questions = resolve(argv[++index])
    else if (value === '--cache') options.cache = resolve(argv[++index])
    else if (value === '--onnx-home') options.onnxHome = resolve(argv[++index])
    else if (value === '--report') options.report = resolve(argv[++index])
    else if (value === '--weight') {
      // 083: вес векторного канала замеряется, а не зашит в 0.1.
      const weight = Number(argv[++index])
      if (!Number.isFinite(weight) || weight < 0 || weight > 1) throw new Error('--weight ожидает число 0..1')
      options.weight = weight
    } else if (value === '--help' || value === '-h') {
      console.log('node scripts/local-rag-benchmark.mjs [--workspace <путь>] [--questions <файл>] [--cache <каталог>] [--onnx-home <каталог>] [--report <файл>] [--weight <0..1>]')
      process.exit(0)
    } else throw new Error(`неизвестный аргумент ${value}`)
  }
  return options
}

/** Размер каталога в байтах. */
function directorySize(path) {
  let total = 0
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const file = join(path, entry.name)
    total += entry.isDirectory() ? directorySize(file) : statSync(file).size
  }
  return total
}

const percent = (value) => `${(value * 100).toFixed(1)}%`
const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} МБ`

/** Отрисовать отчёт. */
function renderReport({ fts, hybrid, cacheBytes, model, workspace, questionsFile, backfill, weight = 0.1 }) {
  const targetHit = hybrid.hitRate >= fts.hitRate
  const targetLatency = hybrid.latencyMsP95 <= 50
  return `# Локальный RAG: FTS5 vs ${model}

Отчёт задачи 034/037. Реальный корпус: \`${workspace}\`, 20 вопросов
(\`${questionsFile}\`), локальная модель
\`${model}\`: host не импортирует ONNX/натив, модель считается в дочернем процессе
из явного DSH_MEMORY_ONNX_HOME; вес векторного канала ${weight} (дефолт 0.1 выбран на
приёмке 034: 0.5 снижал hit-rate 85→80; 0.1 сохранял паритет), кэш ${megabytes(cacheBytes)}.
Векторов: ${backfill.embedded} (ошибок ${backfill.failed}). Веса заранее лежат в
кэше; на пути хода загрузка запрещена (только CLI/doctor), поэтому ход сразу
работает офлайн.

| Метрика | FTS5 | FTS5 + локальные векторы |
|---|---:|---:|
| hit-rate | ${percent(fts.hitRate)} | ${percent(hybrid.hitRate)} |
| Токенов «до» | ${fts.tokensBefore} | ${hybrid.tokensBefore} |
| Токенов «после» | ${fts.tokensAfter} | ${hybrid.tokensAfter} |
| Экономия токенов | ${percent(fts.tokenSavings)} | ${percent(hybrid.tokenSavings)} |
| Латентность, средняя | ${fts.latencyMsAvg.toFixed(2)} мс | ${hybrid.latencyMsAvg.toFixed(2)} мс |
| Латентность, p95 | ${fts.latencyMsP95.toFixed(2)} мс | ${hybrid.latencyMsP95.toFixed(2)} мс |
| Размер кэша модели | — | ${megabytes(cacheBytes)} |

## Решение

- **Качество:** hit-rate гибрида ${targetHit ? 'не ниже' : 'ниже'} FTS5
  (${percent(fts.hitRate)} → ${percent(hybrid.hitRate)});
  ${targetHit ? 'цель выполнена.' : 'цель не выполнена — локальная модель не даёт выигрыша на этом корпусе.'}
- **Латентность:** p95 ${hybrid.latencyMsP95.toFixed(2)} мс
  ${targetLatency ? '≤ 50 мс — цель выполнена.' : '> 50 мс — цель не выполнена; зафиксировано измеренное значение и решение: оставить локальный RAG опциональным/улучшать батчинг/кэш, пока p95 не уложится в 50 мс.'}
- **Дефолт:** локальный RAG включён по умолчанию (spec 004), но при недоступной
  модели/сети приложение откатывается на FTS5; облачные провайдеры — опция.
- Веса ~100 МБ скачиваются вне хода (CLI/doctor) в явный кэш; кэш не входит в
  npm-пакет, повторный запуск работает офлайн.
- На пути хода при отсутствии кэша/рантайма — warn и FTS5; crash/timeout дочернего процесса
  не роняет host.

## Чистый профиль

Smoke на symlink-профиле (node_modules/@vkozachek/dsh-memory и
dsh-memory-embeddings): resolveConfig({}) даёт enabled=true, provider=local-onnx,
model=Xenova/multilingual-e5-small; createProvider + embed на скачанном кэше
работает при DSH_MEMORY_NO_NETWORK=1, размерность 384. Полный профиль DSH в
этом окружении не запускался; проверены пакетные границы установки.

## Облако, NO_NETWORK и установка

- Дефолт опционального пакета — локальный RAG (enabled:true, provider:local-onnx,
  model:Xenova/multilingual-e5-small, cache_dir:~/.dsh/memory/models), но нужен
  явный DSH_MEMORY_ONNX_HOME с установленным @xenova/transformers; без него
  FTS5. Веса — только из кэша на пути хода.
- Облачные openai-compatible/ollama — опция; при DSH_MEMORY_NO_NETWORK=1
  скачивание и облачный egress запрещены, уже скачанная модель работает
  офлайн (тесты 032/033/037: child/preflight/refusal/cached/doctor).
- Если модель/рантайм/сеть недоступны, apply откатывается на FTS5 с
  предупреждением; ход не падает. Кэш модели не входит в npm-пакет,
  @xenova/transformers не является зависимостью пакета: только явный home.

## Калибровка веса (риск)

Вес 0.1 выбран на тех же 20 вопросах, на которых заявлен паритет: при 0.5
hit-rate был 85→80. Это **измеренное решение, но без holdout** — риск подгонки
под приёмочный набор; 0.1 не проверен на другом корпусе. Для 034 принято как
решение, калибровка на независимом наборе — открытый вопрос.

## Воспроизведение

Требования чистого чекаута: Node ≥ 22.13 и явный ONNX-рантайм в
DSH_MEMORY_ONNX_HOME (путь внутри app.asar/плагина отвергается); веса модели
должны быть заранее в --cache (скачивание на пути хода запрещено).

\`\`\`bash
npm install --prefix ~/dsh-onnx-runtime @xenova/transformers@2.17.2
DSH_MEMORY_ONNX_HOME=~/dsh-onnx-runtime node scripts/local-rag-benchmark.mjs --cache /tmp/dsh-memory-models --report docs/benchmark-local-rag.md
\`\`\`
`
}

/** Выполнить. */
async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.onnxHome === '') {
    throw new Error('нужен --onnx-home (DSH_MEMORY_ONNX_HOME) с установленным @xenova/transformers')
  }
  const questions = loadBenchQuestions(options.questions)
  const model = DEFAULT_ONNX_MODEL
  const provider = createLocalOnnxProvider({
    model,
    cache_dir: options.cache,
    home: options.onnxHome,
    allow_download: false,
    log: () => {},
  })
  const ftsBench = createBenchStore()
  const hybridBench = createBenchStore()
  try {
    const fts = runBenchmark({ store: ftsBench.store, workspace: options.workspace, questions, measureLatency: true })
    // Прогрев: загрузка/скачивание модели не должна попадать в латентность поиска.
    await provider.embed(['прогрев'])
    // 083: exclude заменяет дефолтные исключения, а не дополняет их — без
    // DEFAULT_EXCLUDE в корпус гибрида попадали worktrees/**, node_modules/** и
    // .git/** (тысячи лишних записей) и гибрид «проигрывал» FTS5 на ровном месте.
    indexWorkspace({ workspace: options.workspace, store: hybridBench.store, exclude: [...DEFAULT_EXCLUDE, 'bench/**', 'docs/benchmark-*.md'] })
    const backfill = await backfillEmbeddings({ store: hybridBench.store, provider, model, batch_size: 16 })
    const hybrid = await runBenchmarkAsync({
      store: hybridBench.store,
      workspace: options.workspace,
      questions,
      channels: [createAsyncChannel({ provider, model, weight: options.weight, batch_size: 16 })],
      measureLatency: true,
    })
    const cacheBytes = directorySize(options.cache)
    const report = renderReport({
      fts,
      hybrid,
      cacheBytes,
      model,
      workspace: options.workspace.startsWith(ROOT) ? (options.workspace.slice(ROOT.length + 1) || '.') : options.workspace,
      questionsFile: options.questions.startsWith(ROOT) ? options.questions.slice(ROOT.length + 1) : options.questions,
      backfill,
      weight: options.weight,
    })
    mkdirSync(dirname(options.report), { recursive: true })
    writeFileSync(options.report, report, 'utf8')
    console.log(`FTS5: hit-rate ${percent(fts.hitRate)}, savings ${percent(fts.tokenSavings)}, p95 ${fts.latencyMsP95.toFixed(2)} ms`)
    console.log(`hybrid: hit-rate ${percent(hybrid.hitRate)}, savings ${percent(hybrid.tokenSavings)}, p95 ${hybrid.latencyMsP95.toFixed(2)} ms`)
    console.log(`cache: ${megabytes(cacheBytes)}; отчёт: ${options.report}`)
  } finally {
    provider.close?.()
    ftsBench.dispose()
    hybridBench.dispose()
  }
}

await main()
