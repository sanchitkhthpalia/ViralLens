import { describe, expect, it } from 'vitest';
import { bestVersionMatch, nameSimilarity, normalizeName } from './versions';

describe('normalizeName', () => {
  it('drops extensions, version words, copies and dates', () => {
    expect(normalizeName('Lease_Agreement_v3_FINAL.pdf')).toBe('lease agreement');
    expect(normalizeName('lease agreement (2).docx')).toBe('lease agreement');
    expect(normalizeName('Lease-Agreement 2025-03-01 draft 2.txt')).toBe('lease agreement');
    expect(normalizeName('Q3.report')).toBe('q3 report');
  });
});

describe('nameSimilarity', () => {
  it('scores versions of one name high and different names low', () => {
    expect(nameSimilarity('Lease_v2.pdf', 'lease final.pdf')).toBe(1);
    expect(nameSimilarity('Annual report 2024.pdf', 'Annual report 2025.pdf')).toBeGreaterThan(0.8);
    expect(nameSimilarity('lease.pdf', 'insurance policy.pdf')).toBeLessThan(0.4);
    expect(nameSimilarity('v2.pdf', 'final.pdf')).toBe(0);
  });
});

describe('bestVersionMatch', () => {
  const candidate = (documentId: string, filename: string, contentSimilarity: number | null) => ({
    documentId,
    title: filename.replace(/\.\w+$/, ''),
    filename,
    contentSimilarity,
  });

  it('matches on the name alone while the content is unknown', () => {
    expect(
      bestVersionMatch({ title: 'lease v2', filename: 'lease v2.pdf' }, [
        candidate('a', 'insurance.pdf', null),
        candidate('b', 'lease.pdf', null),
      ]),
    ).toEqual({ documentId: 'b', reasons: ['filename', 'title'] });
  });

  it('lets content decide once it is known', () => {
    const upload = { title: 'contract', filename: 'contract.pdf' };
    // Same name, different content: no match.
    expect(bestVersionMatch(upload, [candidate('a', 'contract.pdf', 0.55)])).toBeNull();
    // Same name, similar content: match.
    expect(bestVersionMatch(upload, [candidate('a', 'contract.pdf', 0.85)])).toEqual({
      documentId: 'a',
      reasons: ['filename', 'title', 'content'],
    });
    // Different name, near-identical content: match.
    expect(bestVersionMatch(upload, [candidate('a', 'scan 0001.pdf', 0.97)])).toEqual({
      documentId: 'a',
      reasons: ['content'],
    });
    // Different name, merely similar content: no match.
    expect(bestVersionMatch(upload, [candidate('a', 'scan 0001.pdf', 0.85)])).toBeNull();
  });

  it('picks the strongest of several', () => {
    const upload = { title: 'lease', filename: 'lease.pdf' };
    expect(
      bestVersionMatch(upload, [
        candidate('a', 'lease old.pdf', 0.82),
        candidate('b', 'lease.pdf', 0.99),
      ])?.documentId,
    ).toBe('b');
  });
});
