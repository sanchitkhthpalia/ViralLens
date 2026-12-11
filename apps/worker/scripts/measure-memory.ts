// Measures peak memory of one ingestion run (parse, OCR, chunk, embed) in a
// fresh process, so loading pdfjs, tesseract and the models counts too. No
// database.
//   npx tsx apps/worker/scripts/measure-memory.ts <file> [options]
//     --no-ocr             skip OCR
//     --dpi=150            OCR resolution
//     --no-embed           stop after chunking
//     --embedder-loaded    load the embedder before parsing, as in a worker
//                          that has already finished one job
//     --reranker-loaded    also load the reranker first, as in the api
//                          process with the worker running inside it
//   ... measure-memory.ts --search    api only: load the embedder, then the
//                                     reranker, and run a search's model work
// For numbers that match production, run the bundled build in the worker
// image under a memory limit (see README).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { MIME_TYPES } from '@docchat/shared';

const MB = 1024 * 1024;
const args = process.argv.slice(2);
const has = (flag: string) => args.includes(flag);
const file = args.find((a) => !a.startsWith('--'));
const dpiArg = args.find((a) => a.startsWith('--dpi='));
const ocrDpi = dpiArg ? Number(dpiArg.slice('--dpi='.length)) : 150;
const EMBEDDING_MODEL = process.env.EMBEDDING_MODEL ?? 'Xenova/bge-small-en-v1.5';
const RERANKER_MODEL = process.env.RERANKER_MODEL ?? 'Xenova/ms-marco-MiniLM-L-6-v2';

const peak = { rss: 0, heapUsed: 0, external: 0 };
const sample = () => {
  const m = process.memoryUsage();
  peak.rss = Math.max(peak.rss, m.rss);
  peak.heapUsed = Math.max(peak.heapUsed, m.heapUsed);
  peak.external = Math.max(peak.external, m.external);
};
const rssMb = () => Math.round(process.memoryUsage().rss / MB);
const baseline = rssMb();
const timer = setInterval(sample, 20);
const steps: Record<string, number> = { baseline };

const { createEmbedder, createReranker, passageText } = await import('@docchat/models');
// Overrides for comparing settings: EMBED_BATCH, RERANK_BATCH, MEMORY_ARENA=true,
// MODEL_THREADS.
const batch = (name: string) => (process.env[name] ? { batchSize: Number(process.env[name]) } : {});
const memoryArena = process.env.MEMORY_ARENA === 'true';
const threads = process.env.MODEL_THREADS ? Number(process.env.MODEL_THREADS) : undefined;
const embedder = createEmbedder({
  model: EMBEDDING_MODEL,
  memoryArena,
  ...(threads ? { threads } : {}),
  ...batch('EMBED_BATCH'),
});
const reranker = createReranker({
  model: RERANKER_MODEL,
  memoryArena,
  ...(threads ? { threads } : {}),
  ...batch('RERANK_BATCH'),
});
const started = Date.now();
let summary: Record<string, unknown>;

if (has('--search')) {
  await embedder.embedQuery('warm up');
  steps.embedderLoaded = rssMb();
  const passages = Array.from(
    { length: 30 },
    (_, i) =>
      `Section ${i}\n\n` +
      'The tenant pays the rent on the first day of each month by bank transfer. '.repeat(25),
  );
  await embedder.embedQuery('When is the rent due?');
  steps.afterQueryEmbedding = rssMb();
  await reranker.score('When is the rent due?', passages);
  steps.embedderAndRerankerAfterSearch = rssMb();
  summary = { mode: 'search', rerankedPassages: passages.length };
} else {
  if (!file) {
    throw new Error('usage: measure-memory.ts <file> [options] | --search');
  }
  if (has('--embedder-loaded') || has('--reranker-loaded')) {
    await embedder.embedQuery('warm up');
  }
  if (has('--reranker-loaded')) {
    await reranker.score('warm up', ['warm up']);
  }
  steps.modelsPreloaded = rssMb();
  const mime =
    path.extname(file) === '.pdf'
      ? MIME_TYPES.pdf
      : path.extname(file) === '.docx'
        ? MIME_TYPES.docx
        : MIME_TYPES.txt;
  const { runPipeline } = await import('../src/ingest/pipeline');
  const bytes = readFileSync(file);
  const result = await runPipeline(bytes, mime, {
    ocrEnabled: !has('--no-ocr'),
    ocrDpi,
    maxPages: 1000,
    maxOcrPages: 1000,
    chunk: { targetTokens: 400, maxTokens: 480, overlapTokens: 60 },
    onProgress: () => {
      sample();
      return Promise.resolve();
    },
  });
  sample();
  steps.peakDuringParse = Math.round(peak.rss / MB);
  steps.afterParse = rssMb();
  if (!has('--no-embed')) {
    // As the worker does: the OCR engine has stopped by now.
    for (let i = 0; i < result.chunks.length; i += 32) {
      await embedder.embedDocuments(result.chunks.slice(i, i + 32).map(passageText));
      sample();
    }
    steps.afterEmbed = rssMb();
  }
  summary = {
    file: path.basename(file),
    sizeMb: +(bytes.length / MB).toFixed(1),
    pages: result.pageCount,
    ocrPages: result.ocrPages.length,
    chunks: result.chunks.length,
  };
}
sample();
clearInterval(timer);

// What the kernel's memory limit counts (RSS undercounts page cache and
// overcounts shared pages). Only inside a container with cgroup v2.
let cgroupPeakMb: number | null = null;
try {
  cgroupPeakMb = Math.round(Number(readFileSync('/sys/fs/cgroup/memory.peak', 'utf8')) / MB);
} catch {
  // Not in a cgroup v2 container.
}

console.log(
  JSON.stringify({
    ...summary,
    seconds: +((Date.now() - started) / 1000).toFixed(1),
    cgroupPeakMb,
    peakRssMb: Math.round(peak.rss / MB),
    peakHeapMb: Math.round(peak.heapUsed / MB),
    peakExternalMb: Math.round(peak.external / MB),
    rssMbAt: steps,
  }),
);
process.exit(0);
