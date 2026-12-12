'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { Spinner } from './ui';

// The free api host sleeps when idle and takes up to a minute to wake.
// Pages render only once /health answers, so their first requests don't
// fail against a sleeping server.
const PING_TIMEOUT_MS = 15_000;
const RETRY_MS = 2_000;
// A warm server answers well within this; only show the message after it.
const SHOW_AFTER_MS = 800;

async function ping(): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PING_TIMEOUT_MS);
  try {
    const res = await fetch('/api/health', { cache: 'no-store', signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function WakeGate({ children }: { children: ReactNode }) {
  const [awake, setAwake] = useState(false);
  const [showMessage, setShowMessage] = useState(false);
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const messageTimer = setTimeout(() => setShowMessage(true), SHOW_AFTER_MS);
    const slowTimer = setTimeout(() => setSlow(true), 90_000);
    void (async () => {
      while (!cancelled) {
        if (await ping()) {
          if (!cancelled) setAwake(true);
          return;
        }
        // Don't hammer the proxy while the server boots.
        await new Promise((r) => setTimeout(r, RETRY_MS));
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(messageTimer);
      clearTimeout(slowTimer);
    };
  }, []);

  if (awake) return children;
  if (!showMessage) return null;
  return (
    <main className="flex min-h-screen items-center justify-center px-6">
      <div className="max-w-md text-center" role="status" aria-live="polite">
        <Spinner className="h-6 w-6 text-accent" />
        <p className="mt-4 text-base font-semibold tracking-tight">
          Waking up the server, this can take up to a minute on the free tier
        </p>
        <p className="mt-2 text-sm text-muted">
          {slow
            ? 'This is taking longer than usual. We keep trying; you can also reload the page.'
            : 'DocChat runs on free hosting that sleeps when nobody is using it.'}
        </p>
      </div>
    </main>
  );
}
