/**
 * B3-2 — chrome shared by every public page: skip link, `PublicHeader`,
 * `<main id="main">` and `PublicFooter`. Server component rendering client
 * islands; no data fetching happens here, so pages compose it freely from
 * their `layout.tsx` (metadata) and `'use client'` route files.
 */
import * as React from 'react';
import { PublicHeader } from '@/components/public-header';
import { PublicFooter } from '@/components/public-footer';

export function PublicPage({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col bg-ink-950 text-ink-100">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-signal-600 focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-ink-950"
      >
        Skip to content
      </a>
      <PublicHeader />
      <main id="main" className="flex-1">
        {children}
      </main>
      <PublicFooter />
    </div>
  );
}
