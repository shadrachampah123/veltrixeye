import type { Metadata, Viewport } from 'next';
import './globals.css';
import { AuthProvider } from '@/components/auth-context';
import { CookieNotice } from '@/components/cookie-notice';
import { BRAND } from '@/lib/brand';

export const metadata: Metadata = {
  // Client routes (landing, auth, app pages) cannot export metadata; the default title is what
  // the public landing page (`/`) renders with, so it carries the product's one-line positioning.
  title: { default: `${BRAND.name} — ${BRAND.tagline}`, template: `%s · ${BRAND.name}` },
  description: 'Define your own deterministic trading strategies, scan markets, and receive explained, scored alerts.',
  // Stage B — every relative canonical / Open Graph URL resolves against the production origin
  // (lib/seo.ts builds robots.txt and sitemap.xml from the same constant). Only share-card defaults
  // live here: NO `alternates`, because root metadata is inherited by every route without its own
  // (auth pages, authenticated sections, the 404). Public pages declare their own canonical — the
  // landing page in `app/(home)/layout.tsx`, the sections in their layouts.
  metadataBase: new URL(BRAND.siteUrl),
  openGraph: { type: 'website', siteName: BRAND.name },
  twitter: { card: 'summary' },
  // No explicit `robots`: Next already emits `index, follow` for pages and `noindex` for not-found
  // responses; an explicit root value only duplicates those.
};

export const viewport: Viewport = {
  themeColor: '#07090d',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <AuthProvider>{children}</AuthProvider>
        <CookieNotice />
      </body>
    </html>
  );
}
