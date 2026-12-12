'use client';

import type { DocumentResponse, UsageResponse } from '@docchat/shared';
import { useRef, useState, type DragEvent } from 'react';
import { uploadFile } from '../../lib/api';
import { formatMegabytes } from '../../lib/format';
import { ACCEPT, checkFile } from '../../lib/upload-checks';
import { UploadIcon } from '../icons';
import { Button, ProgressBar } from '../ui';

interface Item {
  key: number;
  name: string;
  size: number;
  state: 'waiting' | 'uploading' | 'rejected' | 'failed';
  progress: number;
  message: string | null;
}

/**
 * Drop files or pick them; each is checked in the browser, then uploaded one
 * at a time with its own progress bar. Once a file is uploaded its document
 * appears in the list, which shows how reading it is going.
 */
export function UploadZone({
  usage,
  onUploaded,
  targetDocumentId = null,
  compact = false,
}: {
  usage: UsageResponse | null;
  onUploaded: (doc: DocumentResponse['document']) => void;
  /** Set to upload a new version of this document. */
  targetDocumentId?: string | null;
  compact?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [dragging, setDragging] = useState(false);
  const nextKey = useRef(0);
  const queue = useRef<Promise<void>>(Promise.resolve());

  const update = (key: number, patch: Partial<Item>) =>
    setItems((all) => all.map((item) => (item.key === key ? { ...item, ...patch } : item)));
  const remove = (key: number) => setItems((all) => all.filter((item) => item.key !== key));

  function add(files: File[]) {
    const chosen = targetDocumentId ? files.slice(0, 1) : files;
    for (const file of chosen) {
      const key = nextKey.current++;
      const problem = checkFile(file, usage);
      setItems((all) => [
        ...all,
        {
          key,
          name: file.name,
          size: file.size,
          state: problem ? 'rejected' : 'waiting',
          progress: 0,
          message: problem,
        },
      ]);
      if (problem) continue;
      // One upload at a time, in the order the files were chosen.
      queue.current = queue.current.then(async () => {
        update(key, { state: 'uploading' });
        const path = targetDocumentId ? `/documents/${targetDocumentId}/versions` : '/documents';
        const res = await uploadFile<DocumentResponse>(path, file, (progress) =>
          update(key, { progress }),
        );
        if (res.ok) {
          remove(key);
          onUploaded(res.data.document);
        } else {
          update(key, { state: 'failed', message: res.error });
        }
      });
    }
  }

  function onDrop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    add(Array.from(event.dataTransfer.files));
  }

  return (
    <div>
      <div
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={`relative rounded-2xl border-2 border-dashed text-center transition-all ${compact ? 'px-4 py-6' : 'px-6 py-10'} ${dragging ? 'scale-[1.01] border-accent bg-accent-soft' : 'border-zinc-300 bg-white hover:border-zinc-400'}`}
      >
        <div
          className={`mx-auto flex h-11 w-11 items-center justify-center rounded-xl transition ${dragging ? 'bg-accent text-white' : 'bg-zinc-100 text-zinc-500'}`}
        >
          <UploadIcon size={20} />
        </div>
        <p className="mt-3 text-sm font-medium text-ink">
          {targetDocumentId ? 'Drop the new version here' : 'Drop PDF, Word or text files here'}
        </p>
        <p className="mt-1 text-xs text-muted">
          {usage ? `Up to ${formatMegabytes(usage.maxFileBytes)} per file. ` : ''}
          Scanned pages are read with OCR.
        </p>
        <Button variant="secondary" className="mt-4" onClick={() => input.current?.click()}>
          {targetDocumentId ? 'Choose file' : 'Browse files'}
        </Button>
        <input
          ref={input}
          type="file"
          accept={ACCEPT}
          multiple={!targetDocumentId}
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(event) => {
            add(Array.from(event.target.files ?? []));
            event.target.value = '';
          }}
        />
      </div>

      {items.length > 0 && (
        <ul className="mt-3 space-y-2" aria-label="Uploads">
          {items.map((item) => (
            <li
              key={item.key}
              className="animate-rise rounded-xl bg-white px-4 py-3 shadow-xs ring-1 ring-line"
            >
              <div className="flex items-baseline justify-between gap-4">
                <span className="truncate text-sm font-medium">{item.name}</span>
                <span className="shrink-0 text-xs text-muted">{formatMegabytes(item.size)}</span>
              </div>
              {item.state === 'waiting' && <p className="mt-1 text-xs text-muted">Waiting</p>}
              {item.state === 'uploading' && (
                <div className="mt-2">
                  <ProgressBar value={item.progress} label={`Uploading ${item.name}`} />
                  <p className="mt-1 text-xs text-muted">
                    {item.progress < 1
                      ? `Uploading, ${Math.round(item.progress * 100)}%`
                      : 'Checking the file'}
                  </p>
                </div>
              )}
              {(item.state === 'rejected' || item.state === 'failed') && (
                <div className="mt-1 flex items-start justify-between gap-4">
                  <p className="text-sm text-red-800" role="alert">
                    {item.message}
                  </p>
                  <button
                    type="button"
                    onClick={() => remove(item.key)}
                    className="shrink-0 text-xs text-muted underline hover:text-ink"
                  >
                    Dismiss
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
