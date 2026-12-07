'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { api, ApiError } from '@/lib/api';
import { Alert, Button, Field, Input } from '@/components/ui';
import { LegalFooter } from '@/components/legal';
import { LegalConsentField } from '@/components/legal-consent';
import { BRAND } from '@/lib/brand';
import { useAuth, authDestination, authLinkHref } from '@/components/auth-context';

export default function RegisterPage() {
  const router = useRouter();
  const { refresh } = useAuth();
  const [name, setName] = React.useState('');
  const [email, setEmail] = React.useState('');
  const [password, setPassword] = React.useState('');
  // Batch A: the person must accept the current legal documents. The
  // checkbox gates the submit here; the API independently refuses a
  // registration that does not name the current versions.
  const [acceptedLegal, setAcceptedLegal] = React.useState(false);
  const consentRef = React.useRef<HTMLInputElement>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({});
  const [busy, setBusy] = React.useState(false);
  // The current query string, read AFTER mount so the server HTML and the first
  // client render are identical (no hydration mismatch); the "Sign in" link
  // then carries a safe `next` back to sign-in.
  const [search, setSearch] = React.useState('');

  React.useEffect(() => {
    setSearch(window.location.search);
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setFieldErrors({});
    if (!acceptedLegal) {
      const message = 'Please accept the Terms of Use and Privacy Notice to create an account.';
      setFieldErrors({ legal: message });
      setError(message);
      consentRef.current?.focus();
      return;
    }
    setBusy(true);
    try {
      await api.register({ name: name || undefined, email, password });
      await refresh();
      // Back to the page the visitor came from (e.g. Settings after "Subscribe
      // in Settings"), or the dashboard. Same-origin paths only; `replace` so
      // Back never returns to a completed sign-up form.
      router.replace(authDestination(window.location.search));
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.fields) {
          // Server-side consent problems (missing or outdated versions) are
          // reported on the checkbox itself, not as an orphan field error.
          const legal = Object.entries(err.fields).find(([k]) => k.startsWith('acceptedLegalVersions'));
          if (legal) {
            const message =
              'The legal documents were updated or not accepted. Please review the current versions and tick the box.';
            setFieldErrors({ legal: message });
            setError(message);
            consentRef.current?.focus();
          } else {
            setFieldErrors(Object.fromEntries(Object.entries(err.fields).map(([k, v]) => [k, v[0] ?? ''])));
            setError('Please fix the highlighted fields.');
          }
        } else {
          setError(err.message);
          if (/Terms of Use|Privacy Notice|legal documents/i.test(err.message)) consentRef.current?.focus();
        }
      } else {
        setError('Something went wrong. Try again.');
      }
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
          <h1 className="text-lg font-semibold text-ink-50">Create your account</h1>
          <p className="mt-1 text-sm text-ink-300">Start defining your strategies</p>
        </div>
        <form onSubmit={submit} className="space-y-4 rounded-lg border border-ink-700 bg-ink-800 p-6">
          {error && <Alert tone="danger">{error}</Alert>}
          <Field label="Name" hint="Optional">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" autoComplete="name" />
          </Field>
          <Field label="Email" error={fieldErrors.email}>
            <Input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              autoComplete="email"
              required
            />
          </Field>
          <Field
            label="Password"
            error={fieldErrors.password}
            hint="At least 8 characters, with a letter and a number"
          >
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              autoComplete="new-password"
              minLength={8}
              maxLength={128}
              required
            />
          </Field>
          <LegalConsentField
            checked={acceptedLegal}
            onChange={(next) => {
              setAcceptedLegal(next);
              if (next && fieldErrors.legal) setFieldErrors(({ legal: _legal, ...rest }) => rest);
            }}
            error={fieldErrors.legal}
            inputRef={consentRef}
            disabled={busy}
          />
          <Button type="submit" disabled={busy} className="w-full">
            {busy ? 'Creating account…' : 'Create account'}
          </Button>
          <p className="text-center text-xs text-ink-300">
            Already have an account?{' '}
            <Link href={authLinkHref('/login', search)} className="text-signal-400 hover:underline">
              Sign in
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
