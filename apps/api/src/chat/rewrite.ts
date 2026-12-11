/**
 * Whether a question refers back to earlier turns, so it needs rewriting
 * into a standalone query before search. A question that stands on its own
 * skips the rewrite call, which saves free-tier quota. It errs toward
 * rewriting: an extra call costs a little quota, a missed one gives a poor
 * search.
 */

// Pronouns and demonstratives that point back.
const POINTING = /\b(it|its|this|that|these|those|they|them|their|he|him|his|she|her)\b/i;
// "the second one", "that clause", "the same section", "the above".
const REFERENCE =
  /\b(the|that|this|those|these)\s+(first|second|third|fourth|fifth|last|previous|next|other|same|former|latter|above|one|ones|clause|section|paragraph|item|point|part|amount|date|document|rule|term)\b/i;
// Follow-up openers: "and the deposit?", "what about pets?", "why?", "more".
const FOLLOW_UP =
  /^(and|but|also|so|then|what about|how about|why|why not|more|tell me more|explain|which one|what else)\b/i;

export function needsRewrite(question: string): boolean {
  const text = question.trim();
  if (FOLLOW_UP.test(text)) return true;
  if (REFERENCE.test(text) || POINTING.test(text)) return true;
  // Very short questions ("Pets?", "And in 2025?") lean on context.
  return text.split(/\s+/).length <= 2;
}

/** Messages sent with a rewrite: never more than this many. */
export const MAX_REWRITE_TURNS = 3;
