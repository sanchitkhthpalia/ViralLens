import { cleanText } from './text';
import type { Block, Box, PlacedText, Span, TableRow } from './types';

/**
 * Turns positioned text from PDF pages (pdfjs text items, or OCR words) into
 * headings, paragraphs and tables. Coordinates are PDF points with the origin
 * at the top left of the page.
 */

export interface RawItem {
  str: string;
  x: number;
  w: number;
  /** Baseline, measured from the top of the page. */
  baseline: number;
  fontSize: number;
}

export interface RawPage {
  page: number;
  width: number;
  height: number;
  items: RawItem[];
  /** Items come from OCR, whose font sizes are rough estimates. */
  ocr: boolean;
}

interface Segment extends PlacedText {
  x0: number;
  x1: number;
}

interface Line extends PlacedText {
  page: number;
  ocr: boolean;
  x0: number;
  x1: number;
  baseline: number;
  fontSize: number;
  /** Runs of text separated by a gap wide enough to be a table column gap. */
  segments: Segment[];
}

// A gap of at least this many font sizes between two items on a line can be a
// table column gap. Word gaps are about 0.25, wide justified ones under 0.6.
const CELL_GAP_EM = 0.9;
// Items whose baselines differ by less than this many font sizes share a line.
const SAME_LINE_EM = 0.35;
// A baseline-to-baseline distance above this many font sizes starts a new paragraph.
const PARAGRAPH_GAP_EM = 1.45;
// Lines in a table that are this close are one wrapped row, not two rows.
const WRAPPED_ROW_EM = 1.35;
// Text at least this much larger than body text is a heading. OCR size
// estimates are noisy, so OCR text needs a bigger difference.
const HEADING_SCALE = 1.15;
const OCR_HEADING_SCALE = 1.3;
// A font size change of more than this fraction starts a new paragraph.
const FONT_CHANGE = 0.08;
// Running headers and footers live in the top and bottom margins.
const MARGIN_FRACTION = 0.08;
// Table cells longer than this, on average, are two columns of prose instead.
const PROSE_CELL_CHARS = 60;

const PAGE_NUMBER = /^(page\s+)?\d+(\s*(of|\/)\s*\d+)?$|^[-–]\s*\d+\s*[-–]$/i;
// A table-of-contents entry: dot leaders ending in a page number, as in
// "2.3 Authenticators ........ 14". Contents pages repeat every heading
// with no content, so they crowd real passages out of search results.
const TOC_ENTRY = /(?:\.\s?){4,}\s*(?:\d{1,4}|[ivxlc]{1,6})$|…\s*(?:\d{1,4}|[ivxlc]{1,6})$/i;

function boxOf(item: RawItem, page: RawPage): Box {
  const top = item.baseline - item.fontSize * 0.85;
  const bottom = item.baseline + item.fontSize * 0.2;
  const round = (n: number) => Math.round(n * 10_000) / 10_000;
  return {
    page: page.page,
    x: round(item.x / page.width),
    y: round(top / page.height),
    w: round(item.w / page.width),
    h: round((bottom - top) / page.height),
  };
}

function buildLines(page: RawPage): Line[] {
  const items = page.items
    .map((item) => ({ ...item, str: cleanText(item.str) }))
    .filter((item) => item.fontSize > 0)
    .sort((a, b) => a.baseline - b.baseline || a.x - b.x);

  // Group by baseline.
  const groups: RawItem[][] = [];
  for (const item of items) {
    const current = groups.at(-1);
    const ref = current?.[0];
    if (
      current &&
      ref &&
      Math.abs(item.baseline - ref.baseline) <= SAME_LINE_EM * Math.max(ref.fontSize, item.fontSize)
    ) {
      current.push(item);
    } else {
      groups.push([item]);
    }
  }

  const lines: Line[] = [];
  for (const group of groups) {
    group.sort((a, b) => a.x - b.x);
    const segments: Segment[] = [];
    let segment: Segment | null = null;
    let prevEnd = -Infinity;
    let spaceSeen = false;
    let fontSize = 0;
    for (const item of group) {
      const str = item.str.trim();
      if (!str) {
        // pdfjs reports some gaps as space items. They separate words.
        spaceSeen = true;
        continue;
      }
      fontSize = Math.max(fontSize, item.fontSize);
      const gap = item.x - prevEnd;
      if (!segment || gap > CELL_GAP_EM * item.fontSize) {
        segment = { text: '', spans: [], x0: item.x, x1: item.x };
        segments.push(segment);
      } else if (spaceSeen || gap > 0.12 * item.fontSize || /^\s/.test(item.str)) {
        if (!segment.text.endsWith(' ')) {
          segment.text += ' ';
        }
      }
      const start = segment.text.length;
      segment.text += str.replace(/\s+/g, ' ');
      segment.spans.push({ start, end: segment.text.length, box: boxOf(item, page) });
      segment.x1 = Math.max(segment.x1, item.x + item.w);
      prevEnd = item.x + item.w;
      spaceSeen = false;
    }
    if (segments.length === 0) {
      continue;
    }
    const joined = joinPlaced(segments, ' ');
    const first = group[0];
    lines.push({
      ...joined,
      page: page.page,
      ocr: page.ocr,
      x0: segments[0]?.x0 ?? 0,
      x1: segments.at(-1)?.x1 ?? 0,
      baseline: first?.baseline ?? 0,
      fontSize,
      segments,
    });
  }
  return lines;
}

/** Concatenates texts with a separator, shifting each one's spans. */
export function joinPlaced(parts: PlacedText[], separator: string): PlacedText {
  let text = '';
  const spans: Span[] = [];
  for (const part of parts) {
    if (text && part.text) {
      text += separator;
    }
    const offset = text.length;
    text += part.text;
    for (const span of part.spans) {
      spans.push({ start: span.start + offset, end: span.end + offset, box: span.box });
    }
  }
  return { text, spans };
}

const marginKey = (text: string) =>
  text.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();

/**
 * Drops page numbers, table-of-contents entries, and lines repeated in the
 * margins of most pages.
 */
function removeRunningLines(pages: Array<{ page: RawPage; lines: Line[] }>): void {
  const inMargin = (line: Line, page: RawPage) =>
    line.baseline < page.height * MARGIN_FRACTION ||
    line.baseline > page.height * (1 - MARGIN_FRACTION);

  const counts = new Map<string, number>();
  for (const { page, lines } of pages) {
    const keys = new Set(lines.filter((l) => inMargin(l, page)).map((l) => marginKey(l.text)));
    for (const key of keys) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const repeatedOn = Math.max(3, Math.ceil(pages.length * 0.6));
  for (const entry of pages) {
    entry.lines = entry.lines.filter((line) => {
      if (TOC_ENTRY.test(line.text.trim())) {
        return false;
      }
      if (!inMargin(line, entry.page)) {
        return true;
      }
      if (PAGE_NUMBER.test(line.text.trim())) {
        return false;
      }
      return pages.length < 3 || (counts.get(marginKey(line.text)) ?? 0) < repeatedOn;
    });
  }
}

interface Region {
  start: number;
  end: number;
  columns: Array<[number, number]>;
}

/** Column intervals: the union of segment extents, merged where they overlap. */
function columnsOf(lines: Line[]): Array<[number, number]> {
  const extents = lines.flatMap((l) => l.segments.map((s): [number, number] => [s.x0, s.x1]));
  extents.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [x0, x1] of extents) {
    const last = merged.at(-1);
    if (last && x0 <= last[1] + 2) {
      last[1] = Math.max(last[1], x1);
    } else {
      merged.push([x0, x1]);
    }
  }
  return merged;
}

/**
 * Finds runs of lines with aligned column gaps. A single-segment line inside
 * a run is a wrapped cell when it sits close under the line above and a
 * multi-segment line follows.
 */
function findRegions(lines: Line[]): Region[] {
  const regions: Region[] = [];
  let i = 0;
  while (i < lines.length) {
    if ((lines[i]?.segments.length ?? 0) < 2) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < lines.length) {
      const line = lines[j];
      const prev = lines[j - 1];
      if (!line || !prev || line.page !== prev.page) {
        break;
      }
      if (line.segments.length >= 2) {
        j++;
        continue;
      }
      const close = line.baseline - prev.baseline < WRAPPED_ROW_EM * line.fontSize;
      if (close && (lines[j + 1]?.segments.length ?? 0) >= 2) {
        j++;
        continue;
      }
      break;
    }
    const run = lines.slice(i, j);
    const multi = run.filter((l) => l.segments.length >= 2);
    const columns = columnsOf(run);
    if (multi.length >= 2 && columns.length >= 2) {
      regions.push({ start: i, end: j, columns });
    }
    i = j;
  }
  return regions;
}

function isProse(lines: Line[]): boolean {
  const cells = lines.flatMap((l) => l.segments.map((s) => s.text.length));
  return cells.reduce((a, b) => a + b, 0) / Math.max(1, cells.length) > PROSE_CELL_CHARS;
}

function toTable(
  lines: Line[],
  columns: Array<[number, number]>,
): { header: TableRow; rows: TableRow[] } {
  const rows: TableRow[] = [];
  let prev: Line | null = null;
  for (const line of lines) {
    const cells: PlacedText[] = columns.map(() => ({ text: '', spans: [] }));
    for (const segment of line.segments) {
      const center = (segment.x0 + segment.x1) / 2;
      let index = columns.findIndex(([x0, x1]) => center >= x0 - 1 && center <= x1 + 1);
      if (index < 0) {
        index = 0;
      }
      const cell = cells[index];
      if (cell) {
        cells[index] = joinPlaced([cell, segment], ' ');
      }
    }
    const last = rows.at(-1);
    const wrapped =
      last &&
      prev &&
      !cells[0]?.text &&
      line.baseline - prev.baseline < WRAPPED_ROW_EM * line.fontSize;
    if (wrapped) {
      last.cells = last.cells.map((cell, k) =>
        joinPlaced([cell, cells[k] ?? { text: '', spans: [] }], ' '),
      );
    } else {
      rows.push({ cells, page: line.page });
    }
    prev = line;
  }
  const [header, ...body] = rows;
  return { header: header ?? { cells: [], page: null }, rows: body };
}

/** Lines of two prose columns, re-ordered to read the left column first. */
function columnLines(lines: Line[], columns: Array<[number, number]>): Line[] {
  const out: Line[] = [];
  for (const [x0, x1] of columns) {
    for (const line of lines) {
      const inColumn = line.segments.filter(
        (s) => (s.x0 + s.x1) / 2 >= x0 - 1 && (s.x0 + s.x1) / 2 <= x1 + 1,
      );
      if (inColumn.length > 0) {
        const joined = joinPlaced(inColumn, ' ');
        out.push({
          ...line,
          ...joined,
          x0: inColumn[0]?.x0 ?? x0,
          x1: inColumn.at(-1)?.x1 ?? x1,
          segments: [{ ...joined, x0, x1 }],
        });
      }
    }
  }
  return out;
}

type PageItem =
  | { kind: 'line'; line: Line }
  | { kind: 'table'; header: TableRow; rows: TableRow[]; columns: Array<[number, number]> };

function pageItems(lines: Line[]): PageItem[] {
  const out: PageItem[] = [];
  const regions = findRegions(lines);
  let i = 0;
  for (const region of regions) {
    for (; i < region.start; i++) {
      const line = lines[i];
      if (line) out.push({ kind: 'line', line });
    }
    const regionLines = lines.slice(region.start, region.end);
    if (isProse(regionLines)) {
      for (const line of columnLines(regionLines, region.columns)) {
        out.push({ kind: 'line', line });
      }
    } else {
      out.push({ kind: 'table', ...toTable(regionLines, region.columns), columns: region.columns });
    }
    i = region.end;
  }
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (line) out.push({ kind: 'line', line });
  }
  return out;
}

/** The most common font size, weighted by characters. */
function bodyFontSize(lines: Line[]): number {
  const weight = new Map<number, number>();
  for (const line of lines) {
    const size = Math.round(line.fontSize * 2) / 2;
    weight.set(size, (weight.get(size) ?? 0) + line.text.length);
  }
  let best = 0;
  let bestWeight = -1;
  for (const [size, w] of weight) {
    if (w > bestWeight) {
      best = size;
      bestWeight = w;
    }
  }
  return best;
}

interface Paragraph extends PlacedText {
  page: number;
  fontSize: number;
  ocr: boolean;
  lineCount: number;
}

/** Joins lines into a paragraph, undoing hyphenation at line ends. */
function appendLine(paragraph: Paragraph, line: Line): void {
  const hyphenated = /\p{L}-$/u.test(paragraph.text) && /^\p{Ll}/u.test(line.text);
  if (hyphenated) {
    paragraph.text = paragraph.text.slice(0, -1);
    for (const span of paragraph.spans) {
      span.end = Math.min(span.end, paragraph.text.length);
    }
    const joined = joinPlaced([paragraph, line], '');
    paragraph.text = joined.text;
    paragraph.spans = joined.spans;
  } else {
    const joined = joinPlaced([paragraph, line], ' ');
    paragraph.text = joined.text;
    paragraph.spans = joined.spans;
  }
  paragraph.lineCount += 1;
}

/** Turns parsed pages into blocks. Heading levels come from distinct heading sizes. */
export function layoutPages(pages: RawPage[]): Block[] {
  const perPage = pages.map((page) => ({ page, lines: buildLines(page) }));
  removeRunningLines(perPage);
  // OCR sizes and real font sizes don't compare, so each has its own body size.
  const allLines = perPage.flatMap((p) => p.lines);
  const textBody = bodyFontSize(allLines.filter((l) => !l.ocr));
  const ocrBody = bodyFontSize(allLines.filter((l) => l.ocr));
  const relativeSize = (p: Paragraph) => p.fontSize / ((p.ocr ? ocrBody : textBody) || p.fontSize);
  const isHeading = (p: Paragraph) =>
    relativeSize(p) >= (p.ocr ? OCR_HEADING_SCALE : HEADING_SCALE) &&
    p.lineCount <= 3 &&
    p.text.length <= 200;
  const sizeKey = (p: Paragraph) => Math.round(relativeSize(p) * 20) / 20;

  type Draft =
    | { kind: 'paragraph'; paragraph: Paragraph }
    | {
        kind: 'table';
        header: TableRow;
        rows: TableRow[];
        columns: Array<[number, number]>;
        page: number;
      };
  const drafts: Draft[] = [];

  for (const { page, lines } of perPage) {
    let current: Paragraph | null = null;
    let prevLine: Line | null = null;
    const pageStart = drafts.length;
    for (const item of pageItems(lines)) {
      if (item.kind === 'table') {
        current = null;
        prevLine = null;
        // A table continued from the previous page: same columns, first on this page.
        const last = drafts.at(-1);
        if (
          drafts.length === pageStart &&
          last?.kind === 'table' &&
          last.page === page.page - 1 &&
          sameColumns(last.columns, item.columns)
        ) {
          const rows = sameRow(item.header, last.header) ? item.rows : [item.header, ...item.rows];
          last.rows.push(...rows);
          last.page = page.page;
          continue;
        }
        drafts.push({
          kind: 'table',
          header: item.header,
          rows: item.rows,
          columns: item.columns,
          page: page.page,
        });
        continue;
      }
      const line = item.line;
      const startNew =
        !current ||
        !prevLine ||
        Math.abs(line.fontSize - current.fontSize) >
          FONT_CHANGE * Math.max(line.fontSize, current.fontSize) ||
        line.baseline - prevLine.baseline >
          PARAGRAPH_GAP_EM * Math.max(line.fontSize, prevLine.fontSize) ||
        line.baseline < prevLine.baseline;
      if (startNew) {
        current = {
          text: line.text,
          spans: [...line.spans],
          page: page.page,
          fontSize: line.fontSize,
          ocr: line.ocr,
          lineCount: 1,
        };
        drafts.push({ kind: 'paragraph', paragraph: current });
      } else if (current) {
        appendLine(current, line);
      }
      prevLine = line;
    }
  }

  const headingSizes = [
    ...new Set(
      drafts
        .filter((d): d is Extract<Draft, { kind: 'paragraph' }> => d.kind === 'paragraph')
        .map((d) => d.paragraph)
        .filter(isHeading)
        .map(sizeKey),
    ),
  ].sort((a, b) => b - a);

  return drafts.map((draft): Block => {
    if (draft.kind === 'table') {
      return { kind: 'table', header: draft.header, rows: draft.rows };
    }
    const p = draft.paragraph;
    if (isHeading(p)) {
      const level = Math.max(0, headingSizes.indexOf(sizeKey(p)));
      return {
        kind: 'heading',
        level: Math.min(level + 1, 6),
        text: p.text,
        spans: p.spans,
        page: p.page,
      };
    }
    return { kind: 'paragraph', text: p.text, spans: p.spans, page: p.page };
  });
}

function sameColumns(a: Array<[number, number]>, b: Array<[number, number]>): boolean {
  return a.length === b.length && a.every(([x0], i) => Math.abs(x0 - (b[i]?.[0] ?? Infinity)) <= 6);
}

const cellKey = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim();

function sameRow(a: TableRow, b: TableRow): boolean {
  return (
    a.cells.length === b.cells.length &&
    a.cells.every((cell, i) => cellKey(cell.text) === cellKey(b.cells[i]?.text ?? ''))
  );
}
