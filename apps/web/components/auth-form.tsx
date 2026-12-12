'use client';

import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, type MeResponse } from '@docchat/shared';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { LayersIcon, LockIcon, LogoMark, ShieldCheckIcon, TrashIcon } from './icons';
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
    <main className="grid min-h-screen lg:grid-cols-[1.1fr_1fr]">
      <BrandPanel />
      <div className="flex items-center justify-center px-6 py-12">
        <div className="w-full max-w-sm animate-rise">
          <div className="flex items-center gap-2.5 lg:hidden">
            <LogoMark />
            <span className="text-[15px] font-semibold tracking-tight">DocChat</span>
          </div>
          <h1 className="mt-8 font-display text-4xl tracking-tight lg:mt-0">
            {signup ? 'Create your account' : 'Welcome back'}
          </h1>
          <p className="mt-1.5 text-sm text-muted">
            {signup
              ? 'Upload your documents and get answers you can check.'
              : 'Log in to your documents and chats.'}
          </p>
          <form className="mt-8 space-y-4" onSubmit={(e) => void submit(e)}>
            <Field id="email" label="Email">
              <input
                id="email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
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
            <Button type="submit" variant="dark" busy={busy} className="w-full py-2.5">
              {signup ? 'Create account' : 'Log in'}
            </Button>
          </form>
          <p className="mt-6 text-center text-sm text-muted">
            {signup ? 'Already have an account? ' : 'New to DocChat? '}
            <Link
              href={signup ? '/login' : '/signup'}
              className="font-medium text-accent hover:text-accent-strong"
            >
              {signup ? 'Log in' : 'Create an account'}
            </Link>
          </p>
        </div>
      </div>
    </main>
  );
}

const PROMISES = [
  {
    icon: ShieldCheckIcon,
    title: 'Every claim is checked',
    text: 'Each sentence quotes your document word for word. Anything that can’t be verified is left out.',
  },
  {
    icon: LockIcon,
    title: 'Private by design',
    text: 'Your files are isolated in the database itself. No one else can reach them.',
  },
  {
    icon: LayersIcon,
    title: 'Always the newest version',
    text: 'Upload a new version and older ones stop answering.',
  },
  {
    icon: TrashIcon,
    title: 'Delete means gone',
    text: 'The file, its passages and every answer that quoted it.',
  },
];

/** The left half of the auth pages: what DocChat promises, and a sample answer. */
function BrandPanel() {
  return (
    <section className="relative hidden overflow-hidden bg-ink px-12 py-12 text-white lg:flex lg:flex-col">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 opacity-[0.07] [background-image:radial-gradient(#fff_1px,transparent_1px)] [background-size:22px_22px]"
      />
      <div className="relative flex items-center gap-2.5">
        <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true">
          <rect width="32" height="32" rx="9" fill="#fafafa" />
          <path d="M10 9h8.5a4.5 4.5 0 0 1 4.5 4.5V23H10z" fill="#18181b" />
          <path
            d="M13.5 14h6M13.5 17.5h6M13.5 21h3.5"
            stroke="#818cf8"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
        <span className="text-[15px] font-semibold tracking-tight">DocChat</span>
      </div>

      <div className="relative mt-auto max-w-lg">
        <h2 className="font-display text-5xl leading-[1.05] tracking-tight">
          Answers you can <em className="text-indigo-300">check</em>, from documents you trust.
        </h2>

        <figure className="mt-10 rounded-2xl bg-white/[0.06] p-5 ring-1 ring-white/10 backdrop-blur">
          <p className="text-xs text-zinc-400">What notice period does the contract require?</p>
          <p className="mt-3 text-[15px] leading-relaxed text-zinc-100">
            Either party can end the contract with 30 days&apos; written notice.
            <span className="ml-1 inline-flex h-5 min-w-5 items-center justify-center rounded-md bg-indigo-400/20 px-1 align-[0.1em] text-[0.68rem] font-semibold text-indigo-200">
              1
            </span>
          </p>
          <figcaption className="mt-4 flex items-start gap-3 rounded-xl bg-black/30 p-3 text-xs">
            <span className="mt-0.5 shrink-0 whitespace-nowrap rounded bg-amber-300/90 px-1 font-mono text-[0.65rem] font-semibold text-amber-950">
              p. 4
            </span>
            <span className="text-zinc-300">
              &ldquo;…may terminate this agreement by giving{' '}
              <mark className="rounded-sm bg-amber-300/30 px-0.5 text-amber-100">
                thirty (30) days&apos; written notice
              </mark>
              …&rdquo;
              <span className="mt-1 block text-zinc-500">Service agreement, v2</span>
            </span>
          </figcaption>
        </figure>

        <ul className="mt-10 grid grid-cols-2 gap-x-6 gap-y-5">
          {PROMISES.map(({ icon: PromiseIcon, title, text }) => (
            <li key={title} className="flex gap-3">
              <PromiseIcon size={18} className="mt-0.5 shrink-0 text-indigo-300" />
              <div>
                <p className="text-sm font-medium">{title}</p>
                <p className="mt-0.5 text-xs leading-relaxed text-zinc-400">{text}</p>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
