import type { SuggestionReason } from './versions';

export type FileKind = 'pdf' | 'docx' | 'txt';
export type VersionStatus = 'queued' | 'processing' | 'ready' | 'failed';
export type SummaryStatus = 'none' | 'pending' | 'waiting' | 'done' | 'failed';

/** What a summary sorts documents into. */
export const DOCUMENT_TYPES = [
  'contract',
  'policy',
  'manual',
  'report',
  'letter',
  'invoice',
  'form',
  'notes',
  'article',
  'other',
] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export const MIME_TYPES: Record<FileKind, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain',
};

export const TITLE_MAX_LENGTH = 200;

export interface VersionDto {
  id: string;
  versionNumber: number;
  isCurrent: boolean;
  status: VersionStatus;
  /** User-safe text only. */
  errorMessage: string | null;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  pageCount: number | null;
  createdAt: string;
  /**
   * pending: being written. waiting: the daily LLM limit was reached, it
   * will be written tomorrow. none: summaries are off.
   */
  summaryStatus: SummaryStatus;
  summary: string | null;
  topics: string[];
  documentType: string | null;
  suggestedQuestions: string[];
  /** Show "This document contains text addressed to AI systems". */
  mentionsAi: boolean;
}

export interface DocumentDto {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** Newest first. */
  versions: VersionDto[];
  /**
   * A document this one is probably a new version of. The user chooses:
   * POST /documents/:id/merge to make it a new version, or
   * POST /documents/:id/keep-separate.
   */
  suggestion: { documentId: string; title: string; reasons: SuggestionReason[] } | null;
}

export interface DocumentResponse {
  document: DocumentDto;
}

export interface DocumentListResponse {
  documents: DocumentDto[];
}

/** Ingestion progress of a document's newest version. */
export interface DocumentStatusResponse {
  documentId: string;
  versionId: string;
  versionNumber: number;
  status: VersionStatus;
  stage: string | null;
  pagesDone: number;
  pagesTotal: number | null;
  errorMessage: string | null;
}

/** GET /documents/:id/delete-preview: what deleting will remove. */
export interface DeletePreviewResponse {
  versions: number;
  bytes: number;
  /** Answers that cited the document and will be replaced by the removal marker. */
  answers: number;
}

export interface UsageResponse {
  storage: { usedBytes: number; limitBytes: number };
  documents: { count: number; limit: number };
  maxFileBytes: number;
}

/** Codes the UI can branch on. The message is always shown as-is. */
export type UploadErrorCode =
  | 'no_file'
  | 'invalid_upload'
  | 'invalid_title'
  | 'file_too_large'
  | 'empty_file'
  | 'unsupported_type'
  | 'text_not_utf8'
  | 'storage_quota'
  | 'document_quota'
  | 'global_storage_full'
  | 'rate_limited'
  | 'document_not_found';

const minutes = (seconds: number): string => {
  const m = Math.max(1, Math.ceil(seconds / 60));
  return `${m} minute${m === 1 ? '' : 's'}`;
};

/** Formats bytes as MB with at most one decimal: "12 MB", "0.4 MB". */
export function formatMegabytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  const rounded = mb >= 10 ? Math.round(mb) : Math.round(mb * 10) / 10;
  return `${rounded} MB`;
}

export const UPLOAD_MESSAGES = {
  noFile: 'Choose a file to upload.',
  invalidUpload: 'The upload could not be read. Please try again with one file.',
  fileTooLarge: (limitMb: number) =>
    `That file is larger than ${limitMb} MB. Try a smaller file, or split it into parts.`,
  emptyFile: 'That file is empty.',
  invalidTitle: `Titles can be up to ${TITLE_MAX_LENGTH} characters.`,
  unsupportedType:
    "DocChat can read PDF, Word (.docx) and plain text files. This file doesn't look like any of those.",
  textNotUtf8:
    "This text file isn't saved as UTF-8, so DocChat can't read it. Save it as UTF-8 and upload it again.",
  storageQuota: (usedBytes: number, limitBytes: number) =>
    `This file would take you past your ${formatMegabytes(limitBytes)} storage limit ` +
    `(${formatMegabytes(usedBytes)} used). Delete a document to make room.`,
  documentQuota: (limit: number) =>
    `You've reached the limit of ${limit} documents. Delete one to upload another.`,
  globalStorageFull:
    "DocChat's free storage is full right now, so uploads are paused. Please try again later.",
  rateLimited: (retryAfterSeconds: number) =>
    `You've uploaded a lot of files in a short time. Please try again in ${minutes(retryAfterSeconds)}.`,
} as const;

export const DOCUMENT_MESSAGES = {
  notFound: 'Document not found.',
  versionNotFound: 'That version of the document was not found.',
  mergeTargetNotFound: 'The document to add this version to was not found.',
  mergeSameDocument: "A document can't be a new version of itself.",
  mergeHasVersions:
    'This document already has several versions, so it can only be kept separate. Upload the file again as a new version instead.',
} as const;
