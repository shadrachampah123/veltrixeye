'use client';

import { AccountScreen, AccountScreenHeader, VerifyEmailScreen } from '@/components/account-recovery';
import { LegalFooter } from '@/components/legal';
import { BRAND } from '@/lib/brand';

/**
 * Batch 2 — confirm the email address with the link from the email. The token
 * arrives in the URL fragment (never sent to a server); the link works once,
 * expires after 24 hours and is idempotent on replay.
 */
export default function VerifyEmailPage() {
  return (
    <AccountScreen>
      <AccountScreenHeader title="Verify your email" subtitle={`Confirming your address keeps your ${BRAND.name} account secure`} />
      <VerifyEmailScreen />
      <footer className="mt-6">
        <LegalFooter />
      </footer>
    </AccountScreen>
  );
}
