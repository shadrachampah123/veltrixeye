'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { api, ApiError } from '@/lib/api';
import { Alert, Button, Field, Input } from '@/components/ui';
import { LegalFooter } from '@/components/legal';
import { BRAND } from '@/lib/brand';
import { useAuth, authDestination, authLinkHref } from '@/components/auth-context';

/** Where to go after signing in: the remembered `?next=` page, else the dashboard. */
function destination(): string {
  if (typeof window === 'undefined') return '/dashboard';
  return authDestination(window.location.search);
}

export default function LoginPage() {
  const router = useRouter();
  const { refresh } = useAuth();
  const [email, setEmail] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  // The current query string, read AFTER mount so the server HTML and the first
  // client render are identical (no hydration mismatch); the "Create one" link
  // then carries a safe `next` over to sign-up.
  const [search, setSearch] = React.useState('');

  React.useEffect(() => {
    setSearch(window.location.search);
    // Already signed in? Go to the remembered page, else the dashboard.
    api
      .me()
      .then(() => router.replace(destination()))
      .catch(() => {});
  }, [router]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.login({ email, password });
      await refresh();
      router.replace(destination());
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex flex-col items-center">
          <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-lg bg-signal-600 font-mono text-lg font-bold text-white">
            {BRAND.short}
          </div>
          <h1 className="text-lg font-semibold text-ink-50">Sign in to {BRAND.name}</h1>
          <p className="mt-1 text-sm text-ink-400">{BRAND.tagline}</p>
        </div>
        <form onSubmit={submit} className="space-y-4 rounded-lg border border-ink-700 bg-ink-800 p-6">
          {error && <Alert tone="danger">{error}</Alert>}
          <Field label="Email">
            <Input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              autoComplete="email"
              required
            />
          </Field>
          <Field label="Password">
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              autoComplete="current-password"
              required
            />
          </Field>
          <div className="text-right">
            <Link href="/forgot-password" className="text-xs text-signal-400 hover:underline">
              Forgot password?
            </Link>
          </div>
          <Button type="submit" disabled={busy} className="w-full">
            {busy ? 'Signing in…' : 'Sign in'}
          </Button>
          <p className="text-center text-xs text-ink-400">
            No account?{' '}
            <Link href={authLinkHref('/register', search)} className="text-signal-400 hover:underline">
              Create one
            </Link>
          </p>
        </form>
        <footer className="mt-6">
          <LegalFooter />
        </footer>
      </div>
    </div>
  );
}
