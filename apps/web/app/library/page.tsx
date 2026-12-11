'use client';

import type {
  DocumentDto,
  DocumentListResponse,
  DocumentStatusResponse,
  UsageResponse,
} from '@docchat/shared';
import Link from 'next/link';
import { useCallback, useState } from 'react';
import { AppShell } from '../../components/app-shell';
import { DeleteDialog } from '../../components/library/delete-dialog';
import { IngestProgress, isWorking, StatusBadge } from '../../components/library/document-status';
import { UploadZone } from '../../components/library/upload-zone';
import { VersionPrompt } from '../../components/library/version-prompt';
import { AiTextWarning } from '../../components/library/ai-text-warning';
import { Badge, Button, EmptyState, Notice, ProgressBar, Skeleton } from '../../components/ui';
import { api } from '../../lib/api';
import { fileTypeLabel, formatDate, formatMegabytes, plural } from '../../lib/format';
import { usePolling, useResource } from '../../lib/use-resource';

export default function LibraryPage() {
  return (
    <AppShell>
      <Library />
    </AppShell>
  );
}

function Library() {
  const docs = useResource<DocumentListResponse>('/documents');
  const usage = useResource<UsageResponse>('/usage');
  const [statuses, setStatuses] = useState<Record<string, DocumentStatusResponse>>({});
  const [deleting, setDeleting] = useState<DocumentDto | null>(null);

  const list = docs.resource.state === 'ready' ? docs.resource.data.documents : [];
  const working = list.filter((d) => isWorking(d.versions[0]));
  const usageData = usage.resource.state === 'ready' ? usage.resource.data : null;

  // While anything is being read, poll its progress, and the list once it
  // finishes so summaries and the version prompt show up.
  const poll = useCallback(async () => {
    const next: Record<string, DocumentStatusResponse> = {};
    let finished = false;
    await Promise.all(
      working.map(async (doc) => {
        const res = await api<DocumentStatusResponse>(`/documents/${doc.id}/status`);
        if (!res.ok) return;
        next[doc.id] = res.data;
        if (res.data.status === 'ready' || res.data.status === 'failed') finished = true;
      }),
    );
    setStatuses(next);
    if (finished) {
      await Promise.all([docs.reload(), usage.reload()]);
    }
  }, [working, docs, usage]);
  usePolling(poll, 2000, working.length > 0);
  // Summaries are written after reading; check back for them more slowly.
  const summarizing = list.some((d) => d.versions[0]?.summaryStatus === 'pending');
  usePolling(docs.reload, 8000, working.length === 0 && summarizing);

  function upsert(doc: DocumentDto) {
    if (docs.resource.state !== 'ready') return;
    const others = docs.resource.data.documents.filter((d) => d.id !== doc.id);
    docs.replace({ documents: [doc, ...others] });
    void usage.reload();
  }
  function drop(id: string) {
    if (docs.resource.state !== 'ready') return;
    docs.replace({ documents: docs.resource.data.documents.filter((d) => d.id !== id) });
    void usage.reload();
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-serif text-3xl tracking-tight">Library</h1>
          <p className="mt-1 text-sm text-muted">
            Answers come only from the documents here, and only from their newest versions.
          </p>
        </div>
        <UsageMeter usage={usageData} />
      </div>

      <UploadZone usage={usageData} onUploaded={upsert} />

      <section aria-labelledby="documents-heading">
        <h2 id="documents-heading" className="sr-only">
          Documents
        </h2>
        {docs.resource.state === 'loading' && (
          <div className="space-y-3" aria-label="Loading documents">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-20 w-full" />
            ))}
          </div>
        )}
        {docs.resource.state === 'error' && (
          <Notice tone="error" title="Your documents couldn't be loaded">
            {docs.resource.error.error}{' '}
            <button type="button" className="underline" onClick={() => void docs.reload()}>
              Try again
            </button>
          </Notice>
        )}
        {docs.resource.state === 'ready' && list.length === 0 && (
          <EmptyState title="No documents yet">
            Upload a contract, a manual or a set of notes, then ask questions about it. Every answer
            quotes the passage it comes from.
          </EmptyState>
        )}
        {list.length > 0 && (
          <ul className="divide-y divide-line rounded-lg border border-line bg-white">
            {list.map((doc) => (
              <DocumentRow
                key={doc.id}
                doc={doc}
                status={statuses[doc.id] ?? null}
                onDelete={() => setDeleting(doc)}
                onMerged={(into, fromId) => {
                  drop(fromId);
                  upsert(into);
                }}
                onDismissed={upsert}
              />
            ))}
          </ul>
        )}
      </section>

      <DeleteDialog
        key={deleting?.id ?? 'none'}
        document={deleting}
        onClose={() => setDeleting(null)}
        onDeleted={drop}
      />
    </div>
  );
}

function UsageMeter({ usage }: { usage: UsageResponse | null }) {
  if (!usage) return <Skeleton className="h-10 w-56" />;
  const { usedBytes, limitBytes } = usage.storage;
  const nearlyFull = usedBytes / limitBytes > 0.9;
  return (
    <div className="w-60 text-sm">
      <p className={nearlyFull ? 'text-amber-900' : 'text-muted'}>
        <span className="font-medium text-ink">{formatMegabytes(usedBytes)}</span> of{' '}
        {formatMegabytes(limitBytes)} used
      </p>
      <div className="mt-1.5">
        <ProgressBar value={usedBytes / limitBytes} label="Storage used" />
      </div>
      <p className="mt-1 text-xs text-muted">
        {usage.documents.count} of {plural(usage.documents.limit, 'document')}
      </p>
    </div>
  );
}

function DocumentRow({
  doc,
  status,
  onDelete,
  onMerged,
  onDismissed,
}: {
  doc: DocumentDto;
  status: DocumentStatusResponse | null;
  onDelete: () => void;
  onMerged: (into: DocumentDto, fromId: string) => void;
  onDismissed: (doc: DocumentDto) => void;
}) {
  const latest = doc.versions[0];
  if (!latest) return null;
  const current = doc.versions.find((v) => v.isCurrent);
  return (
    <li className="px-5 py-4">
      <div className="flex flex-wrap items-start gap-x-6 gap-y-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href={`/library/${doc.id}`}
              className="truncate font-medium text-ink hover:text-accent hover:underline"
            >
              {doc.title}
            </Link>
            <StatusBadge version={latest} />
            {doc.versions.length > 1 && <Badge>v{latest.versionNumber}</Badge>}
            {current?.documentType && current.documentType !== 'other' && (
              <Badge tone="accent">{current.documentType}</Badge>
            )}
          </div>
          <p className="mt-1 text-xs text-muted">
            {fileTypeLabel(latest.mimeType)} · {formatMegabytes(latest.sizeBytes)}
            {latest.pageCount ? ` · ${plural(latest.pageCount, 'page')}` : ''} · uploaded{' '}
            {formatDate(latest.createdAt)}
          </p>
        </div>
        <div className="flex gap-2">
          <Link
            href={`/library/${doc.id}`}
            className="rounded-md px-3 py-1.5 text-sm text-accent hover:bg-accent-soft"
          >
            Details
          </Link>
          <Button variant="ghost" onClick={onDelete} aria-label={`Delete ${doc.title}`}>
            <span className="text-red-800">Delete</span>
          </Button>
        </div>
      </div>
      {isWorking(latest) && (
        <div className="mt-3 max-w-md">
          <IngestProgress status={status} />
          {current && current.id !== latest.id && (
            <p className="mt-1 text-xs text-muted">
              Answers use version {current.versionNumber} until this one is ready.
            </p>
          )}
        </div>
      )}
      {latest.status === 'failed' && latest.errorMessage && (
        <p className="mt-2 text-sm text-red-800">{latest.errorMessage}</p>
      )}
      {latest.mentionsAi && <AiTextWarning className="mt-3" />}
      <VersionPrompt document={doc} onMerged={onMerged} onDismissed={onDismissed} />
    </li>
  );
}
