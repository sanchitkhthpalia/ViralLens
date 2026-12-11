/**
 * A rectangle on a PDF page, as fractions of the page size with the origin at
 * the top left, so the viewer can scale it to any zoom level.
 */
export interface Box {
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The characters [start, end) of a text were drawn inside box. */
export interface Span {
  start: number;
  end: number;
  box: Box;
}

/** Text with where each part of it sits on the page. DOCX and TXT have no spans. */
export interface PlacedText {
  text: string;
  spans: Span[];
}

export interface TableRow {
  cells: PlacedText[];
  /** PDF page the row is on; null for DOCX and TXT. */
  page: number | null;
}

export type Block =
  | ({ kind: 'heading'; level: number; page: number | null } & PlacedText)
  | ({ kind: 'paragraph'; page: number | null } & PlacedText)
  | { kind: 'table'; header: TableRow; rows: TableRow[] };

export interface ParsedDocument {
  blocks: Block[];
  /** PDF only. */
  pageCount: number | null;
  /** PDF pages that went through OCR. */
  ocrPages: number[];
  /** How citations point into this document. */
  locatorKind: 'page' | 'section';
}

/** Called after each page, for job progress. */
export type ProgressFn = (progress: {
  stage: string;
  pagesDone: number;
  pagesTotal: number | null;
}) => Promise<void>;
