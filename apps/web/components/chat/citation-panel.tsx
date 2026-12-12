'use client';

import type { CitationDto } from '@docchat/shared';
import dynamic from 'next/dynamic';
import { Component, useEffect, useRef, useState, type ReactNode } from 'react';
import { fileUrl, locatorLabel, sourceLabel } from '../../lib/citations';
import { XIcon } from '../icons';
import { Badge, Skeleton } from '../ui';

// pdf.js only runs in the browser.
const PdfView = dynamic(() => import('./pdf-view'), {
  ssr: false,
  loading: () => <Skeleton className="aspect-[1/1.414] w-full" />,
});

/**
 * Keeps a failure in the PDF preview (a browser pdf.js can't run in, a chunk
 * that fails to load) inside the panel. Without it the error reaches the
 * route and the whole chat page is replaced by an error screen, although the
 * quote above the preview is all the user needs to check the answer.
 */
class PreviewBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    if (this.state.failed) {
      return (
        <p className="rounded-md border border-line bg-neutral-50 px-4 py-3 text-sm text-muted">
          The page preview can&apos;t be shown in this browser. The quote above is copied exactly
          from the document.
        </p>
      );
    }
    return this.props.children;
  }
}

/**
 * The side panel for one citation: where it comes from, the exact quote,
 * and for PDFs the page with the quote highlighted.
 */
export function CitationPanel({
  citation,
  onClose,
}: {
  citation: CitationDto;
  onClose: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const locator = citation.locator;
  const firstPage = locator?.kind === 'page' ? (locator.boxes[0]?.page ?? locator.pageStart) : 1;
  const [page, setPage] = useState(firstPage);

  // The panel is keyed by citation, so a new citation starts fresh here.
  useEffect(() => {
    heading.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const url = fileUrl(citation);
  const where = locatorLabel(citation);
  return (
    <aside aria-labelledby="citation-heading" className="flex h-full flex-col bg-white">
      <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-3.5">
        <div className="min-w-0">
          <h2
            id="citation-heading"
            ref={heading}
            tabIndex={-1}
            className="text-base font-semibold tracking-tight focus:outline-none"
          >
            {citation.kind === 'nearby' ? 'Closest passage' : `Source ${citation.ordinal}`}
          </h2>
          <p className="mt-0.5 text-sm text-muted">
            {sourceLabel(citation)}
            {where ? `, ${where}` : ''}
          </p>
          {citation.superseded && (
            <div className="mt-1.5">
              <Badge tone="warning">from v{citation.versionNumber} (superseded)</Badge>
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close source"
          className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-zinc-100 hover:text-ink"
        >
          <XIcon size={18} />
        </button>
      </div>
      <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {citation.quote ? (
          <blockquote className="rounded-xl bg-amber-50 px-4 py-3 text-[0.93rem] leading-relaxed text-amber-950 ring-1 ring-amber-200 ring-inset">
            {citation.quote}
          </blockquote>
        ) : (
          <p className="text-sm text-muted">
            The source document was deleted, so its quote was removed too.
          </p>
        )}
        {citation.superseded && (
          <p className="text-xs text-muted">
            A newer version of this document has been uploaded. New answers use the newer version;
            this quote is kept as it was when the answer was given.
          </p>
        )}
        {locator?.kind === 'page' && url && citation.quote && (
          <PreviewBoundary key={url}>
            <PdfView url={url} page={page} boxes={locator.boxes} onPageChange={setPage} />
          </PreviewBoundary>
        )}
        {locator?.kind === 'section' && (
          <p className="text-sm text-muted">
            Found in {locator.section ? `the section "${locator.section}"` : 'the document'},{' '}
            {locator.paragraphStart === locator.paragraphEnd
              ? `paragraph ${locator.paragraphStart}`
              : `paragraphs ${locator.paragraphStart} to ${locator.paragraphEnd}`}
            .
          </p>
        )}
      </div>
    </aside>
  );
}
