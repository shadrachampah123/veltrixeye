'use client';

import { Suspense } from 'react';
import { AccountScreen, AccountScreenHeader, ResetPasswordScreen } from '@/components/account-recovery';
import { Spinner } from '@/components/ui';
import { LegalFooter } from '@/components/legal';

/**
 * Batch 2 — choose a new password with the link from the email. Anonymous;
 * the token arrives in the query string and is consumed once.
 */
export default function ResetPasswordPage() {
  return (
    <AccountScreen>
      <AccountScreenHeader title="Choose a new password" subtitle="The link works once and expires 30 minutes after it was requested" />
      <Suspense fallback={<Spinner label="Loading" />}>
        <ResetPasswordScreen />
      </Suspense>
      <footer className="mt-6">
        <LegalFooter />
      </footer>
    </AccountScreen>
  );
}
