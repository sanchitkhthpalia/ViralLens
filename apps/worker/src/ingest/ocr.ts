import { createRequire } from 'node:module';
import type Tesseract from 'tesseract.js';
import type { RawItem } from './layout';

const require = createRequire(import.meta.url);

// Words below this confidence are usually specks or stray marks.
const MIN_WORD_CONFIDENCE = 20;

let workerPromise: Promise<Tesseract.Worker> | null = null;

/**
 * One tesseract.js worker, created on first use and stopped by the PDF
 * reader after each document that needed it (stopOcr). The English
 * model comes from the @tesseract.js-data/eng package, installed with the
 * app: nothing is downloaded at runtime and no image leaves the server.
 */
function getWorker(): Promise<Tesseract.Worker> {
  workerPromise ??= (async () => {
    const tesseract = (await import('tesseract.js')).default;
    const eng = require('@tesseract.js-data/eng') as { langPath: string; gzip: boolean };
    return tesseract.createWorker('eng', tesseract.OEM.LSTM_ONLY, {
      langPath: eng.langPath,
      gzip: eng.gzip,
      // Read the model from langPath every time; never write a cache file.
      cacheMethod: 'none',
    });
  })();
  return workerPromise;
}

/**
 * Recognises the words on a rendered page. `scale` is pixels per PDF point,
 * so the result is in the same coordinates as pdfjs text items.
 */
export async function recognizePage(png: Buffer, scale: number): Promise<RawItem[]> {
  const worker = await getWorker();
  const { data } = await worker.recognize(png, {}, { blocks: true, text: false });
  const items: RawItem[] = [];
  for (const block of data.blocks ?? []) {
    for (const paragraph of block.paragraphs) {
      for (const line of paragraph.lines) {
        // One size and baseline per line, so a line's words stay together.
        // rowHeight includes ascenders and descenders, about 1.2 font sizes.
        const rowHeight = line.rowAttributes?.rowHeight || line.bbox.y1 - line.bbox.y0;
        const fontSize = rowHeight / 1.2 / scale;
        const baseline = line.baseline
          ? (line.baseline.y0 + line.baseline.y1) / 2 / scale
          : line.bbox.y1 / scale - fontSize * 0.2;
        for (const word of line.words) {
          if (word.confidence < MIN_WORD_CONFIDENCE || !word.text.trim()) {
            continue;
          }
          items.push({
            str: word.text,
            x: word.bbox.x0 / scale,
            w: (word.bbox.x1 - word.bbox.x0) / scale,
            baseline,
            fontSize,
          });
        }
      }
    }
  }
  return items;
}

/** For tests and shutdown. */
export async function stopOcr(): Promise<void> {
  const pending = workerPromise;
  workerPromise = null;
  if (pending) {
    await (await pending).terminate();
  }
}
