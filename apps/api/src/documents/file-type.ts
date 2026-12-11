import { readZipDirectory, type FileKind } from '@docchat/shared';

export type DetectResult =
  { ok: true; kind: FileKind } | { ok: false; reason: 'empty' | 'unsupported' | 'text_not_utf8' };

// The PDF spec lets a header sit after up to 1024 bytes of junk, and real
// files do this (some generators and email gateways prepend bytes).
const PDF_HEADER_SEARCH_BYTES = 1024;

/**
 * Decides the file type from its bytes alone. The extension and the
 * browser's Content-Type are ignored: both are under the uploader's control.
 */
export function detectFileType(bytes: Buffer): DetectResult {
  if (bytes.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  if (bytes.subarray(0, PDF_HEADER_SEARCH_BYTES).includes('%PDF-')) {
    return { ok: true, kind: 'pdf' };
  }
  if (bytes.subarray(0, 4).equals(ZIP_LOCAL_HEADER)) {
    return isDocx(bytes) ? { ok: true, kind: 'docx' } : { ok: false, reason: 'unsupported' };
  }
  return looksLikeText(bytes);
}

const ZIP_LOCAL_HEADER = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

/** A DOCX is a ZIP whose directory lists [Content_Types].xml and word/document.xml. */
function isDocx(bytes: Buffer): boolean {
  const names = new Set(readZipDirectory(bytes)?.map((entry) => entry.name));
  return names.has('[Content_Types].xml') && names.has('word/document.xml');
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** Plain text: valid UTF-8 (a BOM is fine) with no NUL bytes, which binary files have. */
function looksLikeText(bytes: Buffer): DetectResult {
  if (bytes.includes(0)) {
    // UTF-16 text is full of NULs too. Tell the user how to fix it.
    const bom = bytes.subarray(0, 2);
    const utf16 = bom.equals(Buffer.from([0xff, 0xfe])) || bom.equals(Buffer.from([0xfe, 0xff]));
    return { ok: false, reason: utf16 ? 'text_not_utf8' : 'unsupported' };
  }
  try {
    utf8.decode(bytes);
  } catch {
    return { ok: false, reason: 'text_not_utf8' };
  }
  return { ok: true, kind: 'txt' };
}
