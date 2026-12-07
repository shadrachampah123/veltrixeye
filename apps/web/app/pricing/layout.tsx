import * as React from 'react';
import type { Metadata } from 'next';
import { PublicPage } from '@/components/public-page';

/** B3-2 — /pricing chrome and metadata. The route file is a client page (route boundary test). */
export const metadata: Metadata = {
  title: 'Plans & pricing',
  alternates: { canonical: '/pricing' },
  description:
    'VeltrixEye plans, enforced limits and billing terms: free tier, Pro and Elite. Prices from the commercial catalogue; payment in GHS via Paystack; checkout in sandbox today.',
};

export default function PricingLayout({ children }: { children: React.ReactNode }) {
  return <PublicPage>{children}</PublicPage>;
}
