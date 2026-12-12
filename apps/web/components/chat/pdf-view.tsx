'use client';

import type { BoxDto } from '@docchat/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Document, Page, pdfjs } from 'react-pdf';
import { Button, Skeleton } from '../ui';

// pdf.js parses in a web worker, served from this origin as part of the
// build (react-pdf's documented setup for bundlers). The legacy build, like
// the main module aliased in next.config.ts, so older browsers can run it.
pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/legacy/build/pdf.worker.min.mjs',
  import.meta.url,
).toString();

/**
 * One page of a PDF at a time, with the cited quote's boxes drawn over it.
 * Boxes are fractions of the page size, measured from the top left, so they
 * line up at any width. Loaded only in the browser (see citation-panel).
 */
export default function PdfView({
  url,
  page,
  boxes,
  onPageChange,
}: {
  url: string;
  page: number;
  boxes: BoxDto[];
  onPageChange: (page: number) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const highlight = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [pages, setPages] = useState<number | null>(null);
  // The parent keys this component by url, so a new file starts fresh.
  const [failed, setFailed] = useState(false);
  // The page whose canvas is drawn, so boxes appear only over the right page.
  const [renderedPage, setRenderedPage] = useState<number | null>(null);
  const rendered = renderedPage === page;
  // A stable object, or react-pdf reloads the file on every render.
  // Fetched same-origin, so the session cookie goes with it.
  const file = useMemo(() => ({ url }), [url]);

  useEffect(() => {
    const el = container.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.floor(entry.contentRect.width));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (rendered) highlight.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [rendered]);

  const onPage = boxes.filter((b) => b.page === page);

  if (failed) {
    return (
      <p className="rounded-md border border-line bg-neutral-50 px-4 py-3 text-sm text-muted">
        The file for this version isn&apos;t stored any more, so only the quote can be shown.
        DocChat keeps the file of the current version only.
      </p>
    );
  }

  return (
    <div>
      <div className="mb-2 flex items-center justify-between text-sm">
        <Button
          variant="ghost"
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
          aria-label="Previous page"
        >
          Previous
        </Button>
        <span className="text-muted" aria-live="polite">
          Page {page}
          {pages ? ` of ${pages}` : ''}
        </span>
        <Button
          variant="ghost"
          disabled={pages === null || page >= pages}
          onClick={() => onPageChange(page + 1)}
          aria-label="Next page"
        >
          Next
        </Button>
      </div>
      <div ref={container} className="overflow-hidden rounded-md border border-line bg-neutral-100">
        <Document
          file={file}
          onLoadSuccess={(pdf) => setPages(pdf.numPages)}
          onLoadError={() => setFailed(true)}
          loading={<Skeleton className="aspect-[1/1.414] w-full" />}
          error={null}
        >
          {width > 0 && (
            <div className="relative">
              <Page
                pageNumber={page}
                width={width}
                renderTextLayer={false}
                renderAnnotationLayer={false}
                onRenderSuccess={() => setRenderedPage(page)}
                loading={<Skeleton className="aspect-[1/1.414] w-full" />}
              />
              {rendered &&
                onPage.map((box, i) => (
                  <div
                    key={`${box.x}-${box.y}-${i}`}
                    ref={i === 0 ? highlight : undefined}
                    aria-hidden="true"
                    className="pointer-events-none absolute rounded-sm bg-amber-300/40 ring-1 ring-amber-500/60"
                    style={{
                      left: `${box.x * 100}%`,
                      top: `${box.y * 100}%`,
                      width: `${box.w * 100}%`,
                      height: `${box.h * 100}%`,
                    }}
                  />
                ))}
            </div>
          )}
        </Document>
      </div>
    </div>
  );
}
