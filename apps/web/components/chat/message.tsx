'use client';

import {
  CHAT_MESSAGES,
  type AnswerStage,
  type CitationDto,
  type MessageDto,
} from '@docchat/shared';
import { locatorLabel, sourceLabel } from '../../lib/citations';
import { formatDate } from '../../lib/format';
import { SearchOffIcon, ShieldCheckIcon } from '../icons';
import { Badge, Spinner } from '../ui';

const STAGES: Record<AnswerStage, string> = {
  rewriting: 'Working out what your question refers to',
  searching: 'Searching your documents',
  generating: 'Drafting an answer from the passages found',
  'checking citations': 'Checking every quote against your documents',
  'checking support': 'Checking that each quote supports its claim',
  saving: 'Saving the checked answer',
};

export function QuestionBubble({ content }: { content: string }) {
  return (
    <div className="flex animate-rise justify-end">
      <p className="max-w-[85%] rounded-2xl rounded-br-md bg-ink px-4 py-2.5 text-[0.95rem] leading-relaxed whitespace-pre-wrap text-white">
        {content}
      </p>
    </div>
  );
}

// The visible steps while an answer is made. Rewriting and the optional
// support check fold into their neighbours.
const STEPS: { label: string; stages: AnswerStage[] }[] = [
  { label: 'Searching your documents', stages: ['rewriting', 'searching'] },
  { label: 'Drafting from the passages found', stages: ['generating'] },
  { label: 'Checking every quote', stages: ['checking citations', 'checking support', 'saving'] },
];

/** Shown while an answer is made: only progress, never draft text. */
export function AnswerProgress({ stage }: { stage: AnswerStage | null }) {
  const current = Math.max(
    0,
    STEPS.findIndex((step) => stage !== null && step.stages.includes(stage)),
  );
  return (
    <div
      className="animate-rise rounded-2xl bg-white px-5 py-4 shadow-xs ring-1 ring-line"
      role="status"
      aria-live="polite"
    >
      <span className="sr-only">{stage ? STAGES[stage] : 'Starting'}</span>
      <ol className="space-y-2.5" aria-hidden="true">
        {STEPS.map((step, i) => (
          <li
            key={step.label}
            className={`flex items-center gap-3 text-sm ${i < current ? 'text-zinc-400' : i === current ? 'font-medium text-ink' : 'text-zinc-300'}`}
          >
            <span className="flex h-5 w-5 items-center justify-center">
              {i < current ? (
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="text-emerald-500"
                >
                  <path d="M5 12.5l4.5 4.5L19 7.5" />
                </svg>
              ) : i === current ? (
                <Spinner className="h-3.5 w-3.5 text-accent" />
              ) : (
                <span className="h-1.5 w-1.5 rounded-full bg-zinc-300" />
              )}
            </span>
            {step.label}
          </li>
        ))}
      </ol>
    </div>
  );
}

function CitationChip({
  citation,
  onOpen,
  active,
}: {
  citation: CitationDto;
  onOpen: (c: CitationDto) => void;
  active: boolean;
}) {
  const where = locatorLabel(citation);
  return (
    <button
      type="button"
      onClick={() => onOpen(citation)}
      aria-label={`Source ${citation.ordinal}: ${sourceLabel(citation)}${where ? `, ${where}` : ''}`}
      aria-pressed={active}
      className={`mx-0.5 inline-flex h-[1.15rem] min-w-[1.15rem] items-center justify-center rounded-md px-1 align-[0.12em] font-mono text-[0.65rem] font-semibold transition-all ${active ? 'bg-accent text-white shadow-sm shadow-accent/30' : 'bg-accent-soft text-accent-strong hover:bg-accent hover:text-white'}`}
    >
      {citation.ordinal}
    </button>
  );
}

function SourceList({
  citations,
  onOpen,
  activeKey,
}: {
  citations: CitationDto[];
  onOpen: (c: CitationDto) => void;
  activeKey: string | null;
}) {
  return (
    <ol className="grid gap-2 sm:grid-cols-2">
      {citations.map((citation) => {
        const where = locatorLabel(citation);
        const key = citationKey(citation);
        const active = activeKey === key;
        return (
          <li key={key}>
            <button
              type="button"
              onClick={() => onOpen(citation)}
              aria-pressed={active}
              className={`flex h-full w-full flex-col rounded-xl px-3 py-2.5 text-left text-xs transition ${active ? 'bg-accent-soft ring-1 ring-indigo-300' : 'bg-zinc-50 ring-1 ring-line hover:bg-white hover:shadow-sm'}`}
            >
              <span className="flex items-center gap-2">
                {citation.kind === 'support' && (
                  <span className="flex h-4 min-w-4 items-center justify-center rounded bg-white px-1 font-mono text-[0.6rem] font-semibold text-accent ring-1 ring-line">
                    {citation.ordinal}
                  </span>
                )}
                <span className="truncate font-medium text-ink">
                  {citation.documentName ?? 'Deleted document'}
                </span>
              </span>
              <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-muted">
                {[
                  citation.versionNumber !== null ? `v${citation.versionNumber}` : null,
                  where,
                  citation.uploadedAt ? formatDate(citation.uploadedAt) : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
                {citation.superseded && <Badge tone="warning">superseded</Badge>}
              </span>
              {citation.quote && (
                <span className="mt-1.5 line-clamp-2 leading-relaxed text-zinc-600">
                  &ldquo;{citation.quote}&rdquo;
                </span>
              )}
            </button>
          </li>
        );
      })}
    </ol>
  );
}

export const citationKey = (c: CitationDto) => `${c.kind}:${c.chunkId ?? 'gone'}:${c.ordinal}`;

export function AnswerView({
  message,
  onOpenCitation,
  activeKey,
}: {
  message: MessageDto;
  onOpenCitation: (c: CitationDto) => void;
  activeKey: string | null;
}) {
  if (message.status === 'removed') {
    return (
      <p className="rounded-2xl bg-zinc-100 px-5 py-4 text-sm text-muted italic">
        {message.content}
      </p>
    );
  }

  if (message.status === 'abstained') {
    const nearby = message.citations.filter((c) => c.kind === 'nearby');
    return (
      <div className="animate-rise rounded-2xl bg-white px-5 py-5 shadow-xs ring-1 ring-line">
        <div className="flex items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-50 text-amber-600 ring-1 ring-amber-200">
            <SearchOffIcon size={18} />
          </span>
          <p className="text-base font-semibold tracking-tight">{CHAT_MESSAGES.abstain}</p>
        </div>
        <p className="mt-2 text-sm text-muted">
          DocChat only answers when it can quote your documents, and nothing it found was close
          enough to rely on. No guess is better than a wrong answer.
        </p>
        {nearby.length > 0 && (
          <div className="mt-4">
            <p className="text-sm font-medium">The closest passages it found</p>
            <p className="text-xs text-muted">None of them answers the question.</p>
            <div className="mt-2">
              <SourceList citations={nearby} onOpen={onOpenCitation} activeKey={activeKey} />
            </div>
          </div>
        )}
        <div className="mt-4 rounded-xl bg-zinc-50 px-4 py-3 text-sm">
          <p className="font-medium">You could</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted marker:text-zinc-300">
            <li>use the words the document itself would use</li>
            <li>ask about one thing at a time</li>
            <li>check in the library that the document has finished reading</li>
            <li>include more documents, if this chat is limited to some</li>
          </ul>
        </div>
      </div>
    );
  }

  const byOrdinal = new Map(message.citations.map((c) => [c.ordinal, c]));
  const claims = message.claims ?? [];
  const notice = [CHAT_MESSAGES.conflict, CHAT_MESSAGES.partial].find((n) =>
    message.content.startsWith(n),
  );
  const support = message.citations.filter((c) => c.kind === 'support');
  return (
    <div className="animate-rise rounded-2xl bg-white px-5 py-5 shadow-xs ring-1 ring-line">
      <div className="mb-3 flex items-center gap-2 text-xs font-medium text-emerald-700">
        <ShieldCheckIcon size={15} />
        {support.length > 0
          ? `Verified against ${support.length === 1 ? '1 passage' : `${support.length} passages`} in your documents`
          : 'Answer'}
      </div>
      {notice && (
        <p
          className={`mb-3 rounded-lg px-3 py-2 text-sm ${notice === CHAT_MESSAGES.conflict ? 'bg-amber-50 text-amber-950 ring-1 ring-amber-200' : 'bg-zinc-100 text-ink'}`}
        >
          {notice}
        </p>
      )}
      <div className="space-y-2.5 text-[0.97rem] leading-relaxed text-zinc-800">
        {claims.length > 0 ? (
          claims.map((claim, i) => (
            <p
              key={i}
              className={claim.conflictGroup !== null ? 'border-l-2 border-amber-400 pl-3' : ''}
            >
              {claim.text}
              {claim.citations.map((ordinal) => {
                const citation = byOrdinal.get(ordinal);
                return citation ? (
                  <CitationChip
                    key={ordinal}
                    citation={citation}
                    onOpen={onOpenCitation}
                    active={activeKey === citationKey(citation)}
                  />
                ) : null;
              })}
            </p>
          ))
        ) : (
          <p className="whitespace-pre-wrap">{message.content}</p>
        )}
      </div>
      {support.length > 0 && (
        <div className="mt-4 border-t border-line pt-4">
          <p className="mb-2 text-[0.7rem] font-medium tracking-wide text-zinc-400 uppercase">
            Sources
          </p>
          <SourceList citations={support} onOpen={onOpenCitation} activeKey={activeKey} />
        </div>
      )}
    </div>
  );
}
