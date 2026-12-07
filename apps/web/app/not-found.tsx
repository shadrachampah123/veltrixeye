import * as React from 'react';

import { LinkButton } from '@/components/ui';
import { PublicPage } from '@/components/public-page';
import { BRAND } from '@/lib/brand';

/**
 * Stage B (B3-4 audit P1-7) — the branded 404.
 *
 * Rendered for any unmatched URL and whenever a route calls `notFound()`
 * (e.g. `/help/[slug]` for an unknown guide), inside the root layout. Server
 * component: no JS is needed to read it. It keeps the public chrome so the
 * header/footer navigation stays available and offers the three safest
 * destinations — home, dashboard (signed-out visitors are routed to sign-in
 * and back), and the help centre. No error details: there are none to show.
 */
export default function NotFound() {
  return (
    <PublicPage>
      <section className="mx-auto flex w-full max-w-lg flex-col items-center px-4 py-20 text-center sm:py-28" aria-labelledby="not-found-title">
        <div className="mb-5 flex h-11 w-11 items-center justify-center rounded-lg bg-signal-600 font-mono text-lg font-bold text-white">
          {BRAND.short}
        </div>
        <p className="text-xs font-semibold uppercase tracking-wider text-ink-300">Error 404</p>
        <h1 id="not-found-title" className="mt-2 text-2xl font-semibold text-ink-50 sm:text-3xl">
          Page not found
        </h1>
        <p className="mt-3 max-w-md text-sm leading-relaxed text-ink-300">
          The page you are looking for does not exist or may have moved. Nothing was changed on your account.
        </p>
        <div className="mt-8 flex flex-wrap justify-center gap-3">
          <LinkButton href="/">Back to home</LinkButton>
          <LinkButton href="/dashboard" variant="secondary">
            Go to dashboard
          </LinkButton>
          <LinkButton href="/help" variant="ghost">
            Help centre
          </LinkButton>
        </div>
      </section>
    </PublicPage>
  );
}
