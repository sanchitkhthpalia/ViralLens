export interface ZipEntry {
  name: string;
  compressedSize: number;
  /** As declared in the central directory. A hostile file can lie about it. */
  uncompressedSize: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_MIN_SIZE = 22;
const MAX_COMMENT = 0xffff;

/**
 * Lists a ZIP archive's entries from its central directory, without
 * decompressing anything. Returns null for anything malformed or ZIP64
 * (which a document under our size limit doesn't need).
 */
export function readZipDirectory(bytes: Uint8Array): ZipEntry[] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  if (bytes.length < EOCD_MIN_SIZE) {
    return null;
  }

  // The end-of-central-directory record is at the end, after an optional comment.
  const lowest = Math.max(0, bytes.length - EOCD_MIN_SIZE - MAX_COMMENT);
  let eocd = -1;
  for (let i = bytes.length - EOCD_MIN_SIZE; i >= lowest; i--) {
    if (u32(i) === EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    return null;
  }
  const entryCount = u16(eocd + 10);
  const directorySize = u32(eocd + 12);
  const directoryOffset = u32(eocd + 16);
  if (entryCount === 0xffff || directoryOffset === 0xffffffff) {
    return null;
  }
  if (directoryOffset + directorySize > eocd) {
    return null;
  }

  const decoder = new TextDecoder();
  const entries: ZipEntry[] = [];
  let pos = directoryOffset;
  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > eocd || u32(pos) !== CENTRAL_SIGNATURE) {
      return null;
    }
    const compressedSize = u32(pos + 20);
    const uncompressedSize = u32(pos + 24);
    const nameLength = u16(pos + 28);
    const extraLength = u16(pos + 30);
    const commentLength = u16(pos + 32);
    const nameStart = pos + 46;
    if (nameStart + nameLength > eocd || uncompressedSize === 0xffffffff) {
      return null;
    }
    entries.push({
      name: decoder.decode(bytes.subarray(nameStart, nameStart + nameLength)),
      compressedSize,
      uncompressedSize,
    });
    pos = nameStart + nameLength + extraLength + commentLength;
  }
  return entries;
}
