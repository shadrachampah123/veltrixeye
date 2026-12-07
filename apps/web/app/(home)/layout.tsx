import * as React from 'react';

import type { Metadata } from 'next';

/**
 * Stage B (B3-4 audit item P1-7) — the landing page's canonical URL.
 *
 * `app/(home)/page.tsx` is a client route (the B3-2 framework cache boundary:
 * every public route file is `'use client'`) and therefore cannot export
 * metadata. The root layout cannot carry the canonical either, because root
 * metadata is inherited by every client route without its own — the auth
 * pages, the authenticated sections and the 404 — which would declare the
 * home page as their canonical. A route-group layout applies to `/` only and
 * leaves the URL unchanged (route groups are not part of the path).
 *
 * Title, description, Open Graph and Twitter defaults still come from the
 * root layout; `metadataBase` resolves the relative canonical to
 * `https://www.veltrixeye.com`.
 */
export const metadata: Metadata = { alternates: { canonical: '/' } };

export default function HomeLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
