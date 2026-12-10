import type { FileKind } from '@docchat/shared';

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
const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_MIN_SIZE = 22;
const MAX_COMMENT = 0xffff;

/**
 * A DOCX is a ZIP whose central directory lists [Content_Types].xml and
 * word/document.xml. Reads only the central directory, never decompresses,
 * and rejects anything malformed instead of guessing.
 */
function isDocx(bytes: Buffer): boolean {
  const names = zipEntryNames(bytes);
  return names !== null && names.has('[Content_Types].xml') && names.has('word/document.xml');
}

function zipEntryNames(bytes: Buffer): Set<string> | null {
  // The end-of-central-directory record is at the end, after an optional comment.
  const lowest = Math.max(0, bytes.length - EOCD_MIN_SIZE - MAX_COMMENT);
  let eocd = -1;
  for (let i = bytes.length - EOCD_MIN_SIZE; i >= lowest; i--) {
    if (bytes.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    return null;
  }
  const entryCount = bytes.readUInt16LE(eocd + 10);
  const directorySize = bytes.readUInt32LE(eocd + 12);
  const directoryOffset = bytes.readUInt32LE(eocd + 16);
  // 0xFFFF / 0xFFFFFFFF mean ZIP64, which a DOCX under our size limit doesn't need.
  if (entryCount === 0xffff || directoryOffset === 0xffffffff) {
    return null;
  }
  if (directoryOffset + directorySize > eocd) {
    return null;
  }

  const names = new Set<string>();
  let pos = directoryOffset;
  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > eocd || bytes.readUInt32LE(pos) !== CENTRAL_SIGNATURE) {
      return null;
    }
    const nameLength = bytes.readUInt16LE(pos + 28);
    const extraLength = bytes.readUInt16LE(pos + 30);
    const commentLength = bytes.readUInt16LE(pos + 32);
    const nameStart = pos + 46;
    if (nameStart + nameLength > eocd) {
      return null;
    }
    names.add(bytes.toString('utf8', nameStart, nameStart + nameLength));
    pos = nameStart + nameLength + extraLength + commentLength;
  }
  return names;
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
