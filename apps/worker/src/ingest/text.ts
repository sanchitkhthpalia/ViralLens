/** Control characters other than tab, newline and carriage return. */
function isControl(code: number): boolean {
  return (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f;
}

/**
 * Removes control characters: Postgres text can't hold NUL, and PDFs
 * sometimes contain others. Applied before any offsets are computed.
 */
export function cleanText(text: string): string {
  let out = '';
  for (const char of text) {
    if (!isControl(char.charCodeAt(0))) out += char;
  }
  return out;
}

const WORD_PIECE = /[\p{L}\p{M}]+|\p{N}+|[^\s\p{L}\p{M}\p{N}]/gu;

/**
 * Estimates the number of tokens a WordPiece tokenizer (bge-small /
 * e5-small) produces. Errs on the high side: words longer than 6 characters
 * count one extra token per 6 characters, digits and punctuation count
 * separately. Phase 5 checks it against the real tokenizer.
 */
export function estimateTokens(text: string): number {
  let count = 0;
  for (const match of text.matchAll(WORD_PIECE)) {
    const piece = match[0];
    count += /^\p{N}+$/u.test(piece)
      ? Math.ceil(piece.length / 3)
      : 1 + Math.floor(Math.max(0, piece.length - 1) / 6);
  }
  return count;
}

const sentenceSegmenter = new Intl.Segmenter('en', { granularity: 'sentence' });

/** Sentence boundaries as [start, end) offsets, trailing whitespace excluded. */
export function sentenceRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const segment of sentenceSegmenter.segment(text)) {
    const start = segment.index;
    let end = start + segment.segment.length;
    while (end > start && /\s/.test(text[end - 1] ?? '')) {
      end--;
    }
    let s = start;
    while (s < end && /\s/.test(text[s] ?? '')) {
      s++;
    }
    if (end > s) {
      ranges.push([s, end]);
    }
  }
  return ranges;
}
