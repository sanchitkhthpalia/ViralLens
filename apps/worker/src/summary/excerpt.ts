import { neutralizeTags } from '@docchat/llm';
import { estimateTokens } from '../ingest/text';

/** The whole excerpt, document block and headings included, stays under this. */
export const EXCERPT_MAX_TOKENS = 3000;
// Every section gets at least this much of its opening, while the budget lasts.
const MIN_SECTION_TOKENS = 60;
// Tokens for the <document> tags and newlines around the text.
const WRAPPER_TOKENS = 10;

export interface ExcerptChunk {
  headingPath: string[];
  content: string;
}

/** The first words of text that fit in `budget` tokens. */
function opening(text: string, budget: number): string {
  if (estimateTokens(text) <= budget) return text;
  const words = text.split(/\s+/);
  let low = 0;
  let high = words.length;
  // Longest prefix within budget, by binary search over the word count.
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(`${words.slice(0, mid).join(' ')} …`) <= budget) low = mid;
    else high = mid - 1;
  }
  return low === 0 ? '' : `${words.slice(0, low).join(' ')} …`;
}

/**
 * The excerpt a summary is written from: each section's heading and the
 * opening of its text, in document order, wrapped in one <document> block.
 * The budget is shared evenly among sections, so a long first section can't
 * crowd out the rest; a document without headings gets its opening. Never
 * over maxTokens, by estimateTokens (the chunker's own count).
 */
export function buildExcerpt(
  chunks: readonly ExcerptChunk[],
  maxTokens: number = EXCERPT_MAX_TOKENS,
): string {
  const sections: { heading: string; text: string }[] = [];
  for (const chunk of chunks) {
    // Escaped first, so the token counts below are of the text as sent.
    const heading = neutralizeTags(chunk.headingPath.join(' > '), 'document');
    const content = neutralizeTags(chunk.content, 'document');
    const last = sections.at(-1);
    if (last && last.heading === heading) {
      // Only the opening is used; one more chunk is plenty to draw from.
      if (estimateTokens(last.text) < maxTokens) last.text += `\n${content}`;
    } else {
      sections.push({ heading, text: content });
    }
  }

  let budget = maxTokens - WRAPPER_TOKENS;
  const parts: string[] = [];
  for (let i = 0; i < sections.length && budget > 0; i++) {
    const section = sections[i];
    if (!section) break;
    const share = Math.max(MIN_SECTION_TOKENS, Math.floor(budget / (sections.length - i)));
    const heading = section.heading ? `## ${section.heading}` : '';
    const headingTokens = heading ? estimateTokens(heading) + 1 : 0;
    if (headingTokens >= Math.min(share, budget)) break;
    const text = opening(section.text, Math.min(share, budget) - headingTokens - 1);
    const part = [heading, text].filter(Boolean).join('\n');
    if (!part) continue;
    parts.push(part);
    // The parts are joined with blank lines: count them too.
    budget -= estimateTokens(part) + 1;
  }
  return `<document>\n${parts.join('\n\n')}\n</document>`;
}
