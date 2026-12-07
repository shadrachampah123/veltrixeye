import * as React from 'react';
import type { Metadata } from 'next';
import { PublicPage } from '@/components/public-page';
import { BRAND } from '@/lib/brand';

/** B3-2 — /support chrome and metadata. The route file is a client page (route boundary test). */
export const metadata: Metadata = {
  title: 'Support',
  alternates: { canonical: '/support' },
  description: `How to contact ${BRAND.name} support by e-mail and what to include for account, billing and technical issues.`,
};

export default function SupportLayout({ children }: { children: React.ReactNode }) {
  return <PublicPage>{children}</PublicPage>;
}
