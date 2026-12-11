import { z } from 'zod';

export const INGEST_QUEUE = 'ingest';

/**
 * Payload of an ingestion job. IDs only: no file names, no content. pg-boss
 * stores it in its own tables, which have no RLS.
 */
export const ingestJobSchema = z.strictObject({
  userId: z.uuid(),
  documentId: z.uuid(),
  versionId: z.uuid(),
  ingestionJobId: z.uuid(),
});
export type IngestJob = z.infer<typeof ingestJobSchema>;

export const SUMMARY_QUEUE = 'summarize';

/** Payload of a summary job. IDs only, like ingestion. */
export const summaryJobSchema = z.strictObject({
  userId: z.uuid(),
  versionId: z.uuid(),
});
export type SummaryJob = z.infer<typeof summaryJobSchema>;
