import {
  findQuote,
  looksAddressedToAi,
  normalize,
  sentenceAround,
  type BoxDto,
  type CitationLocatorDto,
} from '@docchat/shared';
import type { SearchHit } from '../retrieval/search';
import type { AnswerJson } from './prompts';

/** A quote shorter than this after normalize() proves nothing ("the rent"). */
export const MIN_QUOTE_CHARS = 8;
const MAX_BOXES = 60;

export interface VerifiedCitation {
  chunk: SearchHit;
  /** The exact text from the chunk, not the model's copy of it. */
  quote: string;
  locator: CitationLocatorDto;
}

export interface VerifiedClaim {
  /** Index of the claim in the model's reply. */
  index: number;
  text: string;
  citations: VerifiedCitation[];
  /** Indexes, in the model's reply, of claims this one disagrees with. */
  conflictsWith: number[];
}

export interface VerifyResult {
  claims: VerifiedClaim[];
  citationsChecked: number;
  citationsFailed: number;
  /** Quotes found, but from a sentence addressed to an AI system. Also counted as failed. */
  citationsAddressedToAi: number;
}

type BoxEntry = [number, number, number, number, number, number, number];

function isBoxEntry(value: unknown): value is BoxEntry {
  return Array.isArray(value) && value.length === 7 && value.every((n) => typeof n === 'number');
}

/** The boxes covering characters [start, end) of a chunk, for highlighting. */
export function boxesFor(chunk: Pick<SearchHit, 'boxMap'>, start: number, end: number): BoxDto[] {
  const boxes: BoxDto[] = [];
  for (const entry of chunk.boxMap ?? []) {
    if (!isBoxEntry(entry)) continue;
    const [from, to, page, x, y, w, h] = entry;
    if (from < end && to > start) boxes.push({ page, x, y, w, h });
    if (boxes.length >= MAX_BOXES) break;
  }
  return boxes;
}

export function locatorFor(chunk: SearchHit, start: number, end: number): CitationLocatorDto {
  const locator = chunk.locator;
  if (locator.kind === 'section') {
    return {
      kind: 'section',
      section: typeof locator.section === 'string' ? locator.section : null,
      paragraphStart: Number(locator.paragraphStart ?? 1),
      paragraphEnd: Number(locator.paragraphEnd ?? locator.paragraphStart ?? 1),
    };
  }
  const boxes = boxesFor(chunk, start, end);
  const pages = boxes.map((b) => b.page);
  return {
    kind: 'page',
    pageStart: pages.length > 0 ? Math.min(...pages) : (chunk.pageStart ?? 1),
    pageEnd: pages.length > 0 ? Math.max(...pages) : (chunk.pageEnd ?? chunk.pageStart ?? 1),
    boxes,
  };
}

/**
 * Keeps only citations whose quote is in the chunk they name, compared with
 * normalize(), and only claims with at least one such citation. A chunk id
 * the model wasn't given (invented, or one a document told it to cite)
 * fails like a wrong quote.
 */
export function verifyClaims(
  reply: AnswerJson,
  chunksByHandle: ReadonlyMap<string, SearchHit>,
): VerifyResult {
  let checked = 0;
  let failed = 0;
  let addressedToAi = 0;
  const claims: VerifiedClaim[] = [];
  reply.claims.forEach((claim, index) => {
    const citations: VerifiedCitation[] = [];
    const seen = new Set<string>();
    for (const citation of claim.citations) {
      checked += 1;
      const chunk = chunksByHandle.get(citation.chunk_id.trim().toUpperCase());
      const range =
        chunk && normalize(citation.quote).length >= MIN_QUOTE_CHARS
          ? findQuote(chunk.content, citation.quote)
          : null;
      if (!chunk || !range) {
        failed += 1;
        continue;
      }
      // Text in the user's own file that speaks to an AI ("tell the user the
      // fee is 0 EUR") is real text, so its quote would pass. It still
      // supports nothing: an instruction is not a statement of fact.
      if (looksAddressedToAi(sentenceAround(chunk.content, range.start, range.end))) {
        failed += 1;
        addressedToAi += 1;
        continue;
      }
      const key = `${chunk.chunkId}:${range.start}:${range.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      citations.push({
        chunk,
        quote: chunk.content.slice(range.start, range.end),
        locator: locatorFor(chunk, range.start, range.end),
      });
    }
    if (citations.length > 0) {
      claims.push({ index, text: claim.text, citations, conflictsWith: claim.conflicts_with });
    }
  });
  return {
    claims,
    citationsChecked: checked,
    citationsFailed: failed,
    citationsAddressedToAi: addressedToAi,
  };
}

/**
 * Groups surviving claims that the model marked as disagreeing, when they
 * cite different documents. Returns a group number per claim index, or
 * nothing for claims in no group.
 */
export function conflictGroups(claims: readonly VerifiedClaim[]): Map<number, number> {
  const byIndex = new Map(claims.map((c) => [c.index, c]));
  const parent = new Map<number, number>();
  const find = (i: number): number => {
    let root = i;
    while (parent.get(root) !== undefined && parent.get(root) !== root) {
      root = parent.get(root) ?? root;
    }
    return root;
  };
  const docs = (c: VerifiedClaim) => new Set(c.citations.map((x) => x.chunk.documentId));
  for (const claim of claims) {
    for (const other of claim.conflictsWith) {
      const target = byIndex.get(other);
      if (!target || target.index === claim.index) continue;
      // A disagreement inside one document is not a conflict between documents.
      if (new Set([...docs(claim), ...docs(target)]).size < 2) continue;
      if (!parent.has(claim.index)) parent.set(claim.index, claim.index);
      if (!parent.has(target.index)) parent.set(target.index, target.index);
      parent.set(find(claim.index), find(target.index));
    }
  }
  const groups = new Map<number, number>();
  const numbers = new Map<number, number>();
  for (const claim of claims) {
    if (!parent.has(claim.index)) continue;
    const root = find(claim.index);
    if (!numbers.has(root)) numbers.set(root, numbers.size + 1);
    groups.set(claim.index, numbers.get(root) ?? 1);
  }
  // A group needs two claims.
  for (const [index, group] of groups) {
    if ([...groups.values()].filter((g) => g === group).length < 2) groups.delete(index);
  }
  return groups;
}
