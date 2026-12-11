'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { RequireUser } from './session';

const NAV = [
  { href: '/library', label: 'Library' },
  { href: '/chat', label: 'Chats' },
];

/** Header and page frame for the logged-in pages. */
export function AppShell({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  const pathname = usePathname();
  return (
    <RequireUser>
      {(user) => (
        <div className="min-h-screen">
          <a
            href="#main"
            className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded focus:bg-white focus:px-3 focus:py-2"
          >
            Skip to content
          </a>
          <header className="border-b border-line bg-white">
            <div
              className={`mx-auto flex h-14 items-center gap-8 px-6 ${wide ? 'max-w-screen-2xl' : 'max-w-5xl'}`}
            >
              <Link href="/library" className="font-serif text-lg font-semibold tracking-tight">
                DocChat
              </Link>
              <nav aria-label="Main" className="flex gap-1">
                {NAV.map((item) => {
                  const active = pathname.startsWith(item.href);
                  return (
                    <Link
                      key={item.href}
                      href={item.href}
                      aria-current={active ? 'page' : undefined}
                      className={`rounded-md px-3 py-1.5 text-sm ${active ? 'bg-accent-soft font-medium text-accent-strong' : 'text-muted hover:text-ink'}`}
                    >
                      {item.label}
                    </Link>
                  );
                })}
              </nav>
              <Link
                href="/account"
                className="ml-auto max-w-56 truncate text-sm text-muted hover:text-ink"
                aria-current={pathname === '/account' ? 'page' : undefined}
              >
                {user.email}
              </Link>
            </div>
          </header>
          <main
            id="main"
            className={`mx-auto px-6 py-8 ${wide ? 'max-w-screen-2xl' : 'max-w-5xl'}`}
          >
            {children}
          </main>
        </div>
      )}
    </RequireUser>
  );
}
