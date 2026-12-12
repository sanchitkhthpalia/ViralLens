'use client';

import type {
  DocumentDto,
  DocumentResponse,
  DocumentStatusResponse,
  UsageResponse,
  VersionDto,
} from '@docchat/shared';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { AppShell } from '../../../components/app-shell';
import { AiTextWarning } from '../../../components/library/ai-text-warning';
import { DeleteDialog } from '../../../components/library/delete-dialog';
import {
  IngestProgress,
  isWorking,
  StatusBadge,
} from '../../../components/library/document-status';
import { UploadZone } from '../../../components/library/upload-zone';
import { VersionPrompt } from '../../../components/library/version-prompt';
import { Badge, Button, Notice, Skeleton } from '../../../components/ui';
import { api } from '../../../lib/api';
import { startChat } from '../../../lib/chat';
import { fileTypeLabel, formatDateTime, formatMegabytes, plural } from '../../../lib/format';
import { usePolling, useResource } from '../../../lib/use-resource';

export default function DocumentPage() {
  return (
    <AppShell>
      <DocumentDetail />
    </AppShell>
  );
}

function DocumentDetail() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const doc = useResource<DocumentResponse>(`/documents/${id}`);
  const usage = useResource<UsageResponse>('/usage');
  const [status, setStatus] = useState<DocumentStatusResponse | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [newVersion, setNewVersion] = useState(false);

  const data = doc.resource.state === 'ready' ? doc.resource.data.document : null;
  const latest = data?.versions[0];
  const working = isWorking(latest);

  usePolling(
    async () => {
      const res = await api<DocumentStatusResponse>(`/documents/${id}/status`);
      if (!res.ok) return;
      setStatus(res.data);
      if (res.data.status === 'ready' || res.data.status === 'failed') await doc.reload();
    },
    2000,
    working,
  );
  usePolling(doc.reload, 8000, !working && latest?.summaryStatus === 'pending');

  if (doc.resource.state === 'loading') {
    return (
      <div className="space-y-4" aria-label="Loading document">
        <Skeleton className="h-9 w-2/3" />
        <Skeleton className="h-4 w-1/3" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }
  if (doc.resource.state === 'error' || !data || !latest) {
    const notFound = doc.resource.state === 'error' && doc.resource.error.status === 404;
    return (
      <Notice
        tone="error"
        title={notFound ? 'Document not found' : "This document couldn't be loaded"}
      >
        {notFound
          ? 'It may have been deleted, or merged into another document as a new version.'
          : doc.resource.state === 'error'
            ? doc.resource.error.error
            : null}{' '}
        <Link href="/library" className="underline">
          Back to the library
        </Link>
      </Notice>
    );
  }

  const current = data.versions.find((v) => v.isCurrent) ?? null;

  return (
    <div className="space-y-8">
      <div>
        <Link href="/library" className="text-sm text-muted hover:text-ink">
          Library
        </Link>
        <div className="mt-2 flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="font-display text-4xl tracking-tight break-words">{data.title}</h1>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-muted">
              <StatusBadge version={latest} />
              {current?.documentType && <Badge tone="accent">{current.documentType}</Badge>}
              <span>
                {plural(data.versions.length, 'version')} · last updated{' '}
                {formatDateTime(data.updatedAt)}
              </span>
            </div>
          </div>
          <div className="flex gap-2">
            <Button
              variant="primary"
              disabled={!current}
              onClick={() =>
                void startChat({ documentIds: [data.id] }).then(
                  (res) => res.ok && router.push(res.href),
                )
              }
            >
              Ask about this document
            </Button>
            <Button onClick={() => setDeleting(true)}>
              <span className="text-red-800">Delete</span>
            </Button>
          </div>
        </div>
      </div>

      {working && (
        <div className="max-w-md">
          <IngestProgress status={status} />
        </div>
      )}
      {latest.status === 'failed' && latest.errorMessage && (
        <Notice tone="error" title="This version couldn't be read">
          {latest.errorMessage}
        </Notice>
      )}
      {current?.mentionsAi && <AiTextWarning />}
      <VersionPrompt
        document={data}
        onMerged={(into) => router.replace(`/library/${into.id}`)}
        onDismissed={(updated) => doc.replace({ document: updated })}
      />

      {current && <Summary document={data} version={current} />}

      <section aria-labelledby="versions-heading">
        <div className="flex items-center justify-between gap-4">
          <h2 id="versions-heading" className="text-base font-semibold tracking-tight">
            Versions
          </h2>
          <Button
            variant="ghost"
            onClick={() => setNewVersion((v) => !v)}
            aria-expanded={newVersion}
          >
            {newVersion ? 'Cancel' : 'Upload a new version'}
          </Button>
        </div>
        {newVersion && (
          <div className="mt-3">
            <UploadZone
              compact
              usage={usage.resource.state === 'ready' ? usage.resource.data : null}
              targetDocumentId={data.id}
              onUploaded={(updated) => {
                setNewVersion(false);
                doc.replace({ document: updated });
                void usage.reload();
              }}
            />
          </div>
        )}
        <ol className="mt-3 divide-y divide-line rounded-lg border border-line bg-white">
          {data.versions.map((version) => (
            <VersionRow key={version.id} documentId={data.id} version={version} />
          ))}
        </ol>
        <p className="mt-2 text-xs text-muted">
          Answers only use the current version. Older answers keep their quotes and show them as
          superseded.
        </p>
      </section>

      <DeleteDialog
        key={deleting ? 'open' : 'closed'}
        document={deleting ? data : null}
        onClose={() => setDeleting(false)}
        onDeleted={() => router.replace('/library')}
      />
    </div>
  );
}

function Summary({ document, version }: { document: DocumentDto; version: VersionDto }) {
  const router = useRouter();
  const [starting, setStarting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function ask(question: string) {
    setStarting(question);
    const res = await startChat({ question, documentIds: [document.id] });
    if (res.ok) {
      router.push(res.href);
    } else {
      setStarting(null);
      setError(res.error);
    }
  }

  if (version.summaryStatus === 'none') return null;
  return (
    <section
      aria-labelledby="summary-heading"
      className="rounded-lg border border-line bg-white p-6"
    >
      <h2 id="summary-heading" className="text-base font-semibold tracking-tight">
        Summary
      </h2>
      {version.summaryStatus === 'pending' && (
        <div className="mt-3 space-y-2" aria-label="The summary is being written">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-5/6" />
          <p className="pt-1 text-xs text-muted">
            Writing a summary. You can ask questions already.
          </p>
        </div>
      )}
      {version.summaryStatus === 'waiting' && (
        <p className="mt-3 text-sm text-muted">
          DocChat has used up today&apos;s free allowance of AI calls, so this summary will be
          written after midnight UTC. You can ask questions about the document now.
        </p>
      )}
      {version.summaryStatus === 'failed' && (
        <p className="mt-3 text-sm text-muted">
          A summary couldn&apos;t be written for this document. Everything else works as usual.
        </p>
      )}
      {version.summaryStatus === 'done' && version.summary && (
        <>
          <p className="mt-3 max-w-prose text-[1.05rem] leading-relaxed">{version.summary}</p>
          <p className="mt-2 text-xs text-muted">
            Written by an AI model from the headings and section openings, so check details in the
            document itself.
          </p>
          {version.topics.length > 0 && (
            <div className="mt-5">
              <h3 className="text-sm font-medium">Key topics</h3>
              <ul className="mt-2 flex flex-wrap gap-2">
                {version.topics.map((topic) => (
                  <li key={topic}>
                    <Badge>{topic}</Badge>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {version.suggestedQuestions.length > 0 && (
            <div className="mt-5">
              <h3 className="text-sm font-medium">Questions you could ask</h3>
              <ul className="mt-2 grid gap-2 sm:grid-cols-2">
                {version.suggestedQuestions.map((question) => (
                  <li key={question}>
                    <button
                      type="button"
                      disabled={starting !== null}
                      onClick={() => void ask(question)}
                      className="w-full rounded-md border border-line px-3 py-2 text-left text-sm hover:border-accent hover:bg-accent-soft disabled:opacity-60"
                    >
                      {question}
                      {starting === question && <span className="sr-only"> (starting chat)</span>}
                    </button>
                  </li>
                ))}
              </ul>
              {error && (
                <Notice tone="error" className="mt-3">
                  {error}
                </Notice>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function VersionRow({ documentId, version }: { documentId: string; version: VersionDto }) {
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-3 text-sm">
      <span className="w-10 font-medium">v{version.versionNumber}</span>
      <span className="min-w-0 flex-1 truncate">{version.filename}</span>
      <span className="text-xs text-muted">
        {fileTypeLabel(version.mimeType)} · {formatMegabytes(version.sizeBytes)} ·{' '}
        {formatDateTime(version.createdAt)}
      </span>
      {version.isCurrent ? (
        <Badge tone="success">Current</Badge>
      ) : version.status === 'ready' ? (
        <Badge>Superseded</Badge>
      ) : (
        <StatusBadge version={version} />
      )}
      {version.isCurrent && (
        <a
          href={`/api/documents/${documentId}/versions/${version.id}/file`}
          className="text-accent hover:underline"
        >
          Download
        </a>
      )}
    </li>
  );
}
