import { MIME_TYPES } from '@docchat/shared';
import { chunkDocument, type ChunkDraft, type ChunkOptions } from './chunker';
import { parseDocx } from './docx';
import { IngestError, INGEST_MESSAGES } from './errors';
import { parsePdf } from './pdf';
import { parseTxt } from './txt';
import type { ParsedDocument, ProgressFn } from './types';

export interface PipelineOptions {
  ocrEnabled: boolean;
  ocrDpi: number;
  maxPages: number;
  maxOcrPages: number;
  chunk: ChunkOptions;
  onProgress: ProgressFn;
}

export interface PipelineResult {
  chunks: ChunkDraft[];
  pageCount: number | null;
  ocrPages: number[];
}

/** Parses a stored file by its detected type (set at upload) and chunks it. */
export async function runPipeline(
  bytes: Buffer,
  mimeType: string,
  options: PipelineOptions,
): Promise<PipelineResult> {
  let parsed: ParsedDocument;
  if (mimeType === MIME_TYPES.pdf) {
    parsed = await parsePdf(bytes, options);
  } else if (mimeType === MIME_TYPES.docx) {
    parsed = await parseDocx(bytes);
  } else if (mimeType === MIME_TYPES.txt) {
    parsed = parseTxt(bytes);
  } else {
    throw new IngestError(INGEST_MESSAGES.noText, 'unknown_mime');
  }
  await options.onProgress({
    stage: 'chunking',
    pagesDone: parsed.pageCount ?? 0,
    pagesTotal: parsed.pageCount,
  });
  const chunks = chunkDocument(parsed, options.chunk);
  if (chunks.length === 0) {
    throw new IngestError(INGEST_MESSAGES.noText, 'no_chunks');
  }
  return { chunks, pageCount: parsed.pageCount, ocrPages: parsed.ocrPages };
}
