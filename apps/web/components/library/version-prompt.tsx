'use client';

import type { DocumentDto, DocumentResponse } from '@docchat/shared';
import { useState } from 'react';
import { api } from '../../lib/api';
import { Button } from '../ui';

const REASONS: Record<string, string> = {
  filename: 'a similar file name',
  title: 'a similar title',
  content: 'similar content',
};

/**
 * "Is this a new version of X?" The server only suggests; the user decides.
 * Yes makes this upload the newest version of X; No keeps them apart.
 */
export function VersionPrompt({
  document,
  onMerged,
  onDismissed,
}: {
  document: DocumentDto;
  onMerged: (into: DocumentDto, fromId: string) => void;
  onDismissed: (doc: DocumentDto) => void;
}) {
  const [busy, setBusy] = useState<'merge' | 'separate' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const suggestion = document.suggestion;
  if (!suggestion) return null;

  const reasons = suggestion.reasons.map((r) => REASONS[r] ?? r);
  async function choose(kind: 'merge' | 'separate') {
    if (!suggestion) return;
    setBusy(kind);
    setError(null);
    const res =
      kind === 'merge'
        ? await api<DocumentResponse>(`/documents/${document.id}/merge`, {
            method: 'POST',
            body: { into: suggestion.documentId },
          })
        : await api<DocumentResponse>(`/documents/${document.id}/keep-separate`, {
            method: 'POST',
          });
    setBusy(null);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    if (kind === 'merge') onMerged(res.data.document, document.id);
    else onDismissed(res.data.document);
  }

  return (
    <div className="mt-3 rounded-xl bg-accent-soft px-4 py-3 text-sm ring-1 ring-indigo-200 ring-inset">
      <p>
        Is this a new version of <span className="font-medium">{suggestion.title}</span>?{' '}
        <span className="text-muted">It has {reasons.join(' and ')}.</span>
      </p>
      <p className="mt-1 text-xs text-muted">
        If it is, answers will come only from this newer file, and older answers will show their
        quotes as superseded.
      </p>
      {error && (
        <p className="mt-2 text-red-800" role="alert">
          {error}
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          variant="primary"
          busy={busy === 'merge'}
          disabled={busy !== null}
          onClick={() => void choose('merge')}
        >
          Yes, it&apos;s a new version
        </Button>
        <Button
          busy={busy === 'separate'}
          disabled={busy !== null}
          onClick={() => void choose('separate')}
        >
          No, keep separate
        </Button>
      </div>
    </div>
  );
}
