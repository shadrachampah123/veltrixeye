'use client';

import * as React from 'react';
import { PricingView } from '@/components/pricing';

/**
 * B3-2 — /pricing. Renders only public catalogue data (`lib/pricing-content.ts`):
 * no session read, no API call, no account or billing record is touched here.
 */
export default function PricingPage() {
  return <PricingView />;
}
