import { estimateTokens, sentenceRanges } from './text';
import type { Block, ParsedDocument, PlacedText, Span } from './types';

export interface ChunkOptions {
  targetTokens: number;
  maxTokens: number;
  overlapTokens: number;
  countTokens?: (text: string) => number;
}

export type Locator =
  | { kind: 'page'; pageStart: number | null; pageEnd: number | null }
  | {
      kind: 'section';
      /** The innermost heading, or null before the first heading. */
      section: string | null;
      /** Paragraph numbers within the section, from 1. Tables count as paragraphs. */
      paragraphStart: number | null;
      paragraphEnd: number | null;
    };

/** [start, end, page, x, y, w, h]: chunk characters [start, end) are drawn in that box. */
export type BoxEntry = [number, number, number, number, number, number, number];

export interface ChunkDraft {
  content: string;
  contentType: 'text' | 'table';
  pageStart: number | null;
  pageEnd: number | null;
  locator: Locator;
  boxMap: BoxEntry[] | null;
  headingPath: string[];
  tokenCount: number;
}

/** A sentence, a heading, or (for an over-long sentence) a run of words. */
interface Piece {
  block: number;
  start: number;
  end: number;
  tokens: number;
  heading: boolean;
  /** Carried over from the previous chunk. */
  overlap: boolean;
}

const BLOCK_SEPARATOR = '\n\n';

function spansIn(spans: Span[], start: number, end: number, shift: number): Span[] {
  const out: Span[] = [];
  for (const span of spans) {
    const s = Math.max(span.start, start);
    const e = Math.min(span.end, end);
    if (e > s) {
      out.push({ start: s - start + shift, end: e - start + shift, box: span.box });
    }
  }
  return out;
}

const toEntries = (spans: Span[]): BoxEntry[] =>
  spans.map((s) => [s.start, s.end, s.box.page, s.box.x, s.box.y, s.box.w, s.box.h]);

function pageRange(spans: Span[], fallback: Array<number | null>): [number | null, number | null] {
  const pages = [
    ...spans.map((s) => s.box.page),
    ...fallback.filter((p): p is number => p !== null),
  ];
  return pages.length ? [Math.min(...pages), Math.max(...pages)] : [null, null];
}

const escapeCell = (text: string) => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ');

/** One markdown table row, with the cells' spans moved to their place in it. */
function markdownRow(cells: PlacedText[]): PlacedText {
  let text = '|';
  const spans: Span[] = [];
  for (const cell of cells) {
    text += ' ';
    const escaped = escapeCell(cell.text);
    // Escaping shifts offsets; a cell containing "|" keeps no boxes.
    if (escaped === cell.text) {
      spans.push(...spansIn(cell.spans, 0, cell.text.length, text.length));
    }
    text += `${escaped} |`;
  }
  return { text, spans };
}

/**
 * Splits parsed blocks into chunks:
 * - a heading always starts a new chunk, so a chunk never spans two sections;
 * - text chunks break between sentences, preferably between paragraphs once
 *   they reach targetTokens, and never exceed maxTokens unless a single
 *   sentence does (it is then split between words);
 * - consecutive chunks of one section share up to overlapTokens of sentences;
 * - tables are their own chunks, as markdown, split by rows with the header
 *   row repeated in every piece.
 */
const CAPTION_MAX_CHARS = 300;

/**
 * Captions for tables, by block index: the short title lines just above a
 * table on its page (not sentences), such as "Combined Statements of Condition (in millions) 2023
 * 2022". Financial statements often come out as several table fragments,
 * split where a long row label wraps onto its own line; every fragment of
 * one run gets the caption of the run's first table. A run ends at a
 * heading, a long paragraph or a new page. The caption goes into the chunk's
 * heading path, which the embedder and reranker read; the stored content
 * that quotes are checked against is unchanged.
 */
function tableCaptions(blocks: readonly Block[]): Map<number, string> {
  const captions = new Map<number, string>();
  let inRun = false;
  let runPage: number | null = null;
  let caption = '';

  const captionBefore = (index: number, page: number | null): string => {
    const lines: string[] = [];
    let chars = 0;
    for (let j = index - 1; j >= 0; j--) {
      const block = blocks[j];
      if (!block || block.kind !== 'paragraph' || block.page !== page) break;
      const text = block.text.replace(/\s+/g, ' ').trim();
      // A sentence above a table is prose that introduces it, not its title.
      if (/[.!?]$/.test(text) || chars + text.length > CAPTION_MAX_CHARS) break;
      lines.unshift(text);
      chars += text.length + 1;
    }
    return lines.join(' ');
  };

  blocks.forEach((block, index) => {
    if (block.kind === 'table') {
      const page = block.header.page;
      if (!inRun || page !== runPage) {
        caption = captionBefore(index, page);
        inRun = true;
        runPage = page;
      }
      if (caption) captions.set(index, caption);
      return;
    }
    const fragmentLabel =
      block.kind === 'paragraph' &&
      block.page === runPage &&
      block.text.length <= CAPTION_MAX_CHARS;
    if (!fragmentLabel) inRun = false;
  });
  return captions;
}

export function chunkDocument(doc: ParsedDocument, options: ChunkOptions): ChunkDraft[] {
  const count = options.countTokens ?? estimateTokens;
  const blocks = doc.blocks;
  const chunks: ChunkDraft[] = [];

  // Paragraph numbers within each section, for DOCX and TXT locators.
  const paragraphNo: number[] = [];
  let counter = 0;
  for (const block of blocks) {
    if (block.kind === 'heading') {
      counter = 0;
      paragraphNo.push(0);
    } else {
      counter += 1;
      paragraphNo.push(counter);
    }
  }

  const captions = tableCaptions(blocks);
  const stack: Array<{ level: number; text: string }> = [];
  let pieces: Piece[] = [];
  let path: string[] = [];

  const tokensOf = (list: Piece[]) => list.reduce((sum, p) => sum + p.tokens, 0);
  const hasBody = () => pieces.some((p) => !p.heading && !p.overlap);
  const textOf = (block: Block) => (block.kind === 'table' ? '' : block.text);

  function locator(
    pageStart: number | null,
    pageEnd: number | null,
    paragraphs: number[],
  ): Locator {
    if (doc.locatorKind === 'page') {
      return { kind: 'page', pageStart, pageEnd };
    }
    const body = paragraphs.filter((n) => n > 0);
    return {
      kind: 'section',
      section: path.at(-1) ?? null,
      paragraphStart: body.length ? Math.min(...body) : null,
      paragraphEnd: body.length ? Math.max(...body) : null,
    };
  }

  function emitText(list: Piece[]): void {
    const parts: PlacedText[] = [];
    const usedBlocks: number[] = [];
    for (let i = 0; i < list.length;) {
      const first = list[i];
      if (!first) break;
      let j = i;
      while (list[j + 1]?.block === first.block) j++;
      const last = list[j] ?? first;
      const block = blocks[first.block];
      if (block && block.kind !== 'table') {
        parts.push({
          text: block.text.slice(first.start, last.end),
          spans: spansIn(block.spans, first.start, last.end, 0),
        });
        usedBlocks.push(first.block);
      }
      i = j + 1;
    }
    let content = '';
    const spans: Span[] = [];
    for (const part of parts) {
      if (content) content += BLOCK_SEPARATOR;
      spans.push(...spansIn(part.spans, 0, part.text.length, content.length));
      content += part.text;
    }
    if (!content.trim()) return;
    const blockPages = usedBlocks.map((b) => {
      const block = blocks[b];
      return block && block.kind !== 'table' ? block.page : null;
    });
    const [pageStart, pageEnd] = pageRange(spans, blockPages);
    chunks.push({
      content,
      contentType: 'text',
      pageStart,
      pageEnd,
      locator: locator(
        pageStart,
        pageEnd,
        list.filter((p) => !p.heading).map((p) => paragraphNo[p.block] ?? 0),
      ),
      boxMap: spans.length ? toEntries(spans) : null,
      headingPath: [...path],
      tokenCount: count(content),
    });
  }

  /** Emits the current chunk. With overlap, its last sentences start the next one. */
  function flush(withOverlap: boolean): void {
    if (!hasBody()) {
      if (!withOverlap) {
        // Only carried-over sentences: nothing new to emit.
        pieces = pieces.filter((p) => !p.overlap);
      }
      return;
    }
    emitText(pieces);
    const carried: Piece[] = [];
    if (withOverlap) {
      let budget = options.overlapTokens;
      for (let i = pieces.length - 1; i >= 0; i--) {
        const piece = pieces[i];
        if (!piece || piece.heading || piece.tokens > budget) break;
        budget -= piece.tokens;
        carried.unshift({ ...piece, overlap: true });
      }
    }
    pieces = carried;
  }

  function add(piece: Piece): void {
    if (hasBody() && tokensOf(pieces) + piece.tokens > options.maxTokens) {
      flush(true);
    }
    if (!piece.heading && !hasBody()) {
      // The chunk's section is the one its first body text is in.
      path = stack.map((h) => h.text);
    }
    pieces.push(piece);
  }

  /** Splits an over-long sentence between words. */
  function wordPieces(blockIndex: number, text: string, start: number, end: number): Piece[] {
    const out: Piece[] = [];
    let pieceStart = start;
    let pieceTokens = 0;
    const words = text.slice(start, end).matchAll(/\S+\s*/g);
    for (const word of words) {
      const wordStart = start + (word.index ?? 0);
      const tokens = count(word[0]);
      if (pieceTokens > 0 && pieceTokens + tokens > options.maxTokens) {
        out.push({
          block: blockIndex,
          start: pieceStart,
          end: wordStart,
          tokens: pieceTokens,
          heading: false,
          overlap: false,
        });
        pieceStart = wordStart;
        pieceTokens = 0;
      }
      pieceTokens += tokens;
    }
    out.push({
      block: blockIndex,
      start: pieceStart,
      end,
      tokens: pieceTokens,
      heading: false,
      overlap: false,
    });
    return out.map((p) => ({ ...p, end: pieceEnd(text, p.start, p.end) }));
  }

  const pieceEnd = (text: string, start: number, end: number) => {
    let e = end;
    while (e > start && /\s/.test(text[e - 1] ?? '')) e--;
    return e;
  };

  function emitTable(
    block: Extract<Block, { kind: 'table' }>,
    blockIndex: number,
    prefix: Piece[],
  ): void {
    const caption = captions.get(blockIndex);
    const header = markdownRow(block.header.cells);
    const rule: PlacedText = {
      text: `|${block.header.cells.map(() => ' --- |').join('')}`,
      spans: [],
    };
    const rows = block.rows.map((row) => ({ row, md: markdownRow(row.cells) }));
    const headerTokens = count(`${header.text}\n${rule.text}`);
    const prefixText = prefix
      .map((p) => textOf(blocks[p.block] ?? block).slice(p.start, p.end))
      .join(BLOCK_SEPARATOR);
    const prefixSpans = prefix.flatMap((p) => {
      const b = blocks[p.block];
      return b && b.kind !== 'table' ? spansIn(b.spans, p.start, p.end, 0) : [];
    });

    const groups: Array<typeof rows> = [];
    let group: typeof rows = [];
    let tokens = headerTokens + (prefixText ? count(prefixText) : 0);
    for (const entry of rows) {
      const t = count(entry.md.text);
      if (group.length > 0 && tokens + t > options.maxTokens) {
        groups.push(group);
        group = [];
        tokens = headerTokens;
      }
      group.push(entry);
      tokens += t;
    }
    groups.push(group);

    path = stack.map((h) => h.text);
    groups.forEach((groupRows, index) => {
      // A repeated header row points back at the page it was first drawn on,
      // so only the first piece keeps the header's boxes and page.
      const headerLine: PlacedText = index === 0 ? header : { text: header.text, spans: [] };
      const lines: PlacedText[] = [headerLine, rule, ...groupRows.map((r) => r.md)];
      let content = '';
      const spans: Span[] = [];
      if (index === 0 && prefixText) {
        content = prefixText + BLOCK_SEPARATOR;
        spans.push(...prefixSpans);
      }
      lines.forEach((line, i) => {
        if (i > 0) content += '\n';
        spans.push(...spansIn(line.spans, 0, line.text.length, content.length));
        content += line.text;
      });
      const rowPages = groupRows.map((r) => r.row.page);
      if (index === 0) rowPages.push(block.header.page);
      const [pageStart, pageEnd] = pageRange(spans, rowPages);
      chunks.push({
        content,
        contentType: 'table',
        pageStart,
        pageEnd,
        locator: locator(pageStart, pageEnd, [paragraphNo[blockIndex] ?? 0]),
        boxMap: spans.length ? toEntries(spans) : null,
        headingPath: caption ? [...path, caption] : [...path],
        tokenCount: count(content),
      });
    });
  }

  blocks.forEach((block, index) => {
    if (block.kind === 'heading') {
      flush(false);
      while ((stack.at(-1)?.level ?? 0) >= block.level) stack.pop();
      stack.push({ level: block.level, text: block.text });
      add({
        block: index,
        start: 0,
        end: block.text.length,
        tokens: count(block.text),
        heading: true,
        overlap: false,
      });
      return;
    }
    if (block.kind === 'table') {
      let prefix: Piece[] = [];
      if (hasBody()) {
        flush(false);
      } else {
        // Headings directly above a table go into its first chunk.
        prefix = pieces.filter((p) => p.heading);
      }
      pieces = [];
      emitTable(block, index, prefix);
      return;
    }
    if (hasBody() && tokensOf(pieces) >= options.targetTokens) {
      flush(true);
    }
    for (const [start, end] of sentenceRanges(block.text)) {
      const tokens = count(block.text.slice(start, end));
      if (tokens > options.maxTokens) {
        for (const piece of wordPieces(index, block.text, start, end)) add(piece);
      } else {
        add({ block: index, start, end, tokens, heading: false, overlap: false });
      }
    }
  });
  if (hasBody()) {
    emitText(pieces);
  } else if (pieces.some((p) => p.heading)) {
    // A document that ends in headings: keep their text.
    path = stack.map((h) => h.text);
    emitText(pieces.filter((p) => !p.overlap));
  }
  return chunks;
}
