'use client';

import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, type MeResponse } from '@docchat/shared';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { useSession } from './session';
import { Button, Field, inputClass, Notice } from './ui';

const SIGNUP_LOGIN_FAILED =
  "Couldn't sign you in. If you already have an account, log in with your existing password.";

/** Only same-site paths, so ?next= can't send people elsewhere. */
function safeNext(next: string | null): string {
  return next && next.startsWith('/') && !next.startsWith('//') ? next : '/library';
}

export function AuthForm({ mode }: { mode: 'login' | 'signup' }) {
  const { user, refresh } = useSession();
  const router = useRouter();
  const next = safeNext(useSearchParams().get('next'));
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (user) router.replace(next);
  }, [user, router, next]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const credentials = { email, password };
    if (mode === 'signup') {
      const signup = await api('/auth/signup', { method: 'POST', body: credentials });
      if (!signup.ok) {
        setError(signup.error);
        setBusy(false);
        return;
      }
    }
    // After signup, log in with the same details straight away. The signup
    // answer is the same whether or not the email was already registered,
    // so this is how we find out whether the account is usable.
    const login = await api<MeResponse>('/auth/login', { method: 'POST', body: credentials });
    if (!login.ok) {
      setError(mode === 'signup' && login.status === 401 ? SIGNUP_LOGIN_FAILED : login.error);
      setBusy(false);
      return;
    }
    await refresh();
    router.replace(next);
  }

  const signup = mode === 'signup';
  return (
    <main className="flex min-h-screen items-center justify-center px-6 py-12">
      <div className="w-full max-w-sm">
        <p className="font-serif text-2xl font-semibold tracking-tight">DocChat</p>
        <p className="mt-1 text-sm text-muted">
          Answers from your own documents, with every claim cited.
        </p>
        <div className="mt-8 rounded-lg border border-line bg-white p-6">
          <h1 className="font-serif text-xl">{signup ? 'Create an account' : 'Log in'}</h1>
          <form className="mt-5 space-y-4" onSubmit={(e) => void submit(e)} noValidate={false}>
            <Field id="email" label="Email">
              <input
                id="email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className={inputClass}
              />
            </Field>
            <Field
              id="password"
              label="Password"
              {...(signup ? { hint: `At least ${PASSWORD_MIN_LENGTH} characters.` } : {})}
            >
              <input
                id="password"
                type="password"
                autoComplete={signup ? 'new-password' : 'current-password'}
                required
                minLength={signup ? PASSWORD_MIN_LENGTH : 1}
                maxLength={PASSWORD_MAX_LENGTH}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                aria-describedby={signup ? 'password-hint' : undefined}
                className={inputClass}
              />
            </Field>
            {error && <Notice tone="error">{error}</Notice>}
            <Button type="submit" variant="primary" busy={busy} className="w-full">
              {signup ? 'Create account' : 'Log in'}
            </Button>
          </form>
        </div>
        <p className="mt-4 text-center text-sm text-muted">
          {signup ? 'Already have an account? ' : 'New to DocChat? '}
          <Link
            href={signup ? '/login' : '/signup'}
            className="font-medium text-accent hover:underline"
          >
            {signup ? 'Log in' : 'Create an account'}
          </Link>
        </p>
      </div>
    </main>
  );
}
