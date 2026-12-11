import { createRequire } from 'node:module';
import type * as PdfjsModule from 'pdfjs-dist/legacy/build/pdf.mjs';
import path from 'node:path';
import { withModelsUnloaded } from '@docchat/models';
import { IngestError, INGEST_MESSAGES } from './errors';
import { layoutPages, type RawItem, type RawPage } from './layout';
import { recognizePage, stopOcr } from './ocr';
import type { ParsedDocument, ProgressFn } from './types';

const require = createRequire(import.meta.url);

// A page with fewer extractable characters than this is treated as a scan.
const OCR_MIN_CHARS = 40;

type Pdfjs = typeof PdfjsModule;
let pdfjsPromise: Promise<Pdfjs> | null = null;
// The legacy build: the modern one needs Node 24 features.
const loadPdfjs = () => (pdfjsPromise ??= import('pdfjs-dist/legacy/build/pdf.mjs'));

function pdfjsAssets() {
  const root = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const dir = (name: string) => `${path.join(root, name)}${path.sep}`;
  return {
    cMapUrl: dir('cmaps'),
    standardFontDataUrl: dir('standard_fonts'),
    wasmUrl: dir('wasm'),
  };
}

export interface PdfOptions {
  ocrEnabled: boolean;
  /** Resolution scanned pages are rendered at for OCR. */
  ocrDpi: number;
  maxPages: number;
  maxOcrPages: number;
  onProgress: ProgressFn;
}

/**
 * Reads a PDF page by page. Pages with (almost) no text layer are rendered
 * and OCR'd after the first pass, once we know how many there are.
 */
export async function parsePdf(bytes: Buffer, options: PdfOptions): Promise<ParsedDocument> {
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({
    // pdfjs takes ownership of the array, so give it a copy.
    data: new Uint8Array(bytes),
    ...pdfjsAssets(),
    // pdfjs 6 never compiles document fonts to code (no eval), which closed
    // the font-based code execution bug of older versions.
    disableFontFace: true,
    useSystemFonts: false,
    enableXfa: false,
    verbosity: 0,
  });
  try {
    let doc: Awaited<typeof task.promise>;
    try {
      doc = await task.promise;
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'PasswordException') {
        throw new IngestError(INGEST_MESSAGES.passwordProtected, 'pdf_password');
      }
      throw new IngestError(INGEST_MESSAGES.unreadablePdf, `pdf_open_${name || 'error'}`);
    }

    const total = doc.numPages;
    if (total > options.maxPages) {
      throw new IngestError(
        INGEST_MESSAGES.tooManyPages(total, options.maxPages),
        'pdf_too_many_pages',
      );
    }

    const pages: RawPage[] = [];
    const scanned: number[] = [];
    for (let n = 1; n <= total; n++) {
      const page = await doc.getPage(n);
      const viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      const items: RawItem[] = [];
      let chars = 0;
      for (const item of content.items) {
        if (!('str' in item)) {
          continue;
        }
        const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = item.transform as number[];
        const fontSize = Math.hypot(c, d) || Math.hypot(a, b);
        // Handles page rotation and crop box offsets: top-left origin, points.
        const [x, baseline] = viewport.convertToViewportPoint(e, f) as [number, number];
        items.push({ str: item.str, x, w: item.width, baseline, fontSize });
        chars += item.str.replace(/\s/g, '').length;
      }
      pages.push({ page: n, width: viewport.width, height: viewport.height, items, ocr: false });
      if (chars < OCR_MIN_CHARS) {
        scanned.push(n);
      }
      page.cleanup();
      await options.onProgress({ stage: 'reading', pagesDone: n, pagesTotal: total });
    }

    const ocrPages: number[] = [];
    if (scanned.length > 0 && options.ocrEnabled) {
      if (scanned.length > options.maxOcrPages) {
        throw new IngestError(
          INGEST_MESSAGES.tooManyScannedPages(scanned.length, options.maxOcrPages),
          'pdf_too_many_scanned_pages',
        );
      }
      // The embedder and reranker are unloaded first and can't load again
      // until OCR has stopped: together they don't fit in 512 MB.
      await withModelsUnloaded(async () => {
        const { createCanvas } = await import('@napi-rs/canvas');
        const scale = options.ocrDpi / 72;
        try {
          for (const [i, n] of scanned.entries()) {
            const page = await doc.getPage(n);
            const viewport = page.getViewport({ scale });
            const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
            const context = canvas.getContext('2d');
            context.fillStyle = '#ffffff';
            context.fillRect(0, 0, canvas.width, canvas.height);
            await page.render({ canvas, canvasContext: context, viewport }).promise;
            const png = await canvas.encode('png');
            page.cleanup();
            const target = pages[n - 1];
            if (target) {
              target.items = await recognizePage(png, scale);
              target.ocr = true;
            }
            ocrPages.push(n);
            await options.onProgress({
              stage: 'recognizing text',
              pagesDone: i + 1,
              pagesTotal: scanned.length,
            });
          }
        } finally {
          // tesseract holds about 270 MB while loaded. Scans are rare, so give
          // it back after each document instead of keeping it for the next.
          await stopOcr();
        }
      });
    }

    const blocks = layoutPages(pages);
    if (blocks.length === 0) {
      const allScanned = scanned.length === total;
      throw new IngestError(
        allScanned && !options.ocrEnabled
          ? INGEST_MESSAGES.scannedOcrDisabled
          : INGEST_MESSAGES.noText,
        'pdf_no_text',
      );
    }
    return { blocks, pageCount: total, ocrPages, locatorKind: 'page' };
  } finally {
    await task.destroy();
  }
}
