'use client';

import type { ConversationListResponse } from '@docchat/shared';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { AppShell } from '../../components/app-shell';
import { Button, EmptyState, Notice, Skeleton } from '../../components/ui';
import { startChat } from '../../lib/chat';
import { formatDateTime } from '../../lib/format';
import { useResource } from '../../lib/use-resource';

export default function ChatsPage() {
  return (
    <AppShell>
      <Chats />
    </AppShell>
  );
}

function Chats() {
  const router = useRouter();
  const { resource, reload } = useResource<ConversationListResponse>('/conversations');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function create() {
    setBusy(true);
    setError(null);
    const res = await startChat();
    if (res.ok) {
      router.push(res.href);
    } else {
      setBusy(false);
      setError(res.error);
    }
  }

  const newChat = (
    <Button variant="primary" busy={busy} onClick={() => void create()}>
      New chat
    </Button>
  );

  return (
    <div className="space-y-6">
      <div className="flex items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-4xl tracking-tight">Chats</h1>
          <p className="mt-1 text-sm text-muted">
            Every answer is checked against your documents before you see it.
          </p>
        </div>
        {newChat}
      </div>
      {error && <Notice tone="error">{error}</Notice>}
      {resource.state === 'loading' && (
        <div className="space-y-2" aria-label="Loading chats">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-14 w-full" />
          ))}
        </div>
      )}
      {resource.state === 'error' && (
        <Notice tone="error" title="Your chats couldn't be loaded">
          {resource.error.error}{' '}
          <button type="button" className="underline" onClick={() => void reload()}>
            Try again
          </button>
        </Notice>
      )}
      {resource.state === 'ready' && resource.data.conversations.length === 0 && (
        <EmptyState title="No chats yet" action={newChat}>
          Ask a question about your documents. You can also start from a suggested question on a
          document&apos;s page in the library.
        </EmptyState>
      )}
      {resource.state === 'ready' && resource.data.conversations.length > 0 && (
        <ul className="divide-y divide-line rounded-lg border border-line bg-white">
          {resource.data.conversations.map((conversation) => (
            <li key={conversation.id}>
              <Link
                href={`/chat/${conversation.id}`}
                className="flex items-baseline justify-between gap-4 px-5 py-3.5 hover:bg-neutral-50"
              >
                <span className="truncate font-medium">{conversation.title ?? 'New chat'}</span>
                <span className="shrink-0 text-xs text-muted">
                  {formatDateTime(conversation.updatedAt)}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
