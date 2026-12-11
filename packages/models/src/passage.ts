/**
 * The text the embedder and the reranker read for a chunk: its heading
 * path, then its content. The path gives a chunk from deep in a document the
 * context its own text lacks. The stored content, which quotes are checked
 * against, stays as it is.
 */
export function passageText(chunk: { headingPath: readonly string[]; content: string }): string {
  return chunk.headingPath.length > 0
    ? `${chunk.headingPath.join(' > ')}\n\n${chunk.content}`
    : chunk.content;
}
