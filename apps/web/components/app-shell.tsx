'use client';

import type { ConversationListResponse, UsageResponse } from '@docchat/shared';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { startChat } from '../lib/chat';
import { formatMegabytes } from '../lib/format';
import { useResource } from '../lib/use-resource';
import { ChatIcon, LibraryIcon, LogoMark, LogoutIcon, PlusIcon } from './icons';
import { RequireUser, useSession } from './session';
import { ProgressBar, Spinner } from './ui';

const NAV = [
  { href: '/library', label: 'Library', icon: LibraryIcon },
  { href: '/chat', label: 'Chats', icon: ChatIcon },
];

/**
 * Frame for the logged-in pages: a fixed sidebar on wide screens, a top bar
 * on small ones. `fill` gives the page the full viewport height to manage
 * its own scrolling (the chat).
 */
export function AppShell({ children, fill = false }: { children: ReactNode; fill?: boolean }) {
  return (
    <RequireUser>
      {() => (
        <div className="min-h-screen">
          <a
            href="#main"
            className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-lg focus:bg-white focus:px-3 focus:py-2 focus:shadow"
          >
            Skip to content
          </a>
          <Sidebar />
          <MobileBar />
          <main
            id="main"
            className={
              fill ? 'lg:pl-64' : 'px-5 py-8 sm:px-8 lg:pl-[calc(16rem+2.5rem)] lg:pr-10 lg:py-10'
            }
          >
            {fill ? children : <div className="mx-auto max-w-5xl animate-rise">{children}</div>}
          </main>
        </div>
      )}
    </RequireUser>
  );
}

function NewChatButton({ className = '' }: { className?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void startChat().then((res) => {
          setBusy(false);
          if (res.ok) router.push(res.href);
        });
      }}
      className={`flex items-center justify-center gap-2 rounded-lg bg-ink px-3 py-2 text-sm font-medium text-white shadow-sm transition hover:bg-zinc-800 active:scale-[0.98] disabled:opacity-70 ${className}`}
    >
      {busy ? <Spinner className="h-3.5 w-3.5" /> : <PlusIcon size={15} />}
      New chat
    </button>
  );
}

function Sidebar() {
  const pathname = usePathname();
  const { user, logout } = useSession();
  const router = useRouter();
  const chats = useResource<ConversationListResponse>('/conversations');
  const usage = useResource<UsageResponse>('/usage');
  const { reload: reloadChats } = chats;
  const { reload: reloadUsage } = usage;
  // Refetched when the page changes, so a new chat or upload shows up.
  useEffect(() => {
    void reloadChats();
    void reloadUsage();
  }, [pathname, reloadChats, reloadUsage]);
  const recent =
    chats.resource.state === 'ready' ? chats.resource.data.conversations.slice(0, 12) : [];
  const usageData = usage.resource.state === 'ready' ? usage.resource.data : null;

  return (
    <aside className="fixed inset-y-0 left-0 z-20 hidden w-64 flex-col border-r border-line bg-white lg:flex">
      <Link href="/library" className="flex items-center gap-2.5 px-5 pt-5 pb-4">
        <LogoMark />
        <span className="text-[15px] font-semibold tracking-tight">DocChat</span>
      </Link>
      <div className="px-3">
        <NewChatButton className="w-full" />
      </div>
      <nav aria-label="Main" className="mt-4 space-y-0.5 px-3">
        {NAV.map(({ href, label, icon: NavIcon }) => {
          const active = pathname === href || (href === '/library' && pathname.startsWith(href));
          return (
            <Link
              key={href}
              href={href}
              aria-current={active ? 'page' : undefined}
              className={`flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm transition ${active ? 'bg-zinc-100 font-medium text-ink' : 'text-zinc-600 hover:bg-zinc-50 hover:text-ink'}`}
            >
              <NavIcon size={16} />
              {label}
            </Link>
          );
        })}
      </nav>

      <div className="mt-6 min-h-0 flex-1 overflow-y-auto px-3">
        <p className="px-2.5 pb-1.5 text-[0.7rem] font-medium tracking-wide text-zinc-400 uppercase">
          Recent chats
        </p>
        {chats.resource.state === 'ready' && recent.length === 0 && (
          <p className="px-2.5 text-xs text-zinc-400">Your chats will appear here.</p>
        )}
        <ul className="space-y-0.5">
          {recent.map((c) => {
            const active = pathname === `/chat/${c.id}`;
            return (
              <li key={c.id}>
                <Link
                  href={`/chat/${c.id}`}
                  aria-current={active ? 'page' : undefined}
                  className={`block truncate rounded-lg px-2.5 py-1.5 text-[13px] transition ${active ? 'bg-accent-soft font-medium text-accent-strong' : 'text-zinc-600 hover:bg-zinc-50 hover:text-ink'}`}
                >
                  {c.title ?? 'New chat'}
                </Link>
              </li>
            );
          })}
        </ul>
      </div>

      <div className="space-y-4 border-t border-line p-4">
        {usageData && (
          <div className="text-xs">
            <div className="mb-1.5 flex justify-between text-zinc-500">
              <span>Storage</span>
              <span className="font-mono text-[0.68rem]">
                {formatMegabytes(usageData.storage.usedBytes)} of{' '}
                {formatMegabytes(usageData.storage.limitBytes)}
              </span>
            </div>
            <ProgressBar
              value={usageData.storage.usedBytes / usageData.storage.limitBytes}
              label="Storage used"
            />
          </div>
        )}
        <div className="flex items-center gap-2">
          <Link
            href="/account"
            aria-current={pathname === '/account' ? 'page' : undefined}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-lg p-1 hover:bg-zinc-50"
          >
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent-soft text-xs font-semibold text-accent-strong uppercase">
              {user?.email.slice(0, 1)}
            </span>
            <span className="truncate text-[13px] text-zinc-600">{user?.email}</span>
          </Link>
          <button
            type="button"
            aria-label="Log out"
            title="Log out"
            onClick={() => void logout().then(() => router.replace('/login'))}
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-50 hover:text-ink"
          >
            <LogoutIcon size={16} />
          </button>
        </div>
      </div>
    </aside>
  );
}

function MobileBar() {
  const pathname = usePathname();
  return (
    <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-line bg-white/90 px-4 backdrop-blur lg:hidden">
      <Link href="/library" aria-label="DocChat home">
        <LogoMark size={26} />
      </Link>
      <nav aria-label="Main" className="flex gap-1">
        {NAV.map(({ href, label }) => (
          <Link
            key={href}
            href={href}
            aria-current={pathname.startsWith(href) ? 'page' : undefined}
            className={`rounded-lg px-2.5 py-1.5 text-sm ${pathname.startsWith(href) ? 'bg-zinc-100 font-medium' : 'text-zinc-600'}`}
          >
            {label}
          </Link>
        ))}
        <Link href="/account" className="rounded-lg px-2.5 py-1.5 text-sm text-zinc-600">
          Account
        </Link>
      </nav>
      <NewChatButton className="ml-auto px-2.5 py-1.5" />
    </header>
  );
}
