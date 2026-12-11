import type { CitationDto } from '@docchat/shared';
import { formatDate } from './format';

/** "page 4", "pages 4-5", or "Termination, paragraph 2". */
export function locatorLabel(citation: CitationDto): string | null {
  const locator = citation.locator;
  if (!locator) return null;
  if (locator.kind === 'page') {
    return locator.pageStart === locator.pageEnd
      ? `page ${locator.pageStart}`
      : `pages ${locator.pageStart}-${locator.pageEnd}`;
  }
  const paragraphs =
    locator.paragraphStart === locator.paragraphEnd
      ? `paragraph ${locator.paragraphStart}`
      : `paragraphs ${locator.paragraphStart}-${locator.paragraphEnd}`;
  return locator.section ? `${locator.section}, ${paragraphs}` : paragraphs;
}

/** "Lease, v2, uploaded 3 Dec 2026". */
export function sourceLabel(citation: CitationDto): string {
  if (!citation.documentName) return 'Deleted document';
  const parts = [citation.documentName];
  if (citation.versionNumber !== null) parts.push(`v${citation.versionNumber}`);
  if (citation.uploadedAt) parts.push(`uploaded ${formatDate(citation.uploadedAt)}`);
  return parts.join(', ');
}

export const fileUrl = (citation: CitationDto) =>
  citation.documentId && citation.versionId
    ? `/api/documents/${citation.documentId}/versions/${citation.versionId}/file`
    : null;
