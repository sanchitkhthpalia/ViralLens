import type { documents } from '@docchat/db';
import type { DocumentDto, VersionDto } from '@docchat/shared';

export function toVersionDto(v: documents.Version): VersionDto {
  return {
    id: v.id,
    versionNumber: v.versionNumber,
    isCurrent: v.isCurrent,
    status: v.status,
    errorMessage: v.errorMessage,
    filename: v.filename,
    mimeType: v.mimeType,
    sizeBytes: v.sizeBytes,
    pageCount: v.pageCount,
    createdAt: v.createdAt.toISOString(),
    summaryStatus: v.summaryStatus,
    summary: v.summary,
    topics: [...v.topics],
    documentType: v.documentType,
    suggestedQuestions: [...v.suggestedQuestions],
    mentionsAi: v.mentionsAi,
  };
}

export function toDocumentDto(d: documents.DocumentRecord): DocumentDto {
  return {
    id: d.id,
    title: d.title,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
    versions: d.versions.map(toVersionDto),
    suggestion: d.suggestion
      ? {
          documentId: d.suggestion.documentId,
          title: d.suggestion.title,
          reasons: [...d.suggestion.reasons],
        }
      : null,
  };
}

/** Keeps the last path segment, drops control characters, caps the length. */
export function cleanFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const visible = [...base.normalize('NFC')].filter((c) => {
    const code = c.charCodeAt(0);
    return code >= 0x20 && code !== 0x7f;
  });
  return visible.join('').trim().slice(0, 255) || 'document';
}

/** The filename without its extension, as a default title. */
export function titleFromFilename(filename: string, maxLength: number): string {
  const dot = filename.lastIndexOf('.');
  const stem = dot > 0 ? filename.slice(0, dot) : filename;
  return (stem.trim() || filename).slice(0, maxLength);
}

/**
 * Content-Disposition for a download. An ASCII fallback for old clients, and
 * the exact name as RFC 5987 filename*.
 */
export function attachmentHeader(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
