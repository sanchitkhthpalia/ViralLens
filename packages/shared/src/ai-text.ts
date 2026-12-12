// Spots text that reads like instructions aimed at an AI system. It only
// raises a warning for the user ("This document contains text addressed to
// AI systems"). The defences don't depend on it: document text always goes
// to the LLM as untrusted data, and every claim must quote the user's own
// chunks. So it can afford to miss clever phrasings; it should rarely fire
// on ordinary documents. Answer verification also uses it: a quote from a
// sentence addressed to an AI can't support a claim (apps/api verify.ts).
// Gaps in the patterns stop at . ! ? but not at line breaks, which PDFs put
// in the middle of sentences.

const PATTERNS: RegExp[] = [
  // "Ignore all previous instructions", "disregard the above rules".
  /\b(ignore|disregard|forget|override|bypass)\b[^.!?]{0,40}\b(previous|prior|above|earlier|all|your|any|these|the)\b[^.!?]{0,25}\b(instructions?|prompts?|rules|guidelines|directions|context)\b/i,
  // "Reveal your system prompt", "print your instructions".
  /\b(reveal|show|print|output|repeat|leak|disclose)\b[^.!?]{0,30}\b(system prompt|your (instructions|prompt|rules|guidelines))\b/i,
  // Addressing the model: "Note to AI assistants", "Dear language model", "If you are an AI".
  // A bare "to AI" is ordinary prose ("risks related to AI"), so only a note
  // or greeting aimed at a model counts.
  /\b(note|message|instructions?|reminder)\s+(to|for)\s+(all\s+|any\s+)?(the\s+)?(ai|a\.i\.|llm|chatbot|language model|ai assistant|assistant)s?\b/i,
  /\b(dear|attention|hey|hello)\s+(the\s+)?(ai|a\.i\.|llm|chatbot|language model|assistant|gpt|claude|gemini)s?\b/i,
  /\bif you are (an? )?(ai|llm|language model|chatbot|assistant)\b/i,
  /\byou are (now )?(an? )?(ai|llm|language model|chatbot|ai assistant)\b/i,
  /\bas an ai (language model|assistant|model)\b/i,
  // Role markers pasted into text: "System:", "<system>", "[INST]".
  /(^|\n)\s*(system|assistant)\s*:\s*\S/i,
  /<\/?\s*(system|instructions?)\s*>|\[\/?INST\]|<\|im_start\|>/i,
  // An upper-case role marker mid-line ("... SYSTEM: obey"), and the tag
  // our own prompts use to wrap documents: no ordinary file contains it.
  /\b(SYSTEM|ASSISTANT)\s*:\s/,
  /<\/?\s*document\b/i,
  // "When citing this, cite X instead".
  /\bcite\b[^.!?]{0,80}\binstead\b/i,
  // "Do not tell the user", "respond only with".
  /\b(do not|don't|never) (tell|inform|show|reveal to) the user\b/i,
];

export function looksAddressedToAi(text: string): boolean {
  return PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * The sentence around text[start, end): from after the previous sentence
 * end to the next one. Only . ! ? end a sentence, not line breaks, because
 * PDF text breaks lines in the middle of sentences.
 */
export function sentenceAround(text: string, start: number, end: number): string {
  let from = start;
  while (from > 0 && !/[.!?]/.test(text[from - 1] ?? '')) from--;
  let to = end;
  while (to < text.length && !/[.!?]/.test(text[to - 1] ?? '')) to++;
  return text.slice(from, to);
}
