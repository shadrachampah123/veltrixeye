'use client';

import * as React from 'react';
import Link from 'next/link';

import { BRAND } from '@/lib/brand';
import { Button, LinkButton } from '@/components/ui';

/**
 * Stage B (B3-4 audit P1-7) — the screen both error boundaries render
 * (`app/error.tsx` and `app/global-error.tsx`).
 *
 * Deliberately self-contained: no auth context, no API client, no app shell,
 * no router hooks — anything of those could be what just failed. Only the brand
 * constants and the two UI primitives (plain `<button>` + `next/link`) are
 * imported. It NEVER shows the error itself (message, stack, stringified
 * object): those can quote request bodies, URLs with tokens or driver
 * messages. The only thing it shows is Next's opaque `digest`, when present,
 * so support can correlate a report with the server log.
 *
 * Recovery actions: `reset()` (re-render the boundary), a hard reload, the
 * dashboard, home, and the support mailbox.
 */
export interface ErrorScreenProps {
  /** Next's opaque error reference (`error.digest`), shown when present. */
  reference?: string | undefined;
  /** Re-render the failed boundary — Next's `reset()`. */
  onRetry: () => void;
  /** Hard navigation to the same URL — recovers from broken client state. */
  onReload: () => void;
}

export function ErrorScreen({ reference, onRetry, onReload }: ErrorScreenProps) {
  return (
    <div className="flex min-h-screen flex-col bg-ink-950 text-ink-100">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-signal-600 focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-ink-950"
      >
        Skip to content
      </a>
      <header className="border-b border-ink-800">
        <div className="mx-auto flex max-w-3xl items-center gap-2.5 px-4 py-4">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-signal-600 font-mono text-xs font-bold text-white">
            {BRAND.short}
          </span>
          <span className="text-sm font-semibold text-ink-50">{BRAND.name}</span>
        </div>
      </header>

      <main id="main" className="flex flex-1 items-center justify-center px-4 py-12">
        <section className="w-full max-w-lg rounded-lg border border-ink-700 bg-ink-800 p-6 sm:p-8" aria-labelledby="error-screen-title">
          <p className="text-xs font-semibold uppercase tracking-wider text-amber-450">Unexpected error</p>
          <h1 id="error-screen-title" className="mt-2 text-xl font-semibold text-ink-50 sm:text-2xl">
            Something went wrong
          </h1>
          <p role="alert" className="mt-3 text-sm leading-relaxed text-ink-300">
            This page could not be displayed because of an unexpected error. Try again, reload the page, or return to
            the dashboard. If it keeps happening, contact support.
          </p>
          {reference ? <p className="mt-3 font-mono text-xs text-ink-300">Reference: {reference}</p> : null}

          <div className="mt-6 flex flex-wrap gap-3">
            <Button type="button" onClick={onRetry}>
              Try again
            </Button>
            <Button type="button" variant="secondary" onClick={onReload}>
              Reload page
            </Button>
            <LinkButton href="/dashboard" variant="secondary">
              Go to dashboard
            </LinkButton>
            <LinkButton href="/" variant="ghost">
              Back to home
            </LinkButton>
          </div>

          <p className="mt-6 text-xs text-ink-300">
            Need help?{' '}
            <a className="text-signal-400 hover:underline" href={`mailto:${BRAND.supportEmail}`}>
              Contact {BRAND.name} support
            </a>
            {' · '}
            <Link href="/help" className="text-signal-400 hover:underline">
              Help centre
            </Link>
          </p>
        </section>
      </main>

      <footer className="border-t border-ink-800">
        <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-2 px-4 py-4 text-xs text-ink-300">
          <span>
            © {new Date().getFullYear()} {BRAND.name}
          </span>
          <nav aria-label="Legal" className="flex flex-wrap gap-4">
            <Link href="/legal/terms" className="hover:text-ink-200 hover:underline">
              Terms
            </Link>
            <Link href="/legal/privacy" className="hover:text-ink-200 hover:underline">
              Privacy
            </Link>
            <Link href="/legal/risk" className="hover:text-ink-200 hover:underline">
              Risk disclosure
            </Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}
