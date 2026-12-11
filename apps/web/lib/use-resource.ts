'use client';

import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { api, type ApiError } from './api';

export type Resource<T> =
  { state: 'loading' } | { state: 'error'; error: ApiError } | { state: 'ready'; data: T };

const LOADING = { state: 'loading' } as const;

/**
 * Loads GET /api{path}. reload() fetches again without going back to the
 * loading state, so polling doesn't flash skeletons. Each result is kept
 * with the path it belongs to, so a new path shows loading until its own
 * answer arrives, and a late answer for an old path is never shown.
 */
export function useResource<T>(path: string) {
  const [entry, setEntry] = useState<{ path: string; resource: Resource<T> } | null>(null);
  const latest = useRef(path);
  useEffect(() => {
    latest.current = path;
  }, [path]);

  const reload = useCallback(async () => {
    const res = await api<T>(path);
    if (latest.current !== path) return;
    setEntry({
      path,
      resource: res.ok ? { state: 'ready', data: res.data } : { state: 'error', error: res },
    });
  }, [path]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const replace = useCallback(
    (data: T) => setEntry({ path, resource: { state: 'ready', data } }),
    [path],
  );
  const resource: Resource<T> = entry?.path === path ? entry.resource : LOADING;
  return { resource, reload, replace };
}

/** Calls fn every intervalMs while active is true and the tab is visible. */
export function usePolling(fn: () => unknown, intervalMs: number, active: boolean) {
  const tick = useEffectEvent(() => {
    if (document.visibilityState === 'visible') void fn();
  });
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(tick, intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs, active]);
}
