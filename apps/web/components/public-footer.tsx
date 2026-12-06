/**
 * B3-2 — public site footer (shared by the landing, pricing, help and support
 * pages). Renders from static data only: no hooks, no browser APIs, no account
 * data, no external links.
 *
 * The legal column is the shared `LegalFooter` so the four documents cannot
 * drift from the legal module; product/account links point at routes that
 * exist. `test/public-site.test.ts` pins every href.
 */
import * as React from 'react';
import Link from 'next/link';
import { BRAND } from '@/lib/brand';
import { LegalFooter } from '@/components/legal';

export const PUBLIC_NAV: ReadonlyArray<{ href: string; label: string }> = [
  { href: '/pricing', label: 'Pricing' },
  { href: '/help', label: 'Help centre' },
  { href: '/support', label: 'Support' },
] as const;

export const FOOTER_ACCOUNT_LINKS: ReadonlyArray<{ href: string; label: string }> = [
  { href: '/login', label: 'Sign in' },
  { href: '/register', label: 'Create account' },
  { href: '/forgot-password', label: 'Reset password' },
] as const;

const COLUMN_LINK = 'text-ink-300 hover:text-ink-50 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal-500';

export function PublicFooter() {
  return (
    <footer className="border-t border-ink-800 bg-ink-950">
      <div className="mx-auto grid max-w-6xl gap-10 px-4 py-12 sm:px-6 md:grid-cols-[1.4fr_1fr_1fr_1fr]">
        <div>
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-signal-600 font-mono text-xs font-bold text-white">
              {BRAND.short}
            </span>
            <span className="text-sm font-semibold text-ink-50">{BRAND.name}</span>
          </div>
          <p className="mt-3 max-w-sm text-xs leading-relaxed text-ink-300">{BRAND.description}</p>
          <p className="mt-3 max-w-sm text-xs leading-relaxed text-ink-300">
            {BRAND.safety.executionNote}. {BRAND.safety.riskNote}. VeltrixEye provides information and analysis tools only and does not provide investment advice.
          </p>
        </div>
        <nav aria-label="Product">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-300">Product</h2>
          <ul className="mt-3 space-y-2 text-sm">
            <li>
              <Link href="/" className={COLUMN_LINK}>
                Overview
              </Link>
            </li>
            {PUBLIC_NAV.map((item) => (
              <li key={item.href}>
                <Link href={item.href} className={COLUMN_LINK}>
                  {item.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <nav aria-label="Account">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-300">Account</h2>
          <ul className="mt-3 space-y-2 text-sm">
            {FOOTER_ACCOUNT_LINKS.map((item) => (
              <li key={item.href}>
                <Link href={item.href} className={COLUMN_LINK}>
                  {item.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <div>
          <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-300">Legal</h2>
          {/* The shared legal nav stacks in the footer column; `!` overrides its centred defaults. */}
          <div className="mt-3">
            <LegalFooter className="flex-col items-start! justify-start! gap-2! text-sm! text-ink-300!" />
          </div>
          <p className="mt-4 text-xs leading-relaxed text-ink-300">
            Questions?{' '}
            <a href={`mailto:${BRAND.supportEmail}`} className={COLUMN_LINK}>
              {BRAND.supportEmail}
            </a>
          </p>
        </div>
      </div>
      <div className="border-t border-ink-800">
        <div className="mx-auto flex max-w-6xl flex-col gap-2 px-4 py-5 text-xs text-ink-300 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <span>© {new Date().getFullYear()} VeltrixEye. All rights reserved.</span>
          <span>Paper simulation only · no orders are placed · risk ceilings enforced server-side</span>
        </div>
      </div>
    </footer>
  );
}
