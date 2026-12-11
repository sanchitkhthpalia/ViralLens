'use client';

import {
  CHAT_MESSAGES,
  type AnswerStage,
  type CitationDto,
  type MessageDto,
} from '@docchat/shared';
import { locatorLabel, sourceLabel } from '../../lib/citations';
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
    <div className="flex justify-end">
      <p className="max-w-[85%] rounded-lg bg-accent-soft px-4 py-2.5 text-[0.95rem] whitespace-pre-wrap">
        {content}
      </p>
    </div>
  );
}

/** Shown while an answer is made: only progress, never draft text. */
export function AnswerProgress({ stage }: { stage: AnswerStage | null }) {
  return (
    <div className="flex items-center gap-3 text-sm text-muted" role="status" aria-live="polite">
      <Spinner className="h-4 w-4 text-accent" />
      <span>{stage ? STAGES[stage] : 'Starting'}</span>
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
      className={`mx-0.5 inline-flex h-5 min-w-5 items-center justify-center rounded px-1 align-[0.1em] text-[0.7rem] font-semibold transition-colors ${active ? 'bg-accent text-white' : 'bg-accent-soft text-accent-strong hover:bg-accent hover:text-white'}`}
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
    <ol className="space-y-1.5">
      {citations.map((citation) => {
        const where = locatorLabel(citation);
        const key = citationKey(citation);
        return (
          <li key={key}>
            <button
              type="button"
              onClick={() => onOpen(citation)}
              aria-pressed={activeKey === key}
              className="group flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-neutral-50"
            >
              <span className="mt-0.5 shrink-0 text-xs font-semibold text-accent">
                {citation.kind === 'support' ? `[${citation.ordinal}]` : '•'}
              </span>
              <span className="min-w-0">
                <span className="text-ink group-hover:underline">{sourceLabel(citation)}</span>
                {where && <span className="text-muted">, {where}</span>}
                {citation.superseded && (
                  <span className="ml-1.5">
                    <Badge tone="warning">superseded</Badge>
                  </span>
                )}
                {citation.quote && (
                  <span className="mt-0.5 line-clamp-2 block font-serif text-muted">
                    &ldquo;{citation.quote}&rdquo;
                  </span>
                )}
              </span>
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
    return <p className="text-sm text-muted italic">{message.content}</p>;
  }

  if (message.status === 'abstained') {
    const nearby = message.citations.filter((c) => c.kind === 'nearby');
    return (
      <div className="rounded-lg border border-line bg-white px-5 py-4">
        <p className="font-serif text-lg">{CHAT_MESSAGES.abstain}</p>
        <p className="mt-1 text-sm text-muted">
          DocChat only answers when it can quote your documents, and nothing it found was close
          enough to rely on.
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
        <div className="mt-4 text-sm">
          <p className="font-medium">You could</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted">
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
    <div>
      {notice && (
        <p
          className={`mb-3 rounded-md px-3 py-2 text-sm ${notice === CHAT_MESSAGES.conflict ? 'bg-amber-50 text-amber-950' : 'bg-neutral-100 text-ink'}`}
        >
          {notice}
        </p>
      )}
      <div className="space-y-2 font-serif text-[1.02rem] leading-relaxed">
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
        <details open className="mt-3 text-sm">
          <summary className="cursor-pointer text-muted hover:text-ink">
            {support.length === 1 ? '1 source' : `${support.length} sources`}
          </summary>
          <div className="mt-2">
            <SourceList citations={support} onOpen={onOpenCitation} activeKey={activeKey} />
          </div>
        </details>
      )}
    </div>
  );
}
