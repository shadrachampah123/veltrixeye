'use client';

import { AccountScreen, AccountScreenHeader, ForgotPasswordForm } from '@/components/account-recovery';
import { LegalFooter } from '@/components/legal';
import { BRAND } from '@/lib/brand';

/**
 * Batch 2 — password recovery request. Anonymous. The form deliberately shows
 * the same confirmation for every address (no account enumeration).
 */
export default function ForgotPasswordPage() {
  return (
    <AccountScreen>
      <AccountScreenHeader title="Reset your password" subtitle={`Enter your email and we will send a reset link · ${BRAND.name}`} />
      <ForgotPasswordForm />
      <footer className="mt-6">
        <LegalFooter />
      </footer>
    </AccountScreen>
  );
}
