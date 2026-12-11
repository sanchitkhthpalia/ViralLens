// Measures peak memory of one ingestion run (parse, OCR, chunk) in a fresh
// process, so loading pdfjs and tesseract counts too. No database.
//   npx tsx apps/worker/scripts/measure-memory.ts <file> [--no-ocr] [--dpi=150]
// Run it in the worker build image with `docker run --memory=512m` to see
// whether it fits the free host.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { MIME_TYPES } from '@docchat/shared';

const MB = 1024 * 1024;
const file = process.argv[2];
if (!file) {
  throw new Error('usage: measure-memory.ts <file> [--no-ocr] [--dpi=150]');
}
const ocrEnabled = !process.argv.includes('--no-ocr');
const dpiArg = process.argv.find((a) => a.startsWith('--dpi='));
const ocrDpi = dpiArg ? Number(dpiArg.slice('--dpi='.length)) : 150;
const mime =
  path.extname(file) === '.pdf'
    ? MIME_TYPES.pdf
    : path.extname(file) === '.docx'
      ? MIME_TYPES.docx
      : MIME_TYPES.txt;

const peak = { rss: 0, heapUsed: 0, external: 0 };
const sample = () => {
  const m = process.memoryUsage();
  peak.rss = Math.max(peak.rss, m.rss);
  peak.heapUsed = Math.max(peak.heapUsed, m.heapUsed);
  peak.external = Math.max(peak.external, m.external);
};
const baseline = process.memoryUsage().rss;
const timer = setInterval(sample, 20);

const { runPipeline } = await import('../src/ingest/pipeline');
const { stopOcr } = await import('../src/ingest/ocr');
const bytes = readFileSync(file);
const started = Date.now();
const result = await runPipeline(bytes, mime, {
  ocrEnabled,
  ocrDpi,
  maxPages: 1000,
  maxOcrPages: 1000,
  chunk: { targetTokens: 400, maxTokens: 480, overlapTokens: 60 },
  onProgress: () => {
    sample();
    return Promise.resolve();
  },
});
const ms = Date.now() - started;
sample();
clearInterval(timer);
await stopOcr();

console.log(
  JSON.stringify({
    file: path.basename(file),
    sizeMb: +(bytes.length / MB).toFixed(1),
    pages: result.pageCount,
    ocrPages: result.ocrPages.length,
    chunks: result.chunks.length,
    seconds: +(ms / 1000).toFixed(1),
    baselineRssMb: Math.round(baseline / MB),
    peakRssMb: Math.round(peak.rss / MB),
    peakHeapMb: Math.round(peak.heapUsed / MB),
    peakExternalMb: Math.round(peak.external / MB),
  }),
);
