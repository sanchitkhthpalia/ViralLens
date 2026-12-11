// Regenerates the ingestion fixtures. Run from the repo root:
//   npx tsx apps/worker/test/fixtures/generate.ts [--long <dir>]
// Needs Docker: PDFs are made by LibreOffice (tools/Dockerfile.libreoffice)
// from DOCX files built here, so they look like real office exports.
// --long writes a ~150-page PDF and a 30-page scanned PDF (the OCR page limit) to <dir> for the
// memory measurement; those are not committed.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AlignmentType,
  Document,
  Footer,
  HeadingLevel,
  ImageRun,
  Packer,
  PageBreak,
  PageNumber,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';

const FIXTURES = import.meta.dirname;
const IMAGE = 'docchat-fixtures-libreoffice';

function ensureImage(): void {
  execFileSync(
    'docker',
    [
      'build',
      '-q',
      '-t',
      IMAGE,
      '-f',
      path.join(FIXTURES, 'tools/Dockerfile.libreoffice'),
      path.join(FIXTURES, 'tools'),
    ],
    { stdio: 'inherit' },
  );
}

/** Converts dir/name.docx to dir/name.pdf with LibreOffice. */
function toPdf(dir: string, name: string, filter = 'pdf'): void {
  execFileSync(
    'docker',
    [
      'run',
      '--rm',
      '-v',
      `${dir}:/work`,
      IMAGE,
      '--convert-to',
      filter,
      '--outdir',
      '/work',
      `/work/${name}.docx`,
    ],
    { stdio: 'ignore' },
  );
}

// LibreOffice's PDF export with an open password (JSON filter options, LibreOffice 7.4+).
const PROTECTED_PDF =
  'pdf:writer_pdf_Export:{"EncryptFile":{"type":"boolean","value":"true"},"DocumentOpenPassword":{"type":"string","value":"fixture-password"}}';

const p = (text: string) =>
  new Paragraph({ children: [new TextRun(text)], spacing: { after: 120 } });
const h = (text: string, level: (typeof HeadingLevel)[keyof typeof HeadingLevel]) =>
  new Paragraph({ text, heading: level });

function cell(text: string, bold = false): TableCell {
  return new TableCell({ children: [new Paragraph({ children: [new TextRun({ text, bold })] })] });
}

function table(header: string[], rows: string[][]): Table {
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [
      new TableRow({ tableHeader: true, children: header.map((t) => cell(t, true)) }),
      ...rows.map((r) => new TableRow({ children: r.map((t) => cell(t)) })),
    ],
  });
}

const footer = new Footer({
  children: [
    new Paragraph({
      alignment: AlignmentType.CENTER,
      children: [new TextRun({ children: ['Page ', PageNumber.CURRENT] })],
    }),
  ],
});

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

function paymentRows(count: number): string[][] {
  return Array.from({ length: count }, (_, i) => {
    const month = MONTHS[i % 12] ?? 'January';
    const year = 2024 + Math.floor(i / 12);
    const amount = (1200 + Math.floor(i / 12) * 36).toFixed(2);
    return [
      `${month} ${year}`,
      `${year}-${String((i % 12) + 1).padStart(2, '0')}-01`,
      amount,
      i % 7 === 3 ? 'Late' : 'Paid',
    ];
  });
}

const INTRO = [
  'This report summarises the tenancy of the flat at 14 Harbour Street between January 2024 and September 2027. It covers the rent schedule, the condition of the property and the obligations of both parties.',
  'The landlord is Northwind Property Ltd. The tenant is Alex Morgan. The tenancy began on 1 January 2024 for a fixed term of three years and continues on a monthly basis after that term ends.',
  'Rent is due on the first day of each month. A payment counts as late when it arrives more than five days after the due date. Late payments are listed in the schedule below and carry a fee of 25 EUR each.',
  'The deposit of 2,400 EUR is held by an approved deposit scheme. It will be returned within 30 days of the end of the tenancy, minus any agreed deductions for damage beyond normal wear and tear.',
];

const CONDITION = [
  'The flat was inspected on 3 March 2026. The kitchen and bathroom are in good condition. The living room carpet shows normal wear. A small crack in the bedroom window was reported and repaired on 12 March 2026 at the landlord’s cost.',
  'The heating system was serviced in October 2025. The next service is due in October 2026. Smoke alarms were tested on the day of the inspection and work correctly.',
];

const NOTES = [
  'Either party may end the monthly tenancy with two months’ written notice. Notice must be given on or before the first day of a month and ends on the last day of a month.',
  'The tenant may not sublet the flat without written consent from the landlord. Consent will not be withheld without good reason.',
  'Pets are allowed with prior written consent. The tenant has one cat, approved on 10 February 2024.',
];

function reportDocument(): Document {
  return new Document({
    sections: [
      {
        footers: { default: footer },
        children: [
          h('Tenancy Report', HeadingLevel.HEADING_1),
          h('1. Overview', HeadingLevel.HEADING_2),
          ...INTRO.map(p),
          h('2. Rent schedule', HeadingLevel.HEADING_2),
          p('The table lists every monthly payment since the start of the tenancy.'),
          table(['Month', 'Due date', 'Amount (EUR)', 'Status'], paymentRows(45)),
          h('3. Condition of the property', HeadingLevel.HEADING_2),
          ...CONDITION.map(p),
          h('4. Notes', HeadingLevel.HEADING_2),
          ...NOTES.map(p),
        ],
      },
    ],
  });
}

function leaseDocument(): Document {
  return new Document({
    sections: [
      {
        children: [
          h('Residential Lease Agreement', HeadingLevel.HEADING_1),
          h('1. Parties', HeadingLevel.HEADING_2),
          p(
            'This agreement is made between Northwind Property Ltd (the landlord) and Alex Morgan (the tenant).',
          ),
          p('Both parties have read this agreement and agree to its terms.'),
          h('2. Rent', HeadingLevel.HEADING_2),
          p(
            'The monthly rent is 1,200 EUR. It is due on the first day of each month by bank transfer.',
          ),
          h('2.1 Increases', HeadingLevel.HEADING_3),
          p(
            'The rent may increase once a year by at most 3%. The landlord must give two months’ written notice of any increase.',
          ),
          h('3. Charges', HeadingLevel.HEADING_2),
          table(
            ['Item', 'Paid by', 'Monthly cost (EUR)'],
            [
              ['Water', 'Tenant', '35.00'],
              ['Heating', 'Tenant', '80.00'],
              ['Building insurance', 'Landlord', '22.50'],
              ['Council tax', 'Tenant', '110.00'],
            ],
          ),
          h('4. Ending the tenancy', HeadingLevel.HEADING_2),
          p('Either party may end this agreement with two months’ written notice.'),
          new Paragraph({ text: 'Notice must be given in writing.', bullet: { level: 0 } }),
          new Paragraph({ text: 'Keys must be returned on the last day.', bullet: { level: 0 } }),
        ],
      },
    ],
  });
}

function scanSourceDocument(): Document {
  return new Document({
    sections: [
      {
        children: [
          h('Inspection Notes', HeadingLevel.HEADING_1),
          p(
            'The boiler was replaced on 14 May 2026. The installer left the manual in the kitchen drawer.',
          ),
          p('The garden fence on the north side needs repair before winter.'),
        ],
      },
    ],
  });
}

function scannedDocument(png: Buffer, pages: number): Document {
  const children: Paragraph[] = [
    h('Inspection Summary', HeadingLevel.HEADING_1),
    p('The next page is a scan of the handwritten inspection notes, typed up by the inspector.'),
  ];
  for (let i = 0; i < pages; i++) {
    children.push(
      new Paragraph({
        children: [
          new PageBreak(),
          // A4 text area is about 6.3 x 9 inches; keep the page's aspect ratio.
          new ImageRun({ type: 'png', data: png, transformation: { width: 600, height: 776 } }),
        ],
      }),
    );
  }
  return new Document({ sections: [{ children }] });
}

/** Renders page 1 of a PDF to PNG at 200 DPI, like a scanner would. */
async function renderPage(pdfPath: string): Promise<Buffer> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { createCanvas } = await import('@napi-rs/canvas');
  const task = pdfjs.getDocument({
    data: new Uint8Array(readFileSync(pdfPath)),
    verbosity: 0,
  });
  const doc = await task.promise;
  const page = await doc.getPage(1);
  const viewport = page.getViewport({ scale: 200 / 72 });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, canvasContext: context, viewport }).promise;
  await task.destroy();
  return canvas.encode('png');
}

async function write(dir: string, name: string, doc: Document): Promise<void> {
  writeFileSync(path.join(dir, `${name}.docx`), await Packer.toBuffer(doc));
}

function longDocument(): Document {
  const children: (Paragraph | Table)[] = [
    h('Annual Property Portfolio Review', HeadingLevel.HEADING_1),
  ];
  for (let s = 1; s <= 110; s++) {
    children.push(h(`${s}. Property ${s}`, HeadingLevel.HEADING_2));
    for (let r = 0; r < 3; r++) {
      children.push(...INTRO.map(p), ...CONDITION.map(p));
    }
    children.push(table(['Month', 'Due date', 'Amount (EUR)', 'Status'], paymentRows(24)));
    children.push(...NOTES.map(p));
  }
  return new Document({ sections: [{ footers: { default: footer }, children }] });
}

async function main(): Promise<void> {
  ensureImage();
  const work = mkdtempSync(path.join(tmpdir(), 'docchat-fixtures-'));
  try {
    const longIndex = process.argv.indexOf('--long');
    if (longIndex !== -1) {
      const out = path.resolve(process.argv[longIndex + 1] ?? '.');
      await write(work, 'long', longDocument());
      toPdf(work, 'long');
      await write(work, 'scan-source', scanSourceDocument());
      toPdf(work, 'scan-source');
      await write(
        work,
        'scanned-long',
        scannedDocument(await renderPage(path.join(work, 'scan-source.pdf')), 30),
      );
      toPdf(work, 'scanned-long');
      writeFileSync(path.join(out, 'long.pdf'), readFileSync(path.join(work, 'long.pdf')));
      writeFileSync(
        path.join(out, 'scanned-long.pdf'),
        readFileSync(path.join(work, 'scanned-long.pdf')),
      );
      return;
    }

    await write(work, 'report', reportDocument());
    toPdf(work, 'report');
    await write(work, 'scan-source', scanSourceDocument());
    toPdf(work, 'scan-source');
    await write(
      work,
      'scanned',
      scannedDocument(await renderPage(path.join(work, 'scan-source.pdf')), 1),
    );
    toPdf(work, 'scanned');
    await write(work, 'lease', leaseDocument());
    await write(work, 'protected', scanSourceDocument());
    toPdf(work, 'protected', PROTECTED_PDF);

    for (const file of ['report.pdf', 'scanned.pdf', 'lease.docx', 'protected.pdf']) {
      writeFileSync(path.join(FIXTURES, file), readFileSync(path.join(work, file)));
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

await main();
