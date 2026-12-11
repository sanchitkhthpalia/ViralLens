// Spotting an upload that is probably a new version of a document the user
// already has. Three signals: the file name, the title, and (after
// ingestion) how close the opening chunks are in embedding space. Names
// alone are weak ("contract.pdf" is common), so when content is known it
// decides, and a name match only lowers the bar.

export type SuggestionReason = 'filename' | 'title' | 'content';

/** Name similarity that counts as a match. Dice over character bigrams. */
export const NAME_MATCH = 0.8;
/** With a name match, content this close is enough. */
export const CONTENT_MATCH_WITH_NAME = 0.8;
/** Without one, content has to be nearly the same. */
export const CONTENT_MATCH_ALONE = 0.95;
/** Below NAME_MATCH but at least this, a name still supports a content match. */
const NAME_HINT = 0.6;

// Words people add to file names to mark a version, and dates.
const VERSION_WORDS =
  /\b(v|ver|version|rev|revision|draft|final|copy|updated|update|new|old|latest|edited)\s*\d*\b/g;
const DATES = /\b(\d{4}[-_. ]?\d{2}[-_. ]?\d{2}|\d{2}[-_. ]\d{2}[-_. ]\d{4})\b/g;

/** Lower case, no extension, no version words or dates, words split on punctuation. */
export function normalizeName(name: string): string {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 && name.length - dot <= 5 ? name.slice(0, dot) : name;
  return stem
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\(\d+\)/g, ' ')
    .replace(/[_\-.]+/g, ' ')
    .replace(DATES, ' ')
    .replace(VERSION_WORDS, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function bigrams(text: string): Map<string, number> {
  const grams = new Map<string, number>();
  const padded = ` ${text} `;
  for (let i = 0; i < padded.length - 1; i++) {
    const gram = padded.slice(i, i + 2);
    grams.set(gram, (grams.get(gram) ?? 0) + 1);
  }
  return grams;
}

/** Dice coefficient over character bigrams of the normalized names, 0 to 1. */
export function nameSimilarity(a: string, b: string): number {
  const x = normalizeName(a);
  const y = normalizeName(b);
  if (x.length === 0 || y.length === 0) return 0;
  if (x === y) return 1;
  const gx = bigrams(x);
  const gy = bigrams(y);
  let shared = 0;
  let total = 0;
  for (const [gram, n] of gx) {
    shared += Math.min(n, gy.get(gram) ?? 0);
    total += n;
  }
  for (const n of gy.values()) total += n;
  return (2 * shared) / total;
}

export interface VersionCandidate {
  documentId: string;
  title: string;
  /** File name of the candidate's newest version. */
  filename: string;
  /** Cosine similarity of the opening chunks, or null when not known yet. */
  contentSimilarity: number | null;
}

export interface VersionMatch {
  documentId: string;
  reasons: SuggestionReason[];
}

/** The most likely earlier version among the candidates, or null. */
export function bestVersionMatch(
  upload: { title: string; filename: string },
  candidates: readonly VersionCandidate[],
): VersionMatch | null {
  let best: (VersionMatch & { score: number }) | null = null;
  for (const c of candidates) {
    const filename = nameSimilarity(upload.filename, c.filename);
    const title = nameSimilarity(upload.title, c.title);
    const name = Math.max(filename, title);
    const content = c.contentSimilarity;
    const matches =
      content === null
        ? name >= NAME_MATCH
        : content >= CONTENT_MATCH_ALONE ||
          (name >= NAME_HINT && content >= CONTENT_MATCH_WITH_NAME);
    if (!matches) continue;
    const reasons: SuggestionReason[] = [];
    if (filename >= NAME_MATCH) reasons.push('filename');
    if (title >= NAME_MATCH) reasons.push('title');
    if (content !== null && content >= CONTENT_MATCH_WITH_NAME) reasons.push('content');
    const score = name + (content ?? 0);
    if (!best || score > best.score) best = { documentId: c.documentId, reasons, score };
  }
  return best ? { documentId: best.documentId, reasons: best.reasons } : null;
}
