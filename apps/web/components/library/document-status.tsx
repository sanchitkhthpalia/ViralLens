'use client';

import type { DocumentStatusResponse, VersionDto } from '@docchat/shared';
import { Badge, ProgressBar } from '../ui';

const STAGES: Record<string, string> = {
  queued: 'Waiting to be read',
  reading: 'Reading',
  'recognizing text': 'Reading scanned pages with OCR',
  chunking: 'Splitting into passages',
  indexing: 'Indexing passages for search',
  saving: 'Saving',
};

export const isWorking = (version: VersionDto | undefined) =>
  version?.status === 'queued' || version?.status === 'processing';

/** A short status badge for a version. */
export function StatusBadge({ version }: { version: VersionDto }) {
  if (version.status === 'ready')
    return (
      <Badge tone="success" dot>
        Ready
      </Badge>
    );
  if (version.status === 'failed')
    return (
      <Badge tone="error" dot>
        Couldn&apos;t read
      </Badge>
    );
  if (version.status === 'queued') return <Badge dot>Queued</Badge>;
  return (
    <Badge tone="accent" dot>
      Reading
    </Badge>
  );
}

/** Progress of a version being read: "Reading page 3 of 12". */
export function IngestProgress({ status }: { status: DocumentStatusResponse | null }) {
  if (!status) {
    return <ProgressBar value={null} label="Reading the document" />;
  }
  const stage = status.stage ?? status.status;
  const label = STAGES[stage] ?? 'Reading';
  const paged = status.pagesTotal !== null && status.pagesTotal > 0;
  const fraction = paged ? status.pagesDone / (status.pagesTotal ?? 1) : null;
  const text =
    paged && (stage === 'reading' || stage === 'recognizing text')
      ? `${label}: page ${Math.min(status.pagesDone + 1, status.pagesTotal ?? 0)} of ${status.pagesTotal}`
      : label;
  return (
    <div className="space-y-1">
      <ProgressBar value={stage === 'queued' ? null : fraction} label={text} />
      <p className="text-xs text-muted" aria-live="polite">
        {text}
      </p>
    </div>
  );
}
