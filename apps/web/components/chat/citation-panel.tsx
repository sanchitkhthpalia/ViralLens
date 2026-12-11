'use client';

import type { CitationDto } from '@docchat/shared';
import dynamic from 'next/dynamic';
import { useEffect, useRef, useState } from 'react';
import { fileUrl, locatorLabel, sourceLabel } from '../../lib/citations';
import { Badge, Button, Skeleton } from '../ui';

// pdf.js only runs in the browser.
const PdfView = dynamic(() => import('./pdf-view'), {
  ssr: false,
  loading: () => <Skeleton className="aspect-[1/1.414] w-full" />,
});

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
    <aside
      aria-labelledby="citation-heading"
      className="flex h-full flex-col border-line bg-white lg:rounded-lg lg:border"
    >
      <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
        <div className="min-w-0">
          <h2
            id="citation-heading"
            ref={heading}
            tabIndex={-1}
            className="font-serif text-lg focus:outline-none"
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
        <Button variant="ghost" onClick={onClose} aria-label="Close source">
          Close
        </Button>
      </div>
      <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {citation.quote ? (
          <blockquote className="border-l-2 border-amber-400 pl-3 font-serif text-[0.95rem] leading-relaxed">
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
          <PdfView key={url} url={url} page={page} boxes={locator.boxes} onPageChange={setPage} />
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
