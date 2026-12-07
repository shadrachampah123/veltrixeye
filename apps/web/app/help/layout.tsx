import * as React from 'react';
import type { Metadata } from 'next';
import { PublicPage } from '@/components/public-page';
import { BRAND } from '@/lib/brand';

/** B3-2 — /help and /help/[slug] chrome and hub metadata. Route files are client pages (route boundary test). */
export const metadata: Metadata = {
  title: 'Help centre',
  alternates: { canonical: '/help' },
  description: `Guides for ${BRAND.name}: accounts, strategies, timeframes, the scanner, alerts, backtests, markets, plans and billing, and how to report an issue.`,
};

export default function HelpLayout({ children }: { children: React.ReactNode }) {
  return <PublicPage>{children}</PublicPage>;
}
