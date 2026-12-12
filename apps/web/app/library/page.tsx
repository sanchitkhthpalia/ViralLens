'use client';

import type {
  DocumentDto,
  DocumentListResponse,
  DocumentStatusResponse,
  UsageResponse,
} from '@docchat/shared';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useState } from 'react';
import { AppShell } from '../../components/app-shell';
import { DeleteDialog } from '../../components/library/delete-dialog';
import { IngestProgress, isWorking, StatusBadge } from '../../components/library/document-status';
import { UploadZone } from '../../components/library/upload-zone';
import { VersionPrompt } from '../../components/library/version-prompt';
import { AiTextWarning } from '../../components/library/ai-text-warning';
import { ChatIcon, FileIcon, TrashIcon } from '../../components/icons';
import {
  Badge,
  Button,
  EmptyState,
  Notice,
  PageHeader,
  ProgressBar,
  Skeleton,
} from '../../components/ui';
import { startChat } from '../../lib/chat';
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
      <PageHeader
        title="Library"
        description="Answers come only from these documents, and only from their newest versions."
        actions={<UsageMeter usage={usageData} />}
      />

      <UploadZone usage={usageData} onUploaded={upsert} />

      <section aria-labelledby="documents-heading">
        <div className="mb-3 flex items-baseline justify-between">
          <h2 id="documents-heading" className="text-sm font-semibold text-ink">
            Documents
          </h2>
          {list.length > 0 && (
            <span className="text-xs text-muted">{plural(list.length, 'document')}</span>
          )}
        </div>
        {docs.resource.state === 'loading' && (
          <div className="space-y-3" aria-label="Loading documents">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-24 w-full" />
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
          <EmptyState title="No documents yet" icon={<FileIcon size={20} />}>
            Upload a contract, a manual or a report, then ask questions about it. Every answer
            quotes the passage it comes from.
          </EmptyState>
        )}
        {list.length > 0 && (
          <ul className="space-y-2.5">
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
  if (!usage) return <Skeleton className="h-12 w-56" />;
  const { usedBytes, limitBytes } = usage.storage;
  const nearlyFull = usedBytes / limitBytes > 0.9;
  return (
    <div className="w-60 rounded-xl bg-white px-4 py-3 text-sm shadow-xs ring-1 ring-line">
      <div className="flex items-baseline justify-between">
        <p className={nearlyFull ? 'text-amber-800' : 'text-muted'}>
          <span className="font-semibold text-ink">{formatMegabytes(usedBytes)}</span> of{' '}
          {formatMegabytes(limitBytes)} used
        </p>
        <span className="text-xs text-muted">
          {usage.documents.count}/{usage.documents.limit}
        </span>
      </div>
      <div className="mt-2">
        <ProgressBar value={usedBytes / limitBytes} label="Storage used" />
      </div>
    </div>
  );
}

function firstSentence(text: string): string {
  const end = text.search(/[.!?](\s|$)/);
  return end === -1 ? text : text.slice(0, end + 1);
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
  const router = useRouter();
  const latest = doc.versions[0];
  if (!latest) return null;
  const current = doc.versions.find((v) => v.isCurrent);
  const summary = current?.summaryStatus === 'done' && current.summary ? current.summary : null;
  return (
    <li className="group rounded-2xl bg-white p-4 shadow-xs ring-1 ring-line transition hover:shadow-md hover:ring-zinc-300 sm:p-5">
      <div className="flex items-start gap-4">
        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-zinc-50 text-zinc-500 ring-1 ring-line">
          <FileIcon size={20} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href={`/library/${doc.id}`}
              className="truncate font-medium text-ink hover:text-accent"
            >
              {doc.title}
            </Link>
            <StatusBadge version={latest} />
            {doc.versions.length > 1 && <Badge>v{latest.versionNumber}</Badge>}
            {current?.documentType && current.documentType !== 'other' && (
              <Badge tone="accent">{current.documentType}</Badge>
            )}
          </div>
          <p className="mt-0.5 text-xs text-muted">
            {fileTypeLabel(latest.mimeType)} · {formatMegabytes(latest.sizeBytes)}
            {latest.pageCount ? ` · ${plural(latest.pageCount, 'page')}` : ''} · uploaded{' '}
            {formatDate(latest.createdAt)}
          </p>
          {summary && (
            <p className="mt-2 line-clamp-2 max-w-2xl text-sm leading-relaxed text-zinc-600">
              {firstSentence(summary)}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {current && (
            <Button
              variant="secondary"
              className="hidden px-3 py-1.5 sm:inline-flex"
              onClick={() =>
                void startChat({ documentIds: [doc.id] }).then(
                  (res) => res.ok && router.push(res.href),
                )
              }
            >
              <ChatIcon size={14} />
              Ask
            </Button>
          )}
          <button
            type="button"
            onClick={onDelete}
            aria-label={`Delete ${doc.title}`}
            title="Delete"
            className="rounded-lg p-2 text-zinc-400 transition hover:bg-red-50 hover:text-red-600"
          >
            <TrashIcon size={16} />
          </button>
        </div>
      </div>
      {isWorking(latest) && (
        <div className="mt-4 max-w-md pl-15">
          <IngestProgress status={status} />
          {current && current.id !== latest.id && (
            <p className="mt-1 text-xs text-muted">
              Answers use version {current.versionNumber} until this one is ready.
            </p>
          )}
        </div>
      )}
      {latest.status === 'failed' && latest.errorMessage && (
        <p className="mt-3 pl-15 text-sm text-red-700">{latest.errorMessage}</p>
      )}
      {latest.mentionsAi && <AiTextWarning className="mt-3 sm:ml-15" />}
      <div className="sm:pl-15">
        <VersionPrompt document={doc} onMerged={onMerged} onDismissed={onDismissed} />
      </div>
    </li>
  );
}
