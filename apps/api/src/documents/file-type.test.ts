import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectFileType } from './file-type';

const fixture = (name: string) =>
  readFileSync(path.join(import.meta.dirname, '../../test/fixtures', name));

describe('detectFileType', () => {
  it('recognises real PDF, DOCX and TXT files', () => {
    expect(detectFileType(fixture('lease.pdf'))).toEqual({ ok: true, kind: 'pdf' });
    expect(detectFileType(fixture('lease.docx'))).toEqual({ ok: true, kind: 'docx' });
    expect(detectFileType(fixture('lease.txt'))).toEqual({ ok: true, kind: 'txt' });
  });

  it('finds a PDF header after leading junk, as the spec allows', () => {
    const bytes = Buffer.concat([Buffer.alloc(200, 0x20), fixture('lease.pdf')]);
    expect(detectFileType(bytes)).toEqual({ ok: true, kind: 'pdf' });
  });

  it('rejects other ZIP formats, such as ODT', () => {
    expect(detectFileType(fixture('lease.odt'))).toEqual({ ok: false, reason: 'unsupported' });
  });

  it('rejects a truncated DOCX instead of guessing', () => {
    const docx = fixture('lease.docx');
    const truncated = docx.subarray(0, docx.length - 30);
    expect(detectFileType(truncated)).toEqual({ ok: false, reason: 'unsupported' });
  });

  it('ignores the name: a PNG renamed to .pdf is still not a PDF', () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    expect(detectFileType(png)).toEqual({ ok: false, reason: 'unsupported' });
  });

  it('rejects empty files', () => {
    expect(detectFileType(Buffer.alloc(0))).toEqual({ ok: false, reason: 'empty' });
  });

  it('accepts UTF-8 text with a BOM and non-Latin characters', () => {
    const text = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('Miete: 1.200 € – 東京'),
    ]);
    expect(detectFileType(text)).toEqual({ ok: true, kind: 'txt' });
  });

  it('asks for UTF-8 when text is UTF-16 or Latin-1', () => {
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('rent', 'utf16le')]);
    expect(detectFileType(utf16)).toEqual({ ok: false, reason: 'text_not_utf8' });
    expect(detectFileType(Buffer.from('caf\xe9', 'latin1'))).toEqual({
      ok: false,
      reason: 'text_not_utf8',
    });
  });

  it('rejects binary data', () => {
    expect(detectFileType(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x00]))).toEqual({
      ok: false,
      reason: 'unsupported',
    });
  });
});
