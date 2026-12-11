import { readZipDirectory } from '@docchat/shared';
import type * as HtmlParser2Module from 'htmlparser2';
import type * as MammothModule from 'mammoth';
import { IngestError, INGEST_MESSAGES } from './errors';
import { cleanText } from './text';
import type { Block, ParsedDocument, PlacedText, TableRow } from './types';

// Limits on the declared unpacked size, checked before anything is
// decompressed, so a small "zip bomb" can't exhaust the worker's memory.
const MAX_UNPACKED_BYTES = 100 * 1024 * 1024;
const MAX_DOCUMENT_XML_BYTES = 40 * 1024 * 1024;

type Mammoth = typeof MammothModule;
type HtmlParser2 = typeof HtmlParser2Module;
let modules: Promise<[Mammoth, HtmlParser2]> | null = null;
const loadModules = () => (modules ??= Promise.all([import('mammoth'), import('htmlparser2')]));

function checkUnpackedSize(bytes: Buffer): void {
  const entries = readZipDirectory(bytes);
  if (!entries) {
    throw new IngestError(INGEST_MESSAGES.unreadableDocx, 'docx_bad_zip');
  }
  const total = entries.reduce((sum, e) => sum + e.uncompressedSize, 0);
  const documentXml = entries.find((e) => e.name === 'word/document.xml')?.uncompressedSize ?? 0;
  if (total > MAX_UNPACKED_BYTES || documentXml > MAX_DOCUMENT_XML_BYTES) {
    throw new IngestError(INGEST_MESSAGES.docxTooLarge, 'docx_too_large');
  }
}

const plain = (text: string): PlacedText => ({ text, spans: [] });
const tidy = (text: string) => cleanText(text).replace(/\s+/g, ' ').trim();

/**
 * Word documents go through mammoth, which maps Word's heading styles to
 * h1-h6 and keeps tables. Its HTML is then read into blocks. Images are
 * skipped.
 */
export async function parseDocx(bytes: Buffer): Promise<ParsedDocument> {
  checkUnpackedSize(bytes);
  const [mammoth, { Parser }] = await loadModules();
  let html: string;
  try {
    // Its warnings can quote document content, so they are not logged.
    html = (await mammoth.convertToHtml({ buffer: bytes })).value;
  } catch {
    throw new IngestError(INGEST_MESSAGES.unreadableDocx, 'docx_convert');
  }

  const blocks: Block[] = [];
  // Text of the paragraph, heading or cell being read.
  let text: string | null = null;
  let heading = 0;
  let tableDepth = 0;
  let rows: Array<{ cells: string[]; header: boolean }> = [];
  let cellOpen = false;

  const flushText = () => {
    const value = tidy(text ?? '');
    text = null;
    if (!value) return;
    if (heading > 0) {
      blocks.push({ kind: 'heading', level: heading, ...plain(value), page: null });
    } else {
      blocks.push({ kind: 'paragraph', ...plain(value), page: null });
    }
  };

  const parser = new Parser(
    {
      onopentag(name) {
        if (name === 'table') {
          tableDepth++;
          if (tableDepth === 1) rows = [];
          return;
        }
        if (tableDepth > 0) {
          // Nested tables are read as text inside the outer cell.
          if (tableDepth === 1 && name === 'tr') rows.push({ cells: [], header: false });
          if (tableDepth === 1 && (name === 'td' || name === 'th')) {
            const row = rows.at(-1);
            row?.cells.push('');
            if (row && name === 'th') row.header = true;
            cellOpen = true;
          }
          if (cellOpen && (name === 'p' || name === 'br' || name === 'li')) {
            const row = rows.at(-1);
            if (row && row.cells.length > 0) row.cells[row.cells.length - 1] += ' ';
          }
          return;
        }
        const match = /^h([1-6])$/.exec(name);
        if (match) {
          flushText();
          heading = Number(match[1]);
          text = '';
        } else if (name === 'p' || name === 'li') {
          flushText();
          heading = 0;
          text = '';
        } else if (name === 'br' && text !== null) {
          text += ' ';
        }
      },
      ontext(value) {
        if (tableDepth > 0) {
          const row = rows.at(-1);
          if (cellOpen && row && row.cells.length > 0) row.cells[row.cells.length - 1] += value;
          return;
        }
        if (text !== null) text += value;
      },
      onclosetag(name) {
        if (name === 'table') {
          tableDepth--;
          if (tableDepth === 0) pushTable();
          return;
        }
        if (tableDepth > 0) {
          if (tableDepth === 1 && (name === 'td' || name === 'th')) cellOpen = false;
          return;
        }
        if (/^h[1-6]$/.test(name) || name === 'p' || name === 'li') {
          flushText();
          heading = 0;
        }
      },
    },
    { decodeEntities: true },
  );

  function pushTable() {
    const cleaned = rows
      .map((row) => ({ header: row.header, cells: row.cells.map(tidy) }))
      .filter((row) => row.cells.some(Boolean));
    const width = Math.max(0, ...cleaned.map((r) => r.cells.length));
    const toRow = (cells: string[]): TableRow => ({
      cells: Array.from({ length: width }, (_, i) => plain(cells[i] ?? '')),
      page: null,
    });
    const [first, ...rest] = cleaned;
    if (!first) return;
    // A row marked as a header in Word comes out as <th>; otherwise the
    // first row is the header.
    blocks.push({
      kind: 'table',
      header: toRow(first.cells),
      rows: rest.map((r) => toRow(r.cells)),
    });
  }

  parser.write(html);
  parser.end();
  flushText();

  if (blocks.length === 0) {
    throw new IngestError(INGEST_MESSAGES.noText, 'docx_no_text');
  }
  return { blocks, pageCount: null, ocrPages: [], locatorKind: 'section' };
}
