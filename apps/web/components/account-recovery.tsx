'use client';

/**
 * Batch 2 — account recovery & e-mail verification UI.
 *
 * Every screen here is a plain client component built from the shared
 * primitives (Field / Input / Button / Alert / Badge / Spinner) so it inherits
 * the VeltrixEye palette, focus rings and responsive layout.
 *
 * Security rules mirrored from the API:
 *  - forgot-password ALWAYS shows the same confirmation, whatever the API
 *    answered — the UI never hints whether an address exists;
 *  - the token from the link is validated against the 43-char base64url shape
 *    before any request, never stored (no localStorage / cookie) and never
 *    rendered;
 *  - the new password is checked against the SAME policy the API enforces
 *    (contracts `passwordSchema`) before it is sent, with a confirmation
 *    field and a visibility toggle for each;
 *  - after a successful reset the requester is already signed in (the API
 *    set a fresh session cookie) — the UI refreshes the session and routes.
 */
import * as React from 'react';
import Link from 'next/link';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/components/auth-context';
import { Alert, Badge, Button, Field, Input, Spinner, buttonClass } from '@/components/ui';
import { BRAND } from '@/lib/brand';
import {
  FORGOT_PASSWORD_HINT,
  PASSWORD_POLICY_HINT,
  describeError,
  formatCountdown,
  newPasswordProblems,
  retryAfterMsFromMessage,
  readAccountToken,
  stripTokenFromUrl,
} from '@/lib/account-recovery';

const CARD = 'space-y-4 rounded-lg border border-ink-700 bg-ink-800 p-6';
const LINK = 'text-signal-400 hover:underline';

function BackToSignIn() {
  return (
    <p className="text-center text-xs text-ink-300">
      Remembered it?{' '}
      <Link href="/login" className={LINK}>
        Back to sign in
      </Link>
    </p>
  );
}

/* ------------------------------------------------------------------ */
/* Forgot password                                                     */
/* ------------------------------------------------------------------ */

export function ForgotPasswordForm() {
  const [email, setEmail] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [sent, setSent] = React.useState<string | null>(null);
  const [failed, setFailed] = React.useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFailed(false);
    try {
      await api.forgotPassword({ email });
      // Whatever the API said about this address, the user sees this:
      setSent(FORGOT_PASSWORD_HINT);
    } catch (err) {
      // Network / 429 / 5xx: say so honestly — never pretend a link was sent.
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  if (sent) {
    return (
      <div className={CARD}>
        <Alert tone="success" title="Check your inbox" role="status">
          {sent}
        </Alert>
        <p className="text-xs text-ink-300">
          If it does not arrive within a few minutes, check spam or try again later. For security we cannot confirm whether an address is registered.
        </p>
        <Button
          variant="secondary"
          className="w-full"
          onClick={() => {
            setSent(null);
            setEmail('');
          }}
        >
          Use a different email
        </Button>
        <BackToSignIn />
      </div>
    );
  }

  return (
    <form onSubmit={submit} className={CARD}>
      {failed && (
        <Alert tone="danger" role="alert">
          We could not send that request just now. Please wait a minute and try again.
        </Alert>
      )}
      <Field label="Email" hint="The address you signed up with">
        <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" autoComplete="email" required maxLength={254} />
      </Field>
      <Button type="submit" disabled={busy} className="w-full">
        {busy ? 'Sending…' : 'Send reset link'}
      </Button>
      <BackToSignIn />
    </form>
  );
}

/* ------------------------------------------------------------------ */
/* Reset password                                                      */
/* ------------------------------------------------------------------ */

function PasswordInput({ id, label, value, onChange, invalid }: { id: string; label: string; value: string; onChange: (value: string) => void; invalid?: boolean }) {
  const [visible, setVisible] = React.useState(false);
  return (
    <div className="relative">
      <Input
        id={id}
        type={visible ? 'text' : 'password'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="new-password"
        aria-invalid={invalid || undefined}
        className="pr-24"
        required
      />
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
        aria-pressed={visible}
        aria-label={visible ? `Hide ${label}` : `Show ${label}`}
        className="absolute inset-y-0 right-2 my-auto h-7 rounded px-2 text-xs font-medium text-ink-300 hover:text-ink-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-signal-500"
      >
        {visible ? 'Hide' : 'Show'}
      </button>
    </div>
  );
}

export function ResetPasswordForm({ token, onSignedIn }: { token: string; onSignedIn?: () => void | Promise<void> }) {
  const [password, setPassword] = React.useState('');
  const [confirm, setConfirm] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [problems, setProblems] = React.useState<{ password?: string; confirm?: string }>({});
  const [failure, setFailure] = React.useState<'invalid' | 'other' | null>(null);
  const [done, setDone] = React.useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const found = newPasswordProblems(password, confirm);
    setProblems(found);
    if (found.password || found.confirm) return;
    setBusy(true);
    setFailure(null);
    try {
      await api.resetPassword({ token, password });
      setDone(true);
      setPassword('');
      setConfirm('');
      await onSignedIn?.();
    } catch (err) {
      if (err instanceof ApiError && err.status === 400 && err.code === 'invalid_input' && !err.fields?.password) {
        setFailure('invalid');
      } else if (err instanceof ApiError && err.fields?.password) {
        setProblems({ password: err.fields.password[0] });
      } else {
        setFailure('other');
      }
    } finally {
      setBusy(false);
    }
  };

  if (failure === 'invalid') {
    return (
      <div className={CARD}>
        <Alert tone="danger" title="This link is not valid" role="alert">
          It may have expired (links last 30 minutes), already been used, or been replaced by a newer request.
        </Alert>
        <Link href="/forgot-password" className={buttonClass('primary', 'w-full')}>
          Request a new link
        </Link>
        <BackToSignIn />
      </div>
    );
  }

  if (done) {
    return (
      <div className={CARD}>
        <Alert tone="success" title="Password updated" role="status">
          Your password was changed and every other device was signed out. You are signed in on this one.
        </Alert>
        <Link href="/dashboard" className={buttonClass('primary', 'w-full')}>
          Go to dashboard
        </Link>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className={CARD}>
      {failure === 'other' && (
        <Alert tone="danger" role="alert">
          We could not reset the password just now. Please try again.
        </Alert>
      )}
      <div role="status" aria-live="polite" className="sr-only">
        {busy ? 'Resetting password' : ''}
      </div>
      <Field label="New password" hint={PASSWORD_POLICY_HINT} error={problems.password}>
        <PasswordInput id="new-password" label="new password" value={password} onChange={setPassword} invalid={Boolean(problems.password)} />
      </Field>
      <Field label="Confirm new password" error={problems.confirm}>
        <PasswordInput id="confirm-password" label="password confirmation" value={confirm} onChange={setConfirm} invalid={Boolean(problems.confirm)} />
      </Field>
      <Button type="submit" disabled={busy} className="w-full">
        {busy ? 'Resetting…' : 'Reset password'}
      </Button>
      <BackToSignIn />
    </form>
  );
}

/* ------------------------------------------------------------------ */
/* Verify email                                                        */
/* ------------------------------------------------------------------ */

export function VerifyEmailPanel({ token }: { token: string | null | undefined }) {
  // `undefined` = still reading the link (client-only fragment), `null` = no
  // valid token. The initial state is derived from the prop so the very first
  // paint is already right (an invalid link never flashes a spinner).
  const [state, setState] = React.useState<'verifying' | 'verified' | 'already' | 'invalid' | 'error'>(
    token === null ? 'invalid' : 'verifying',
  );
  const [attempt, setAttempt] = React.useState(0);

  React.useEffect(() => {
    if (token === undefined) return; // still reading the link (client-only fragment)
    if (token === null) {
      setState('invalid');
      return;
    }
    let cancelled = false;
    setState('verifying');
    api
      .verifyEmail({ token })
      .then((res) => {
        if (cancelled) return;
        setState(res.status === 'already_verified' ? 'already' : 'verified');
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setState(err instanceof ApiError && err.status === 400 ? 'invalid' : 'error');
      });
    return () => {
      cancelled = true;
    };
  }, [token, attempt]);

  if (state === 'verifying') {
    return (
      <div className={CARD}>
        <Spinner label={token === undefined ? 'Reading your verification link' : 'Verifying your email address'} />
      </div>
    );
  }

  if (state === 'verified') {
    return (
      <div className={CARD}>
        <Alert tone="success" title="Email verified" role="status">
          Thanks — your email address is confirmed. Security notices and receipts will reach you here.
        </Alert>
        <Link href="/dashboard" className={buttonClass('primary', 'w-full')}>
          Go to dashboard
        </Link>
      </div>
    );
  }

  if (state === 'already') {
    return (
      <div className={CARD}>
        <Alert tone="info" title="Already verified" role="status">
          This email address was verified earlier. Nothing more to do.
        </Alert>
        <Link href="/dashboard" className={buttonClass('primary', 'w-full')}>
          Go to dashboard
        </Link>
        <BackToSignIn />
      </div>
    );
  }

  if (state === 'error') {
    return (
      <div className={CARD}>
        <Alert tone="danger" title="Verification failed" role="alert">
          Something went wrong on our side. Please try again in a moment.
        </Alert>
        <Button type="button" className="w-full" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </Button>
        <BackToSignIn />
      </div>
    );
  }

  return (
    <div className={CARD}>
      <Alert tone="danger" title="This verification link is not valid" role="alert">
        It may have expired (links last 24 hours) or already been used. Sign in and request a new one from Settings.
      </Alert>
      <Link href="/login" className={buttonClass('primary', 'w-full')}>
        Sign in
      </Link>
      <p className="text-center text-xs text-ink-300">
        No account yet?{' '}
        <Link href="/register" className={LINK}>
          Create one
        </Link>
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Settings card / dashboard banner: verification status + resend      */
/* ------------------------------------------------------------------ */

export function EmailVerificationControl({ verified, compact = false }: { verified: boolean; compact?: boolean }) {
  const [status, setStatus] = React.useState<{ emailConfigured: boolean; resendAfterMs: number } | null>(null);
  const [remaining, setRemaining] = React.useState(0);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<{ tone: 'success' | 'info' | 'danger'; text: string } | null>(null);

  React.useEffect(() => {
    if (verified) return;
    let cancelled = false;
    api
      .emailVerificationStatus()
      .then((s) => {
        if (!cancelled) {
          setStatus({ emailConfigured: s.emailConfigured, resendAfterMs: s.resendAfterMs });
          setRemaining(s.resendAfterMs);
        }
      })
      .catch(() => {
        if (!cancelled) setStatus({ emailConfigured: true, resendAfterMs: 0 });
      });
    return () => {
      cancelled = true;
    };
  }, [verified]);

  React.useEffect(() => {
    if (remaining <= 0) return;
    const id = setTimeout(() => setRemaining((r) => Math.max(0, r - 1000)), 1000);
    return () => clearTimeout(id);
  }, [remaining]);

  const resend = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await api.resendEmailVerification();
      if (res.status === 'already_verified') {
        setMessage({ tone: 'info', text: 'This email address is already verified.' });
      } else {
        setRemaining(res.resendAfterMs);
        setMessage({ tone: 'success', text: 'Verification email sent. Check your inbox (and spam) — the link expires in 24 hours.' });
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        const wait = retryAfterMsFromMessage(err.message);
        setRemaining(wait ?? 60_000);
        setMessage({ tone: 'info', text: wait ? `Please wait ${Math.ceil(wait / 1000)}s before requesting another link.` : 'Please wait a minute before requesting another link.' });
      } else if (err instanceof ApiError && err.status === 503) {
        setMessage({ tone: 'danger', text: 'Email delivery is not configured on this server yet. Please try again later.' });
      } else {
        setMessage({ tone: 'danger', text: describeError(err, 'Could not send the verification email. Try again later.') });
      }
    } finally {
      setBusy(false);
    }
  };

  if (verified) {
    return (
      <div className={compact ? 'flex flex-wrap items-center gap-2' : 'space-y-2'}>
        <Badge tone="success">Verified</Badge>
        <span className="text-xs text-ink-300">Email address verified.</span>
      </div>
    );
  }

  const disabled = busy || remaining > 0 || status?.emailConfigured === false;

  return (
    <div className={compact ? 'flex flex-wrap items-center gap-3' : 'space-y-2'}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="warning">Unverified</Badge>
        <span className="text-xs text-ink-300">
          {compact ? 'Confirm your email address so security notices and receipts reach you.' : 'Not verified yet — we sent a link when you signed up.'}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" variant={compact ? 'secondary' : 'primary'} onClick={() => void resend()} disabled={disabled}>
          {busy ? 'Sending…' : remaining > 0 ? `Resend link in ${formatCountdown(remaining)}` : 'Resend verification link'}
        </Button>
        {status?.emailConfigured === false && <span className="text-xs text-ink-300">Email delivery is not configured on this server yet.</span>}
      </div>
      <div role="status" aria-live="polite">
        {message && <Alert tone={message.tone}>{message.text}</Alert>}
      </div>
    </div>
  );
}

/** Dashboard banner: shown only while the signed-in address is unverified. */
export function EmailVerificationBanner({ verified }: { verified: boolean }) {
  if (verified) return null;
  return (
    <div className="rounded-lg border border-ink-700 bg-ink-800 px-5 py-4" data-testid="email-verification-banner">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-col gap-2">
          <span className="text-sm font-semibold text-ink-50">Verify your email address</span>
          <EmailVerificationControl verified={false} compact />
        </div>
      </div>
    </div>
  );
}

/** Brand header shared by the three anonymous screens. */
export function AccountScreenHeader({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div className="mb-8 flex flex-col items-center">
      <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-lg bg-signal-600 font-mono text-lg font-bold text-white">{BRAND.short}</div>
      <h1 className="text-lg font-semibold text-ink-50">{title}</h1>
      <p className="mt-1 text-sm text-ink-300">{subtitle}</p>
    </div>
  );
}

/** Outer frame shared by the three anonymous screens (same as /login). */
export function AccountScreen({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm">{children}</div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Screen wrappers: read the link's token and hand it to the panels     */
/* ------------------------------------------------------------------ */

/**
 * Reads the token from the URL fragment (`#token=…`) on mount — the fragment
 * exists only in the browser, never on the server — then scrubs it from the
 * address bar so it does not linger in history, synced URLs or screenshots.
 * `undefined` = still reading (spinner), `null` = no valid token.
 */
function useLinkToken(): string | null | undefined {
  const [token, setToken] = React.useState<string | null | undefined>(undefined);
  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    setToken(readAccountToken({ hash: window.location.hash, search: window.location.search }));
    const { pathname, search, hash } = window.location;
    if (search.includes('token=') || hash.includes('token=')) {
      window.history.replaceState(window.history.state, '', stripTokenFromUrl({ pathname, search, hash }));
    }
  }, []);
  return token;
}

export function ResetPasswordScreen() {
  const { refresh } = useAuth();
  const token = useLinkToken();
  if (token === undefined) {
    return (
      <div className={CARD}>
        <Spinner label="Reading your reset link" />
      </div>
    );
  }
  if (token === null) {
    return (
      <div className={CARD}>
        <Alert tone="danger" title="This link is not valid" role="alert">
          It is incomplete, expired (links last 30 minutes), or was already used.
        </Alert>
        <Link href="/forgot-password" className={buttonClass('primary', 'w-full')}>
          Request a new link
        </Link>
        <BackToSignIn />
      </div>
    );
  }
  return <ResetPasswordForm token={token} onSignedIn={refresh} />;
}

export function VerifyEmailScreen() {
  const token = useLinkToken();
  return <VerifyEmailPanel token={token} />;
}
