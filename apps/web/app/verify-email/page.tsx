'use client';

import { Suspense } from 'react';
import { AccountScreen, AccountScreenHeader, VerifyEmailScreen } from '@/components/account-recovery';
import { Spinner } from '@/components/ui';
import { LegalFooter } from '@/components/legal';
import { BRAND } from '@/lib/brand';

/**
 * Batch 2 — confirm the email address with the link from the email. The link
 * works once, expires after 24 hours and is idempotent on replay.
 */
export default function VerifyEmailPage() {
  return (
    <AccountScreen>
      <AccountScreenHeader title="Verify your email" subtitle={`Confirming your address keeps your ${BRAND.name} account secure`} />
      <Suspense fallback={<Spinner label="Loading" />}>
        <VerifyEmailScreen />
      </Suspense>
      <footer className="mt-6">
        <LegalFooter />
      </footer>
    </AccountScreen>
  );
}
