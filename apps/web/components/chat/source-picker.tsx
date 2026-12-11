'use client';

import type { DocumentDto } from '@docchat/shared';
import { useEffect, useRef, useState } from 'react';
import { plural } from '../../lib/format';
import { Button } from '../ui';

/**
 * Limits a chat to some documents. An empty selection means all of them.
 * Only documents with a readable version can be picked.
 */
export function SourcePicker({
  documents,
  selected,
  onChange,
}: {
  documents: DocumentDto[] | null;
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const usable = (documents ?? []).filter((d) => d.versions.some((v) => v.isCurrent));
  const names = usable.filter((d) => selected.includes(d.id)).map((d) => d.title);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    const onClick = (event: MouseEvent) => {
      if (panel.current && !panel.current.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onClick);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onClick);
    };
  }, [open]);

  function toggle(id: string) {
    onChange(selected.includes(id) ? selected.filter((s) => s !== id) : [...selected, id]);
  }

  const label =
    selected.length === 0
      ? 'All documents'
      : names.length === 1
        ? names[0]
        : plural(selected.length, 'document');

  return (
    <div className="relative" ref={panel}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls="source-picker"
        className="max-w-64 truncate rounded-md border border-line bg-white px-2.5 py-1 text-xs text-muted hover:text-ink"
      >
        Answering from: <span className="font-medium text-ink">{label}</span>
      </button>
      {open && (
        <div
          id="source-picker"
          className="absolute bottom-full left-0 z-20 mb-2 w-80 rounded-lg border border-line bg-white p-3 shadow-lg"
        >
          <fieldset>
            <legend className="text-sm font-medium">Answer only from</legend>
            {documents === null && <p className="mt-2 text-sm text-muted">Loading documents</p>}
            {documents !== null && usable.length === 0 && (
              <p className="mt-2 text-sm text-muted">No documents are ready yet.</p>
            )}
            <ul className="mt-2 max-h-64 space-y-1 overflow-y-auto">
              {usable.map((doc) => (
                <li key={doc.id}>
                  <label className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-sm hover:bg-neutral-50">
                    <input
                      type="checkbox"
                      checked={selected.includes(doc.id)}
                      onChange={() => toggle(doc.id)}
                      className="accent-accent"
                    />
                    <span className="truncate">{doc.title}</span>
                  </label>
                </li>
              ))}
            </ul>
          </fieldset>
          <div className="mt-3 flex justify-between">
            <Button variant="ghost" onClick={() => onChange([])} disabled={selected.length === 0}>
              Use all documents
            </Button>
            <Button onClick={() => setOpen(false)}>Done</Button>
          </div>
        </div>
      )}
    </div>
  );
}
