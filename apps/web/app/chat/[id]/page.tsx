'use client';

import {
  QUESTION_MAX_LENGTH,
  type AnswerStage,
  type CitationDto,
  type ConversationResponse,
  type DocumentListResponse,
  type MessageDto,
} from '@docchat/shared';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { AppShell } from '../../../components/app-shell';
import { CitationPanel } from '../../../components/chat/citation-panel';
import {
  AnswerProgress,
  AnswerView,
  citationKey,
  QuestionBubble,
} from '../../../components/chat/message';
import { SourcePicker } from '../../../components/chat/source-picker';
import { Button, EmptyState, Notice, Skeleton } from '../../../components/ui';
import { streamAnswer, type ApiError } from '../../../lib/api';
import { formatReset } from '../../../lib/format';
import { useResource } from '../../../lib/use-resource';

export default function ConversationPage() {
  return (
    <AppShell wide>
      <Suspense>
        <Conversation />
      </Suspense>
    </AppShell>
  );
}

interface Pending {
  question: string;
  stage: AnswerStage | null;
}

function Conversation() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const params = useSearchParams();
  const conversation = useResource<ConversationResponse>(`/conversations/${id}`);
  const docs = useResource<DocumentListResponse>('/documents');

  // Messages asked and answered since the page loaded.
  const [added, setAdded] = useState<MessageDto[]>([]);
  const messages =
    conversation.resource.state === 'ready'
      ? [...conversation.resource.data.messages, ...added]
      : added;
  const [pending, setPending] = useState<Pending | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [draft, setDraft] = useState('');
  const [scope, setScope] = useState<string[]>(() =>
    (params.get('docs') ?? '').split(',').filter(Boolean),
  );
  const [open, setOpen] = useState<CitationDto | null>(null);
  const abort = useRef<AbortController | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const asked = useRef(false);

  useEffect(() => () => abort.current?.abort(), []);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }, [messages.length, pending?.stage]);

  const ask = useCallback(
    async (question: string) => {
      const content = question.trim();
      if (!content || pending) return;
      setError(null);
      setPending({ question: content, stage: null });
      const controller = new AbortController();
      abort.current = controller;
      let answered = false;
      const failure = await streamAnswer(
        id,
        { content, ...(scope.length > 0 ? { documentIds: scope } : {}) },
        (event) => {
          if (event.event === 'progress') {
            setPending((p) => (p ? { ...p, stage: event.data.stage } : p));
          } else if (event.event === 'answer') {
            answered = true;
            setAdded((all) => [...all, event.data.question, event.data.answer]);
          } else {
            answered = true;
            setError({ ok: false, status: 0, error: event.data.error, code: event.data.code });
          }
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setPending(null);
      if (failure) {
        setError(failure);
        setDraft(content);
      } else if (!answered) {
        setError({
          ok: false,
          status: 0,
          error: 'The connection closed before the answer arrived. Please ask again.',
        });
        setDraft(content);
      }
    },
    [id, scope, pending],
  );

  // A question passed in from a document page is asked once, then dropped
  // from the URL so a reload doesn't ask it again.
  useEffect(() => {
    const question = params.get('ask');
    if (!question || asked.current || conversation.resource.state !== 'ready') return;
    asked.current = true;
    const rest = new URLSearchParams(params);
    rest.delete('ask');
    router.replace(`/chat/${id}${rest.size > 0 ? `?${rest.toString()}` : ''}`);
    void ask(question);
  }, [params, conversation.resource.state, ask, router, id]);

  function submit(event: FormEvent) {
    event.preventDefault();
    const question = draft;
    setDraft('');
    void ask(question);
  }

  const closePanel = useCallback(() => setOpen(null), []);

  if (conversation.resource.state === 'loading') {
    return (
      <div className="mx-auto max-w-3xl space-y-4" aria-label="Loading chat">
        <Skeleton className="ml-auto h-10 w-1/2" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }
  if (conversation.resource.state === 'error') {
    const notFound = conversation.resource.error.status === 404;
    return (
      <Notice tone="error" title={notFound ? 'Chat not found' : "This chat couldn't be loaded"}>
        {notFound ? null : conversation.resource.error.error}{' '}
        <Link href="/chat" className="underline">
          All chats
        </Link>
      </Notice>
    );
  }

  const title = conversation.resource.data.conversation.title ?? 'New chat';
  const documents = docs.resource.state === 'ready' ? docs.resource.data.documents : null;
  const activeKey = open ? citationKey(open) : null;

  return (
    <div className={`grid gap-6 ${open ? 'lg:grid-cols-[minmax(0,1fr)_minmax(0,34rem)]' : ''}`}>
      <div className={`mx-auto flex w-full max-w-3xl flex-col ${open ? 'lg:mx-0 lg:ml-auto' : ''}`}>
        <div className="mb-6 flex items-baseline justify-between gap-4">
          <h1 className="truncate font-serif text-2xl tracking-tight">{title}</h1>
          <Link href="/chat" className="shrink-0 text-sm text-muted hover:text-ink">
            All chats
          </Link>
        </div>

        <div className="space-y-6 pb-4" aria-live="polite">
          {messages.length === 0 && !pending && (
            <EmptyState title="Ask about your documents">
              Answers quote the exact passages they come from. If your documents don&apos;t say,
              DocChat tells you so instead of guessing.
            </EmptyState>
          )}
          {messages.map((message) =>
            message.role === 'user' ? (
              <QuestionBubble key={message.id} content={message.content} />
            ) : (
              <AnswerView
                key={message.id}
                message={message}
                onOpenCitation={setOpen}
                activeKey={activeKey}
              />
            ),
          )}
          {pending && (
            <>
              <QuestionBubble content={pending.question} />
              <AnswerProgress stage={pending.stage} />
            </>
          )}
          {error && <ChatError error={error} />}
          <div ref={bottom} />
        </div>

        <form
          onSubmit={submit}
          className="sticky bottom-0 mt-2 border-t border-line bg-paper pt-4 pb-6"
        >
          <label htmlFor="question" className="sr-only">
            Your question
          </label>
          <textarea
            id="question"
            rows={2}
            value={draft}
            maxLength={QUESTION_MAX_LENGTH}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder="Ask a question about your documents"
            className="block w-full resize-none rounded-lg border border-line bg-white px-4 py-3 text-[0.95rem] focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20"
          />
          <div className="mt-2 flex items-center justify-between gap-3">
            <SourcePicker documents={documents} selected={scope} onChange={setScope} />
            <div className="flex items-center gap-3">
              <span className="hidden text-xs text-muted sm:inline">
                Enter to send, Shift+Enter for a new line
              </span>
              <Button type="submit" variant="primary" disabled={!draft.trim() || pending !== null}>
                Ask
              </Button>
            </div>
          </div>
        </form>
      </div>

      {open && (
        <div className="fixed inset-0 z-30 bg-white lg:sticky lg:inset-auto lg:top-6 lg:z-auto lg:h-[calc(100vh-7rem)] lg:bg-transparent">
          <CitationPanel key={citationKey(open)} citation={open} onClose={closePanel} />
        </div>
      )}
    </div>
  );
}

function ChatError({ error }: { error: ApiError }) {
  const limit = error.code === 'quota_questions' || error.code === 'quota_daily';
  return (
    <Notice tone={limit ? 'warning' : 'error'} {...(limit ? { title: 'Limit reached' } : {})}>
      {error.error}
      {limit && error.resetAt && (
        <span className="mt-1 block">
          In your time zone that&apos;s {formatReset(error.resetAt)}.
        </span>
      )}
    </Notice>
  );
}
