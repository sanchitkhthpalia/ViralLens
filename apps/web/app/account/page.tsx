'use client';

import type { UsageResponse } from '@docchat/shared';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { AppShell } from '../../components/app-shell';
import { useSession } from '../../components/session';
import { Button, Dialog, Field, inputClass, Notice } from '../../components/ui';
import { api } from '../../lib/api';
import { formatMegabytes, plural } from '../../lib/format';
import { useResource } from '../../lib/use-resource';

export default function AccountPage() {
  return (
    <AppShell>
      <Account />
    </AppShell>
  );
}

function Account() {
  const { user, logout } = useSession();
  const router = useRouter();
  const usage = useResource<UsageResponse>('/usage');
  const [confirming, setConfirming] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signOut() {
    await logout();
    router.replace('/login');
  }

  async function deleteAccount(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const res = await api('/auth/account', { method: 'DELETE', body: { password } });
    setBusy(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    await logout();
    router.replace('/signup');
  }

  return (
    <div className="max-w-2xl space-y-8">
      <div>
        <h1 className="font-display text-4xl tracking-tight">Account</h1>
        <p className="mt-1 text-sm text-muted">{user?.email}</p>
      </div>

      <section className="rounded-lg border border-line bg-white p-6">
        <h2 className="text-base font-semibold tracking-tight">Usage</h2>
        {usage.resource.state === 'ready' ? (
          <p className="mt-2 text-sm">
            {formatMegabytes(usage.resource.data.storage.usedBytes)} of{' '}
            {formatMegabytes(usage.resource.data.storage.limitBytes)} used, in{' '}
            {usage.resource.data.documents.count} of{' '}
            {plural(usage.resource.data.documents.limit, 'document')}.
          </p>
        ) : usage.resource.state === 'error' ? (
          <p className="mt-2 text-sm text-muted">{usage.resource.error.error}</p>
        ) : (
          <p className="mt-2 text-sm text-muted">Loading</p>
        )}
        <Button className="mt-4" onClick={() => void signOut()}>
          Log out
        </Button>
      </section>

      <section className="rounded-lg border border-red-200 bg-white p-6">
        <h2 className="text-base font-semibold tracking-tight">Delete account</h2>
        <p className="mt-2 text-sm text-muted">
          Removes your account and everything in it: every document and version, their files,
          passages and summaries, and all your chats.
        </p>
        <Button variant="danger" className="mt-4" onClick={() => setConfirming(true)}>
          Delete account
        </Button>
      </section>

      <Dialog
        open={confirming}
        onClose={() => {
          setConfirming(false);
          setPassword('');
          setError(null);
        }}
        title="Delete your account?"
      >
        <form onSubmit={(e) => void deleteAccount(e)} className="space-y-4">
          <p>
            This permanently deletes your account, all your documents and files, and all your chats.
            It can&apos;t be undone.
          </p>
          <p className="text-xs text-muted">
            Database backups kept by our host, and text already sent to the AI provider to answer
            questions, are outside what DocChat can delete. The README explains both.
          </p>
          <Field id="delete-password" label="Enter your password to confirm">
            <input
              id="delete-password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className={inputClass}
            />
          </Field>
          {error && <Notice tone="error">{error}</Notice>}
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirming(false)}>Cancel</Button>
            <Button type="submit" variant="danger" busy={busy} disabled={!password}>
              Delete everything
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
