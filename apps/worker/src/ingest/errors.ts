/**
 * A failure the user can act on. Its message is shown as-is, so it never
 * contains parser output or document text. Retrying won't help, so the job
 * is not retried.
 */
export class IngestError extends Error {
  override name = 'IngestError';
  constructor(
    readonly userMessage: string,
    /** Short reason for logs. */
    readonly reason: string,
  ) {
    super(reason);
  }
}

export const INGEST_MESSAGES = {
  passwordProtected: 'This PDF is password-protected. Remove the password and upload it again.',
  unreadablePdf:
    "We couldn't read this PDF. It may be damaged. Try exporting it again and uploading the new file.",
  unreadableDocx:
    "We couldn't read this Word document. It may be damaged. Try saving it again and uploading the new file.",
  docxTooLarge:
    'This Word document is too large to process once unpacked. Try splitting it into smaller files.',
  tooManyPages: (pages: number, max: number) =>
    `This PDF has ${pages} pages. DocChat can read up to ${max} pages per document. Try splitting it into parts.`,
  tooManyScannedPages: (pages: number, max: number) =>
    `This PDF has ${pages} scanned pages. DocChat can read text from up to ${max} scanned pages per document. Try splitting it into parts.`,
  noText: "We couldn't find any text in this document.",
  scannedOcrDisabled:
    "This looks like a scanned document, and text recognition is turned off, so we couldn't read it.",
} as const;
