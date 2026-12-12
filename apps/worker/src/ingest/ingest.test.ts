import { readFileSync } from 'node:fs';
import path from 'node:path';
import { registerModel, useModels } from '@docchat/models';
import { MIME_TYPES } from '@docchat/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { chunkDocument, type ChunkDraft, type ChunkOptions } from './chunker';
import { parseDocx } from './docx';
import { IngestError, INGEST_MESSAGES } from './errors';
import { layoutPages, type RawItem, type RawPage } from './layout';
import { stopOcr } from './ocr';
import { parsePdf, type PdfOptions } from './pdf';
import { runPipeline } from './pipeline';
import { cleanText, estimateTokens, sentenceRanges } from './text';
import { parseTxt } from './txt';
import type { Block, ParsedDocument } from './types';

const fixture = (name: string) =>
  readFileSync(path.join(import.meta.dirname, '../../test/fixtures', name));

const CHUNK: ChunkOptions = { targetTokens: 400, maxTokens: 480, overlapTokens: 60 };
const pdfOptions = (overrides: Partial<PdfOptions> = {}): PdfOptions => ({
  ocrEnabled: true,
  ocrDpi: 150,
  maxPages: 300,
  maxOcrPages: 30,
  onProgress: () => Promise.resolve(),
  ...overrides,
});

const HEADER_LINE = '| Month | Due date | Amount (EUR) | Status |';
const tableChunks = (chunks: ChunkDraft[]) => chunks.filter((c) => c.contentType === 'table');
/** Data rows of table chunks: every markdown line after the header and rule. */
const dataRows = (chunks: ChunkDraft[]) =>
  tableChunks(chunks).flatMap((c) =>
    c.content
      .split('\n')
      .filter((l) => l.startsWith('|'))
      .slice(2),
  );

afterAll(async () => {
  await stopOcr();
});

/** The longest run of whole sentences that ends prev and starts curr. */
function carried(prev: string, curr: string): string {
  for (const [start] of sentenceRanges(prev)) {
    const tail = prev.slice(start);
    if (curr.startsWith(tail)) return tail;
  }
  return '';
}

/**
 * The next chunk starts with the previous chunk's last sentences, up to the
 * overlap budget; nothing is carried when the last sentence alone is over it.
 */
function expectOverlap(prev: string, curr: string, overlapTokens: number): void {
  const ranges = sentenceRanges(prev);
  const [lastStart, lastEnd] = ranges.at(-1) ?? [0, 0];
  const tail = carried(prev, curr);
  if (estimateTokens(prev.slice(lastStart, lastEnd)) <= overlapTokens) {
    expect(tail.length).toBeGreaterThan(0);
    expect(estimateTokens(tail)).toBeLessThanOrEqual(overlapTokens);
  } else {
    expect(tail).toBe('');
  }
}

describe('PDF with a table across a page break (report.pdf)', () => {
  it('keeps structure, pages and the table as one logical table', async () => {
    const parsed = await parsePdf(fixture('report.pdf'), pdfOptions());
    expect(parsed.pageCount).toBe(2);
    expect(parsed.ocrPages).toEqual([]);
    const chunks = chunkDocument(parsed, CHUNK);

    // Headings become paths; the footer "Page N" is gone.
    expect(chunks.map((c) => c.headingPath.at(-1))).toEqual([
      '1. Overview',
      '2. Rent schedule',
      '2. Rent schedule',
      '2. Rent schedule',
      '3. Condition of the property',
      '4. Notes',
    ]);
    expect(chunks.every((c) => c.headingPath[0] === 'Tenancy Report')).toBe(true);
    expect(chunks.some((c) => /Page \d/.test(c.content))).toBe(false);

    // Every one of the 45 payment rows appears exactly once, in order; the
    // header repeated at the top of page 2 is not a data row.
    const rows = dataRows(chunks);
    expect(rows).toHaveLength(45);
    expect(rows[0]).toBe('| January 2024 | 2024-01-01 | 1200.00 | Paid |');
    expect(rows.at(-1)).toBe('| September 2027 | 2027-09-01 | 1308.00 | Paid |');
    expect(rows.some((r) => r.includes('Month'))).toBe(false);

    // Each table piece repeats the header row; the piece crossing the page
    // break covers pages 1 to 2.
    for (const chunk of tableChunks(chunks)) {
      expect(chunk.content.split('\n').slice(0, 2)).toEqual([
        HEADER_LINE,
        '| --- | --- | --- | --- |',
      ]);
    }
    expect(tableChunks(chunks).map((c) => [c.pageStart, c.pageEnd])).toEqual([
      [1, 1],
      [1, 2],
    ]);
    expect(chunks.at(-1)).toMatchObject({
      pageStart: 2,
      pageEnd: 2,
      locator: { kind: 'page', pageStart: 2, pageEnd: 2 },
    });
  });

  it('maps chunk characters to boxes on the right page', async () => {
    const chunks = chunkDocument(await parsePdf(fixture('report.pdf'), pdfOptions()), CHUNK);
    for (const chunk of chunks) {
      expect(chunk.boxMap?.length).toBeGreaterThan(0);
      for (const [start, end, page, x, y, w, h] of chunk.boxMap ?? []) {
        expect(end).toBeGreaterThan(start);
        expect(end).toBeLessThanOrEqual(chunk.content.length);
        expect(page).toBeGreaterThanOrEqual(chunk.pageStart ?? 0);
        expect(page).toBeLessThanOrEqual(chunk.pageEnd ?? 0);
        for (const v of [x, y, w, h]) {
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThanOrEqual(1);
        }
      }
    }
    // The quote "Smoke alarms were tested" maps to boxes on page 2, near the
    // top half where that paragraph is printed.
    const chunk = chunks.find((c) => c.content.includes('Smoke alarms were'));
    const at = chunk?.content.indexOf('Smoke alarms were') ?? -1;
    const boxes = (chunk?.boxMap ?? []).filter(([s, e]) => e > at && s < at + 17);
    expect(boxes.length).toBeGreaterThan(0);
    expect(boxes.every(([, , page, , y]) => page === 2 && y < 0.5)).toBe(true);
  });

  it('never splits mid-sentence, overlaps within a section and repeats headers when chunks are small', async () => {
    const parsed = await parsePdf(fixture('report.pdf'), pdfOptions());
    const small: ChunkOptions = { targetTokens: 40, maxTokens: 60, overlapTokens: 20 };
    const chunks = chunkDocument(parsed, small);
    const text = chunks.filter((c) => c.contentType === 'text');
    for (const chunk of text) {
      expect(chunk.content.trimEnd()).toMatch(/[.!?]$/);
      expect(chunk.tokenCount).toBeLessThanOrEqual(small.maxTokens);
    }
    // Consecutive chunks of one section share a sentence; across a heading they don't.
    for (let i = 1; i < text.length; i++) {
      const prev = text[i - 1];
      const curr = text[i];
      if (!prev || !curr) continue;
      const sameSection = prev.headingPath.join('/') === curr.headingPath.join('/');
      if (sameSection && !curr.content.startsWith(curr.headingPath.at(-1) ?? '\u0000')) {
        expectOverlap(prev.content, curr.content, small.overlapTokens);
      } else {
        expect(carried(prev.content, curr.content)).toBe('');
      }
    }
    // The table is split into many pieces, each with the header row, and no row is lost or repeated.
    expect(tableChunks(chunks).length).toBeGreaterThan(5);
    expect(tableChunks(chunks).every((c) => c.content.startsWith(HEADER_LINE))).toBe(true);
    expect(dataRows(chunks)).toHaveLength(45);
  });

  it('keeps every chunk within the token limit by default', async () => {
    const chunks = chunkDocument(await parsePdf(fixture('report.pdf'), pdfOptions()), CHUNK);
    expect(chunks.every((c) => c.tokenCount <= CHUNK.maxTokens)).toBe(true);
  });

  it('refuses a PDF over the page limit', async () => {
    await expect(
      parsePdf(fixture('report.pdf'), pdfOptions({ maxPages: 1 })),
    ).rejects.toMatchObject({
      userMessage: INGEST_MESSAGES.tooManyPages(2, 1),
    });
  });
});

describe('PDF with a scanned page (scanned.pdf)', () => {
  it('unloads the local models before OCR and keeps them out until it ends', async () => {
    const events: string[] = [];
    const unregister = registerModel(() => {
      events.push('models unloaded');
      return Promise.resolve();
    });
    try {
      await parsePdf(
        fixture('scanned.pdf'),
        pdfOptions({
          onProgress: async ({ stage }) => {
            if (stage !== 'recognizing text') return;
            events.push('ocr page');
            // A model call made during OCR runs only after OCR has finished.
            void useModels(() => {
              events.push('model call');
              return Promise.resolve();
            });
            await Promise.resolve();
          },
        }),
      );
      await useModels(() => Promise.resolve());
      expect(events).toEqual(['models unloaded', 'ocr page', 'model call']);
    } finally {
      unregister();
    }
  }, 60_000);

  it(
    'OCRs the image-only page and keeps its page number and boxes',
    { timeout: 60_000 },
    async () => {
      const parsed = await parsePdf(fixture('scanned.pdf'), pdfOptions());
      expect(parsed.ocrPages).toEqual([2]);
      const chunks = chunkDocument(parsed, CHUNK);
      const scanned = chunks.find((c) => c.content.includes('boiler'));
      expect(scanned?.content.replace(/\s+/g, ' ')).toContain(
        'The boiler was replaced on 14 May 2026.',
      );
      expect(scanned?.content).toContain(
        'The garden fence on the north side needs repair before winter.',
      );
      expect(scanned).toMatchObject({
        pageStart: 2,
        pageEnd: 2,
        headingPath: ['Inspection Summary', 'Inspection Notes'],
      });
      expect(scanned?.boxMap?.every(([, , page]) => page === 2)).toBe(true);
      // The text page is untouched.
      expect(chunks[0]).toMatchObject({ pageStart: 1, headingPath: ['Inspection Summary'] });
    },
  );

  it('skips scanned pages when OCR is off', async () => {
    const parsed = await parsePdf(fixture('scanned.pdf'), pdfOptions({ ocrEnabled: false }));
    expect(parsed.ocrPages).toEqual([]);
    const chunks = chunkDocument(parsed, CHUNK);
    expect(chunks.some((c) => c.content.includes('boiler'))).toBe(false);
    expect(chunks.every((c) => c.pageEnd === 1)).toBe(true);
  });

  it('refuses more scanned pages than the OCR limit', async () => {
    await expect(
      parsePdf(fixture('scanned.pdf'), pdfOptions({ maxOcrPages: 0 })),
    ).rejects.toMatchObject({
      userMessage: INGEST_MESSAGES.tooManyScannedPages(1, 0),
    });
  });
});

describe('unreadable PDFs', () => {
  it('asks for the password to be removed from a protected PDF', async () => {
    await expect(parsePdf(fixture('protected.pdf'), pdfOptions())).rejects.toMatchObject({
      userMessage: INGEST_MESSAGES.passwordProtected,
    });
  });

  it('reports a damaged PDF without parser details', async () => {
    const broken = Buffer.from('%PDF-1.7\nthis is not really a pdf\n');
    const error: unknown = await parsePdf(broken, pdfOptions()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IngestError);
    expect((error as IngestError).userMessage).toBe(INGEST_MESSAGES.unreadablePdf);
  });
});

describe('DOCX (lease.docx)', () => {
  it('uses section and paragraph locators, keeps headings and the table header', async () => {
    const chunks = chunkDocument(await parseDocx(fixture('lease.docx')), CHUNK);
    expect(chunks.map((c) => [c.headingPath.at(-1), c.contentType, c.locator])).toEqual([
      [
        '1. Parties',
        'text',
        { kind: 'section', section: '1. Parties', paragraphStart: 1, paragraphEnd: 2 },
      ],
      [
        '2. Rent',
        'text',
        { kind: 'section', section: '2. Rent', paragraphStart: 1, paragraphEnd: 1 },
      ],
      [
        '2.1 Increases',
        'text',
        { kind: 'section', section: '2.1 Increases', paragraphStart: 1, paragraphEnd: 1 },
      ],
      [
        '3. Charges',
        'table',
        { kind: 'section', section: '3. Charges', paragraphStart: 1, paragraphEnd: 1 },
      ],
      [
        '4. Ending the tenancy',
        'text',
        { kind: 'section', section: '4. Ending the tenancy', paragraphStart: 1, paragraphEnd: 3 },
      ],
    ]);
    expect(chunks[2]?.headingPath).toEqual([
      'Residential Lease Agreement',
      '2. Rent',
      '2.1 Increases',
    ]);
    expect(chunks.every((c) => c.pageStart === null && c.boxMap === null)).toBe(true);
    const table = chunks[3]?.content.split('\n') ?? [];
    expect(table).toEqual([
      '3. Charges',
      '',
      '| Item | Paid by | Monthly cost (EUR) |',
      '| --- | --- | --- |',
      '| Water | Tenant | 35.00 |',
      '| Heating | Tenant | 80.00 |',
      '| Building insurance | Landlord | 22.50 |',
      '| Council tax | Tenant | 110.00 |',
    ]);
  });

  it('refuses a DOCX that claims to unpack to a huge size, before unpacking it', async () => {
    const bytes = Buffer.from(fixture('lease.docx'));
    // Rewrite word/document.xml's declared size in the central directory.
    const name = Buffer.from('word/document.xml');
    for (
      let pos = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
      pos >= 0;
      pos = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), pos + 4)
    ) {
      const nameLength = bytes.readUInt16LE(pos + 28);
      if (bytes.subarray(pos + 46, pos + 46 + nameLength).equals(name)) {
        bytes.writeUInt32LE(2_000_000_000, pos + 24);
      }
    }
    await expect(parseDocx(bytes)).rejects.toMatchObject({
      userMessage: INGEST_MESSAGES.docxTooLarge,
    });
  });
});

describe('TXT', () => {
  const sample = [
    '# House rules',
    '',
    'Quiet hours are from 10 pm',
    'to 7 am on weekdays.',
    '',
    'WASTE AND RECYCLING',
    '',
    '- Glass goes in the green bin.',
    '- Paper goes in the blue bin.',
    '',
    '| Bin | Day |',
    '| --- | --- |',
    '| Green | Monday |',
    '| Blue | Thursday |',
  ].join('\r\n');

  it('reads headings, wrapped lines, lists and pipe tables', () => {
    const chunks = chunkDocument(parseTxt(Buffer.from(`\uFEFF${sample}`)), CHUNK);
    expect(chunks.map((c) => c.content)).toEqual([
      'House rules\n\nQuiet hours are from 10 pm to 7 am on weekdays.',
      'WASTE AND RECYCLING\n\nGlass goes in the green bin.'.replace('Glass', '- Glass') +
        '\n\n- Paper goes in the blue bin.',
      '| Bin | Day |\n| --- | --- |\n| Green | Monday |\n| Blue | Thursday |',
    ]);
    expect(chunks[1]?.locator).toEqual({
      kind: 'section',
      section: 'WASTE AND RECYCLING',
      paragraphStart: 1,
      paragraphEnd: 2,
    });
    expect(chunks[2]?.locator).toEqual({
      kind: 'section',
      section: 'WASTE AND RECYCLING',
      paragraphStart: 3,
      paragraphEnd: 3,
    });
  });

  it('splits a long section into overlapping chunks under the limit', () => {
    const sentences = Array.from(
      { length: 200 },
      (_, i) => `Clause ${i + 1} sets out a separate obligation of the tenant.`,
    );
    const chunks = chunkDocument(parseTxt(Buffer.from(sentences.join(' '))), CHUNK);
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.every((c) => c.tokenCount <= CHUNK.maxTokens)).toBe(true);
    for (let i = 1; i < chunks.length; i++) {
      expectOverlap(chunks[i - 1]?.content ?? '', chunks[i]?.content ?? '', CHUNK.overlapTokens);
    }
  });
});

describe('layout of positioned text', () => {
  const item = (str: string, x: number, baseline: number, fontSize = 10): RawItem => ({
    str,
    x,
    w: str.length * fontSize * 0.5,
    baseline,
    fontSize,
  });
  const page = (n: number, items: RawItem[]): RawPage => ({
    page: n,
    width: 600,
    height: 800,
    items,
    ocr: false,
  });

  it('joins words split by a hyphen at a line end', () => {
    const blocks = layoutPages([
      page(1, [item('The deposit is pro-', 72, 100), item('tected by a scheme.', 72, 112)]),
    ]);
    expect(blocks).toMatchObject([
      { kind: 'paragraph', text: 'The deposit is protected by a scheme.' },
    ]);
  });

  it('drops a running header repeated on most pages', () => {
    const pages = [1, 2, 3].map((n) =>
      page(n, [
        item('Northwind Property Ltd - Confidential', 72, 30),
        item(`Body text of page ${n}.`, 72, 200),
      ]),
    );
    const texts = layoutPages(pages).map((b) => (b.kind === 'table' ? '' : b.text));
    expect(texts).toEqual(['Body text of page 1.', 'Body text of page 2.', 'Body text of page 3.']);
  });

  it('drops table-of-contents entries but keeps sentences that end in a number', () => {
    const blocks = layoutPages([
      page(1, [
        item('Contents', 72, 80, 14),
        item('1. Introduction', 72, 110),
        item('. . . . . . . . . . . 1', 300, 110),
        item('2.3 Authenticators ......................... 14', 72, 124),
        item('Preface ........ iv', 72, 138),
        item('The fee rose by 12.5 percent in 2024.', 72, 200),
        item('See section 4.2... and note 3', 72, 214),
      ]),
    ]);
    const text = blocks.map((b) => (b.kind === 'table' ? '' : b.text)).join('\n');
    expect(text).not.toMatch(/Introduction|Authenticators|Preface/);
    expect(text).toContain('The fee rose by 12.5 percent in 2024.');
    expect(text).toContain('See section 4.2... and note 3');
  });

  it('reads two columns of prose column by column instead of as a table', () => {
    const left = [
      'The left column starts the article and keeps going for a while longer.',
      'It continues on this second line of the left column text here.',
    ];
    const right = [
      'The right column carries on the article after the left one ends.',
      'Its second line also belongs to the right column of this page.',
    ];
    const items = [0, 1].flatMap((i) => [
      item(left[i] ?? '', 40, 100 + i * 12, 5),
      item(right[i] ?? '', 320, 100 + i * 12, 5),
    ]);
    const blocks = layoutPages([page(1, items)]);
    expect(blocks.every((b) => b.kind !== 'table')).toBe(true);
    const text = blocks.map((b) => (b.kind === 'table' ? '' : b.text)).join(' ');
    expect(text.indexOf('second line of the left')).toBeLessThan(text.indexOf('The right column'));
  });
});

describe('pipeline', () => {
  it('routes by the stored type and reports progress', async () => {
    const stages: string[] = [];
    const result = await runPipeline(fixture('report.pdf'), MIME_TYPES.pdf, {
      ocrEnabled: false,
      ocrDpi: 150,
      maxPages: 300,
      maxOcrPages: 30,
      chunk: CHUNK,
      onProgress: ({ stage, pagesDone, pagesTotal }) => {
        stages.push(`${stage} ${pagesDone}/${pagesTotal}`);
        return Promise.resolve();
      },
    });
    expect(result.pageCount).toBe(2);
    expect(stages).toEqual(['reading 1/2', 'reading 2/2', 'chunking 2/2']);
  });
});

describe('text helpers', () => {
  it('removes NUL and other control characters but keeps newlines and tabs', () => {
    expect(cleanText('a\u0000b\u0007c\td\ne')).toBe('abc\td\ne');
  });

  it('estimates WordPiece tokens on the high side', () => {
    expect(estimateTokens('The rent is 1,200 EUR.')).toBeGreaterThanOrEqual(7);
    expect(estimateTokens('')).toBe(0);
  });
});

describe('table captions', () => {
  const text = (t: string) => ({ text: t, spans: [] });
  const para = (t: string, page: number | null = 6) => ({
    kind: 'paragraph' as const,
    page,
    ...text(t),
  });
  const row = (cells: string[], page: number | null = 6) => ({ cells: cells.map(text), page });
  const doc = (blocks: Block[]): ParsedDocument => ({
    blocks,
    pageCount: 7,
    ocrPages: [],
    locatorKind: 'page',
  });
  const table = (rows: string[][], page: number | null = 6) => ({
    kind: 'table' as const,
    header: row(rows[0] ?? [], page),
    rows: rows.slice(1).map((r) => row(r, page)),
  });

  it('gives every fragment of a statement the title above its first table', () => {
    const chunks = chunkDocument(
      doc([
        { kind: 'heading', level: 1, page: 2, ...text('Abbreviations') },
        para('Combined Statements of Condition as of December 31, 2023 and 2022'),
        para('(in millions) 2023 2022'),
        table([
          ['Gold certificates', '11,037', '11,037'],
          ['Coin', '1,423', '1,209'],
        ]),
        para('Treasury securities, net (of which $47,388 is lent as of December 31, 2023 and'),
        table([
          ['2022, respectively)', '4,988,327', '5,729,247'],
          ['Total assets', '7,835,559', '8,569,354'],
        ]),
        para('LIABILITIES AND CAPITAL'),
        table([['Federal Reserve notes outstanding, net', '2,297,050', '2,258,961']]),
        para('Note 1 describes the structure of the Reserve Banks. '.repeat(8)),
        table([['Unrelated', '1', '2']]),
      ]),
      CHUNK,
    );
    const tables = chunks.filter((c) => c.contentType === 'table');
    const title =
      'Combined Statements of Condition as of December 31, 2023 and 2022 (in millions) 2023 2022';
    expect(tables.slice(0, 3).map((c) => c.headingPath)).toEqual([
      ['Abbreviations', title],
      ['Abbreviations', title],
      ['Abbreviations', title],
    ]);
    // After a long paragraph the run is over; the next table gets its own caption, here none.
    expect(tables[3]?.headingPath).toEqual(['Abbreviations']);
    // The stored content, which quotes are checked against, is unchanged.
    expect(tables[1]?.content).not.toContain('Combined Statements');
  });

  it('does not take a sentence that introduces a table as its caption', () => {
    const chunks = chunkDocument(
      doc([
        para('Rent schedule'),
        para('The table lists every payment.'),
        table([['May', '1200']]),
      ]),
      CHUNK,
    );
    expect(chunks.find((c) => c.contentType === 'table')?.headingPath).toEqual([]);
  });

  it('starts a new caption on a new page', () => {
    const chunks = chunkDocument(
      doc([
        para('Statement A', 6),
        table([['a', '1']], 6),
        para('Statement B', 7),
        table([['b', '2']], 7),
      ]),
      CHUNK,
    );
    const tables = chunks.filter((c) => c.contentType === 'table');
    expect(tables.map((c) => c.headingPath)).toEqual([['Statement A'], ['Statement B']]);
  });
});
