'use client';

import type { AuthUser, MeResponse } from '@docchat/shared';
import { usePathname, useRouter } from 'next/navigation';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { api, SESSION_ENDED } from '../lib/api';

interface Session {
  /** undefined while loading, null when logged out. */
  user: AuthUser | null | undefined;
  refresh: () => Promise<AuthUser | null>;
  logout: () => Promise<void>;
}

const SessionContext = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null | undefined>(undefined);

  const refresh = useCallback(async () => {
    const res = await api<MeResponse>('/auth/me');
    const next = res.ok ? res.data.user : null;
    setUser(next);
    return next;
  }, []);

  const logout = useCallback(async () => {
    await api('/auth/logout', { method: 'POST' });
    setUser(null);
  }, []);

  useEffect(() => {
    void api<MeResponse>('/auth/me').then((res) => setUser(res.ok ? res.data.user : null));
    const ended = () => setUser(null);
    window.addEventListener(SESSION_ENDED, ended);
    return () => window.removeEventListener(SESSION_ENDED, ended);
  }, []);

  const value = useMemo(() => ({ user, refresh, logout }), [user, refresh, logout]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error('useSession outside SessionProvider');
  return session;
}

/** Renders children only for a logged-in user; sends anyone else to log in. */
export function RequireUser({ children }: { children: (user: AuthUser) => ReactNode }) {
  const { user } = useSession();
  const router = useRouter();
  const pathname = usePathname();
  useEffect(() => {
    if (user === null) router.replace(`/login?next=${encodeURIComponent(pathname)}`);
  }, [user, router, pathname]);
  if (!user) return null;
  return children(user);
}
