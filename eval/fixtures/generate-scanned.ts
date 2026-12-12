// Writes eval/docs/scanned-cdc-temperatures.pdf: page 13 of the CDC toolkit
// as a scanned page, an image with no text layer, so the worker has to OCR it.
// Run from the repo root:
//   npx tsx eval/fixtures/generate-scanned.ts
//
// The page is rendered at 150 DPI, turned to grey and tilted by half a degree
// like a sheet fed through a scanner, then saved as a JPEG inside a PDF
// written by hand. pdfjs-dist and @napi-rs/canvas are the worker's own
// dependencies, so nothing new is installed.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const SOURCE = 'eval/docs/cdc-vaccine-storage-toolkit.pdf';
const PAGE = 13;
const OUT = 'eval/docs/scanned-cdc-temperatures.pdf';
const DPI = 150;
const TILT_DEGREES = 0.5;

const require = createRequire(path.resolve('apps/worker/package.json'));

async function renderPage(): Promise<{ jpeg: Buffer; width: number; height: number; points: [number, number] }> {
  const pdfjs = (await import(
    require.resolve('pdfjs-dist/legacy/build/pdf.mjs')
  )) as typeof import('pdfjs-dist/legacy/build/pdf.mjs');
  const { createCanvas } = (await import(
    require.resolve('@napi-rs/canvas')
  )) as typeof import('@napi-rs/canvas');
  const root = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(readFileSync(SOURCE)),
    standardFontDataUrl: `${path.join(root, 'standard_fonts')}${path.sep}`,
    cMapUrl: `${path.join(root, 'cmaps')}${path.sep}`,
    wasmUrl: `${path.join(root, 'wasm')}${path.sep}`,
    disableFontFace: true,
    verbosity: 0,
  }).promise;
  const page = await doc.getPage(PAGE);
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: DPI / 72 });
  const width = Math.ceil(viewport.width);
  const height = Math.ceil(viewport.height);

  const flat = createCanvas(width, height);
  const flatContext = flat.getContext('2d');
  flatContext.fillStyle = '#ffffff';
  flatContext.fillRect(0, 0, width, height);
  await page.render({ canvas: flat, canvasContext: flatContext, viewport }).promise;

  const scan = createCanvas(width, height);
  const context = scan.getContext('2d');
  context.fillStyle = '#f4f4f1';
  context.fillRect(0, 0, width, height);
  context.translate(width / 2, height / 2);
  context.rotate((TILT_DEGREES * Math.PI) / 180);
  context.translate(-width / 2, -height / 2);
  context.filter = 'grayscale(1) contrast(1.1)';
  context.drawImage(flat, 0, 0);

  return {
    jpeg: await scan.encode('jpeg', 80),
    width,
    height,
    points: [base.width, base.height],
  };
}

/** One page whose only content is the image, scaled to the page size. */
function imagePdf(image: { jpeg: Buffer; width: number; height: number; points: [number, number] }): Buffer {
  const [pw, ph] = image.points.map((n) => Number(n.toFixed(2))) as [number, number];
  const content = `q ${pw} 0 0 ${ph} 0 0 cm /Scan Do Q`;
  const parts: Buffer[] = [];
  const offsets: number[] = [];
  let length = 0;
  const push = (chunk: string | Buffer) => {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'latin1') : chunk;
    parts.push(bytes);
    length += bytes.length;
  };
  const object = (n: number, body: string | Buffer[]) => {
    offsets[n] = length;
    push(`${n} 0 obj\n`);
    if (typeof body === 'string') push(body);
    else body.forEach(push);
    push('\nendobj\n');
  };

  push('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n');
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  object(
    3,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Scan 5 0 R >> >> /Contents 4 0 R >>`,
  );
  object(4, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  object(5, [
    Buffer.from(
      `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${image.jpeg.length} >>\nstream\n`,
      'latin1',
    ),
    image.jpeg,
    Buffer.from('\nendstream', 'latin1'),
  ]);

  const xref = length;
  push(`xref\n0 6\n0000000000 65535 f \n`);
  for (let n = 1; n <= 5; n++) {
    push(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`);
  }
  push(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(parts);
}

const image = await renderPage();
writeFileSync(OUT, imagePdf(image));
console.log(`Wrote ${OUT}: ${image.width}x${image.height} px, ${Math.round(image.jpeg.length / 1024)} KB image`);
