import { IngestError, INGEST_MESSAGES } from './errors';
import { cleanText } from './text';
import type { Block, ParsedDocument, PlacedText, TableRow } from './types';

const plain = (text: string): PlacedText => ({ text, spans: [] });

const MARKDOWN_HEADING = /^(#{1,6})\s+(.+?)\s*#*$/;
const SETEXT_UNDERLINE = /^(=+|-+)\s*$/;
const LIST_ITEM = /^\s*([-*•]|\d+[.)])\s+/;
const TABLE_LINE = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

/** An all-caps line with no sentence punctuation, like "TERMS AND CONDITIONS". */
function isCapsHeading(line: string): boolean {
  return (
    line.length <= 80 && /\p{Lu}/u.test(line) && !/\p{Ll}/u.test(line) && !/[.,;:]$/.test(line)
  );
}

function pipeCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

/**
 * Plain text: paragraphs are separated by blank lines, and hard-wrapped
 * lines are joined. Markdown headings (#, underlined), all-caps lines and
 * pipe tables are recognised; list items stay separate paragraphs.
 */
export function parseTxt(bytes: Buffer): ParsedDocument {
  const text = cleanText(
    bytes
      .toString('utf8')
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n'),
  );
  const blocks: Block[] = [];

  for (const chunk of text.split(/\n\s*\n/)) {
    const lines = chunk
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim());
    if (lines.length === 0) continue;

    const first = lines[0] ?? '';
    const markdown = MARKDOWN_HEADING.exec(first.trim());
    if (lines.length === 1 && markdown) {
      blocks.push({
        kind: 'heading',
        level: markdown[1]?.length ?? 1,
        ...plain(markdown[2] ?? ''),
        page: null,
      });
      continue;
    }
    if (lines.length === 2 && SETEXT_UNDERLINE.test(lines[1] ?? '')) {
      const level = lines[1]?.trim().startsWith('=') ? 1 : 2;
      blocks.push({ kind: 'heading', level, ...plain(first.trim()), page: null });
      continue;
    }
    if (lines.length === 1 && isCapsHeading(first.trim())) {
      blocks.push({ kind: 'heading', level: 2, ...plain(first.trim()), page: null });
      continue;
    }
    if (lines.length >= 2 && lines.every((l) => TABLE_LINE.test(l))) {
      const rows = lines.filter((l) => !TABLE_RULE.test(l)).map(pipeCells);
      const width = Math.max(...rows.map((r) => r.length));
      const toRow = (cells: string[]): TableRow => ({
        cells: Array.from({ length: width }, (_, i) => plain(cells[i] ?? '')),
        page: null,
      });
      const [header, ...rest] = rows;
      blocks.push({ kind: 'table', header: toRow(header ?? []), rows: rest.map(toRow) });
      continue;
    }

    // Lists: each item is its own paragraph. Other lines are hard-wrapped
    // prose and join into one paragraph.
    let paragraph = '';
    const flush = () => {
      const value = paragraph.replace(/\s+/g, ' ').trim();
      if (value) blocks.push({ kind: 'paragraph', ...plain(value), page: null });
      paragraph = '';
    };
    for (const line of lines) {
      if (LIST_ITEM.test(line)) flush();
      paragraph += ` ${line.trim()}`;
    }
    flush();
  }

  if (blocks.length === 0) {
    throw new IngestError(INGEST_MESSAGES.noText, 'txt_no_text');
  }
  return { blocks, pageCount: null, ocrPages: [], locatorKind: 'section' };
}
