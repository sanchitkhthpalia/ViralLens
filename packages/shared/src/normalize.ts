/**
 * The one text normalization for comparing quotes with document text. A
 * quote the model copies from a chunk rarely matches byte for byte: PDFs
 * give ligatures (ﬁ), curly quotes, words hyphenated across line breaks,
 * non-breaking and soft hyphens, and the model retypes all of them. Use
 * normalize() everywhere quotes are compared.
 *
 * Steps, in order:
 * 1. NFKC per grapheme: ligatures and full-width forms become plain letters.
 * 2. Invisible characters (soft hyphen, zero-width space and joiners, BOM)
 *    are dropped.
 * 3. Quote characters are unified to ' and ", dashes to -. (NFKC has
 *    already turned a double prime into two primes, so it becomes ''.)
 * 4. A hyphen at a line break between letters is joined: "sub-\nlet" is
 *    "sublet".
 * 5. Whitespace runs become one space; leading and trailing space goes.
 * 6. Lower case.
 */

const INVISIBLE = new Set(['­', '​', '‌', '‍', '⁠', '﻿']);
const SINGLE_QUOTES = new Set(['‘', '’', '‚', '‛', '′', '`', '´']);
const DOUBLE_QUOTES = new Set(['“', '”', '„', '‟', '«', '»']);
const DASHES = new Set(['‐', '‑', '‒', '–', '—', '―', '−']);
const LETTER = /\p{L}/u;
const SPACE = /\s/u;

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

export interface NormalizedText {
  /** The normalized text. */
  text: string;
  /**
   * For each UTF-16 unit of `text`, the index in the original string of the
   * character it came from. Maps a match in normalized text back to the
   * original, to highlight the exact quote.
   */
  sourceIndex: number[];
}

interface Unit {
  char: string;
  source: number;
}

function unify(char: string): string {
  if (SINGLE_QUOTES.has(char)) return "'";
  if (DOUBLE_QUOTES.has(char)) return '"';
  if (DASHES.has(char)) return '-';
  return char;
}

export function normalizeWithMap(input: string): NormalizedText {
  // Steps 1 to 3, one grapheme at a time so every output character keeps
  // the index of its source.
  const units: Unit[] = [];
  for (const { segment, index } of graphemes.segment(input)) {
    for (const char of segment.normalize('NFKC')) {
      if (INVISIBLE.has(char)) continue;
      units.push({ char: unify(char), source: index });
    }
  }

  // Step 4: drop "-" plus whitespace containing a line break, between letters.
  const joined: Unit[] = [];
  for (let i = 0; i < units.length; i++) {
    const unit = units[i];
    if (!unit) continue;
    if (unit.char === '-' && LETTER.test(joined.at(-1)?.char ?? '')) {
      let j = i + 1;
      let sawNewline = false;
      while (j < units.length && SPACE.test(units[j]?.char ?? '')) {
        if (units[j]?.char === '\n' || units[j]?.char === '\r') sawNewline = true;
        j++;
      }
      if (sawNewline && LETTER.test(units[j]?.char ?? '')) {
        i = j - 1;
        continue;
      }
    }
    joined.push(unit);
  }

  // Steps 5 and 6.
  let text = '';
  const sourceIndex: number[] = [];
  let pendingSpace: number | null = null;
  for (const unit of joined) {
    if (SPACE.test(unit.char)) {
      pendingSpace ??= unit.source;
      continue;
    }
    if (pendingSpace !== null && text.length > 0) {
      text += ' ';
      sourceIndex.push(pendingSpace);
    }
    pendingSpace = null;
    for (const lower of unit.char.toLowerCase()) {
      text += lower;
      for (let k = 0; k < lower.length; k++) sourceIndex.push(unit.source);
    }
  }
  return { text, sourceIndex };
}

export function normalize(input: string): string {
  return normalizeWithMap(input).text;
}

/**
 * Finds a quote in a text after normalizing both. Returns the quote's range
 * in the original text (end exclusive), or null when it isn't there.
 */
export function findQuote(text: string, quote: string): { start: number; end: number } | null {
  const needle = normalize(quote);
  if (needle.length === 0) return null;
  const haystack = normalizeWithMap(text);
  const at = haystack.text.indexOf(needle);
  if (at < 0) return null;
  const start = haystack.sourceIndex[at] ?? 0;
  const lastSource = haystack.sourceIndex[at + needle.length - 1] ?? start;
  // End after the whole grapheme the last matched character came from.
  let end = lastSource + 1;
  for (const { index, segment } of graphemes.segment(text.slice(lastSource))) {
    end = lastSource + index + segment.length;
    break;
  }
  return { start, end };
}
