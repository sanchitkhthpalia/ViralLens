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
import { ArrowUpIcon, ShieldCheckIcon, SparkIcon } from '../../../components/icons';
import { Notice, Skeleton } from '../../../components/ui';
import { streamAnswer, type ApiError } from '../../../lib/api';
import { formatReset } from '../../../lib/format';
import { useResource } from '../../../lib/use-resource';

export default function ConversationPage() {
  return (
    <AppShell fill>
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
      <div className="mx-auto max-w-3xl space-y-4 px-6 py-10" aria-label="Loading chat">
        <Skeleton className="ml-auto h-10 w-1/2" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }
  if (conversation.resource.state === 'error') {
    const notFound = conversation.resource.error.status === 404;
    return (
      <Notice
        className="m-8"
        tone="error"
        title={notFound ? 'Chat not found' : "This chat couldn't be loaded"}
      >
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

  // Suggested questions from the documents in scope, for the empty chat.
  const suggestions = (documents ?? [])
    .filter((d) => scope.length === 0 || scope.includes(d.id))
    .flatMap((d) => d.versions.find((v) => v.isCurrent)?.suggestedQuestions.slice(0, 2) ?? [])
    .slice(0, 4);

  return (
    <div className="flex h-[calc(100dvh-3.5rem)] lg:h-screen">
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between gap-4 border-b border-line bg-white/80 px-6 backdrop-blur">
          <h1 className="truncate text-sm font-semibold">{title}</h1>
          <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted">
            <ShieldCheckIcon size={14} className="text-emerald-600" />
            Answers are checked against your documents
          </span>
        </header>

        <div className="flex-1 overflow-y-auto">
          <div className="mx-auto max-w-3xl space-y-8 px-6 py-8" aria-live="polite">
            {messages.length === 0 && !pending && (
              <div className="animate-rise pt-10 text-center sm:pt-20">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-ink text-white shadow-lg shadow-zinc-900/10">
                  <SparkIcon size={22} />
                </div>
                <h2 className="mt-5 font-display text-4xl tracking-tight">
                  What would you like to know?
                </h2>
                <p className="mx-auto mt-2 max-w-md text-sm text-muted">
                  Every answer quotes the passage it comes from. If your documents don&apos;t say,
                  DocChat tells you instead of guessing.
                </p>
                {suggestions.length > 0 && (
                  <ul className="mx-auto mt-8 grid max-w-2xl gap-2.5 text-left sm:grid-cols-2">
                    {suggestions.map((question) => (
                      <li key={question}>
                        <button
                          type="button"
                          onClick={() => void ask(question)}
                          className="h-full w-full rounded-xl bg-white px-4 py-3 text-sm text-zinc-700 shadow-xs ring-1 ring-line transition hover:-translate-y-0.5 hover:text-ink hover:shadow-md hover:ring-zinc-300"
                        >
                          {question}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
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
        </div>

        <div className="shrink-0 px-6 pb-5">
          <form
            onSubmit={submit}
            className="mx-auto max-w-3xl rounded-2xl bg-white p-2 shadow-lg shadow-zinc-900/5 ring-1 ring-line transition focus-within:ring-2 focus-within:ring-accent"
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
              className="block w-full resize-none border-0 bg-transparent px-3 py-2 text-[0.95rem] placeholder:text-zinc-400 focus:outline-none"
            />
            <div className="flex items-center justify-between gap-3 px-1">
              <SourcePicker documents={documents} selected={scope} onChange={setScope} />
              <div className="flex items-center gap-3">
                <span className="hidden text-[0.7rem] text-zinc-400 sm:inline">
                  Enter to send · Shift+Enter for a new line
                </span>
                <button
                  type="submit"
                  aria-label="Ask"
                  disabled={!draft.trim() || pending !== null}
                  className="flex h-8 w-8 items-center justify-center rounded-lg bg-ink text-white transition hover:bg-zinc-800 active:scale-95 disabled:bg-zinc-200 disabled:text-zinc-400"
                >
                  <ArrowUpIcon size={16} />
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>

      {open && (
        <div className="fixed inset-0 z-30 bg-white lg:static lg:z-auto lg:w-[min(36rem,45vw)] lg:shrink-0 lg:border-l lg:border-line">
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
