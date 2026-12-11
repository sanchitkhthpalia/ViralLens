'use client';

import type { DeletePreviewResponse, DocumentDto } from '@docchat/shared';
import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { formatMegabytes, plural } from '../../lib/format';
import { Button, Dialog, Notice, Skeleton } from '../ui';

/**
 * Confirms a delete and says exactly what goes: every version, the file,
 * its passages and search index, and the text of answers that cited it.
 */
export function DeleteDialog({
  document,
  onClose,
  onDeleted,
}: {
  document: DocumentDto | null;
  onClose: () => void;
  onDeleted: (id: string) => void;
}) {
  const [preview, setPreview] = useState<DeletePreviewResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Mounted with a key per document, so state starts empty for each one.
  useEffect(() => {
    if (!document) return;
    let cancelled = false;
    void api<DeletePreviewResponse>(`/documents/${document.id}/delete-preview`).then((res) => {
      if (cancelled) return;
      if (res.ok) setPreview(res.data);
      else setError(res.error);
    });
    return () => {
      cancelled = true;
    };
  }, [document]);

  async function confirm() {
    if (!document) return;
    setBusy(true);
    const res = await api(`/documents/${document.id}`, { method: 'DELETE' });
    setBusy(false);
    if (res.ok || res.status === 404) {
      onDeleted(document.id);
      onClose();
    } else {
      setError(res.error);
    }
  }

  return (
    <Dialog open={document !== null} onClose={onClose} title={`Delete "${document?.title ?? ''}"?`}>
      {!preview && !error && (
        <div className="space-y-2" aria-label="Loading what will be deleted">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      )}
      {preview && (
        <>
          <p>This permanently removes:</p>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            <li>
              {preview.versions > 1
                ? `All ${preview.versions} versions of the document`
                : 'The document'}
              {preview.bytes > 0 ? ` and its stored file (${formatMegabytes(preview.bytes)})` : ''}
            </li>
            <li>Its text, passages and search index</li>
            <li>Its summary and suggested questions</li>
            <li>
              {preview.answers > 0
                ? `${plural(preview.answers, 'answer')} that cited it, and the quotes they used. ` +
                  'They will read "[Answer removed: source document was deleted]".'
                : 'No answers cited it, so your chats are unchanged.'}
            </li>
          </ul>
          <p className="mt-3 text-muted">This can&apos;t be undone.</p>
        </>
      )}
      {error && (
        <Notice tone="error" className="mt-3">
          {error}
        </Notice>
      )}
      <div className="mt-6 flex justify-end gap-2">
        <Button onClick={onClose} autoFocus>
          Cancel
        </Button>
        <Button variant="danger" busy={busy} disabled={!preview} onClick={() => void confirm()}>
          Delete permanently
        </Button>
      </div>
    </Dialog>
  );
}
