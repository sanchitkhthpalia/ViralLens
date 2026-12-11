import { describe, expect, it } from 'vitest';
import { findQuote, normalize, normalizeWithMap } from './normalize';

describe('normalize', () => {
  it('expands ligatures from PDF fonts', () => {
    // U+FB01 and U+FB02, as pdf.js extracts them from many fonts.
    expect(normalize('The ﬁnal ﬂoor plan')).toBe('the final floor plan');
    expect(normalize('ﬀ ﬃ ﬄ ﬅ')).toBe('ff ffi ffl st');
  });

  it('unifies curly and other quote characters, and dashes', () => {
    expect(normalize('the landlord’s “written” consent')).toBe(`the landlord's "written" consent`);
    expect(normalize('‘a’ ‚b‛ „c‟ «d» ′e')).toBe(`'a' 'b' "c" "d" 'e`);
    expect(normalize('2024–2027 — and −5')).toBe('2024-2027 - and -5');
  });

  it('joins words hyphenated across a line break, but not real hyphens', () => {
    expect(normalize('The tenant may not sub-\nlet the flat')).toBe(
      'the tenant may not sublet the flat',
    );
    expect(normalize('main-\r\n  tenance')).toBe('maintenance');
    expect(normalize('a well-known fact')).toBe('a well-known fact');
    expect(normalize('end of line -\nnext')).toBe('end of line - next');
    expect(normalize('INV-2024-\n0042')).toBe('inv-2024- 0042');
  });

  it('collapses whitespace, including non-breaking and odd spaces, and drops invisible characters', () => {
    expect(normalize('  1,200 EUR\tper\n\nmonth  ')).toBe('1,200 eur per month');
    expect(normalize('thin space and narrow')).toBe('thin space and narrow');
    expect(normalize('soft­hyphen zero​width ﻿bom')).toBe('softhyphen zerowidth bom');
  });

  it('is case-insensitive and composes accents', () => {
    expect(normalize('CAFÉ')).toBe(normalize('café'));
    expect(normalize('Full-width ＡＢＣ１２３')).toBe('full-width abc123');
  });

  it('maps every output character back to its source', () => {
    const input = 'The ﬁ-\n nal “rent”';
    const { text, sourceIndex } = normalizeWithMap(input);
    expect(text).toBe('the final "rent"');
    expect(sourceIndex).toHaveLength(text.length);
    // "fi" both come from the ligature at index 4.
    expect(sourceIndex.slice(4, 6)).toEqual([4, 4]);
  });
});

describe('findQuote', () => {
  const chunk =
    'Pets are allowed with prior written consent. The tenant may not sub-\nlet the ﬂat without the landlord’s consent.';

  it('finds a retyped quote and returns its range in the original text', () => {
    const range = findQuote(chunk, "may not sublet the flat without the landlord's consent");
    expect(range).not.toBeNull();
    expect(chunk.slice(range?.start, range?.end)).toBe(
      'may not sub-\nlet the ﬂat without the landlord’s consent',
    );
  });

  it('returns null for text that is not in the chunk', () => {
    expect(findQuote(chunk, 'Pets are not allowed')).toBeNull();
    expect(findQuote(chunk, '   ')).toBeNull();
  });
});
