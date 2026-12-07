'use client';

import * as React from 'react';
import Link from 'next/link';
import { LEGAL_DOCUMENT_VERSIONS } from '@veltrixeye/contracts';
import { LEGAL_COPY_STATUS, LEGAL_NAV } from '@/lib/legal-copy';

/**
 * Batch A — the registration consent control.
 *
 * One required checkbox that names the two documents and the EXACT version
 * identifiers the server will record (`LEGAL_DOCUMENT_VERSIONS`). The copy
 * follows the legal-copy status: while the documents are drafts it says so,
 * and it can never read as approval of a final text. The links open the same
 * pages the legal site renders, so what the person reads is what they accept.
 *
 * The checkbox gates the submit on the client; the server independently
 * refuses a registration that does not name the current versions, so this is
 * a convenience, not the control. Label, hint and error are associated with
 * the input by id (screen readers) and the error is a live region.
 */
export const LEGAL_CONSENT_INPUT_ID = 'legal-consent';

export function legalDocumentHref(document: 'terms' | 'privacy'): string {
  const item = LEGAL_NAV.find((entry) => entry.href === `/legal/${document}`);
  return item?.href ?? `/legal/${document}`;
}

export function LegalConsentField({
  checked,
  onChange,
  error,
  inputRef,
  disabled,
  id = LEGAL_CONSENT_INPUT_ID,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  error?: string | null;
  inputRef?: React.Ref<HTMLInputElement>;
  disabled?: boolean;
  id?: string;
}) {
  const statusNote = LEGAL_COPY_STATUS.approved ? '' : ' — pending legal review';
  const describedBy = error ? `${id}-error` : `${id}-hint`;
  return (
    <div className="rounded-md border border-ink-700 bg-ink-750/40 p-3">
      <label htmlFor={id} className="flex cursor-pointer items-start gap-3 text-sm leading-relaxed text-ink-100">
        <input
          ref={inputRef}
          id={id}
          name="legalConsent"
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          aria-required="true"
          className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-ink-400 bg-ink-900 accent-signal-500 focus:outline-2 focus:outline-offset-2 focus:outline-signal-500 disabled:cursor-not-allowed disabled:opacity-50"
        />
        <span>
          I have read and agree to the{' '}
          <Link href={legalDocumentHref('terms')} target="_blank" rel="noopener noreferrer" className="font-medium text-signal-400 underline-offset-2 hover:underline">
            Terms of Use
          </Link>{' '}
          and the{' '}
          <Link href={legalDocumentHref('privacy')} target="_blank" rel="noopener noreferrer" className="font-medium text-signal-400 underline-offset-2 hover:underline">
            Privacy Notice
          </Link>
          .
        </span>
      </label>
      <p id={`${id}-hint`} className="mt-2 pl-7 text-xs leading-relaxed text-ink-300">
        Versions recorded with your account: Terms of Use {LEGAL_DOCUMENT_VERSIONS.terms}
        {statusNote}; Privacy Notice {LEGAL_DOCUMENT_VERSIONS.privacy}
        {statusNote}. Required to create an account.
      </p>
      {error && (
        <p id={`${id}-error`} role="alert" className="mt-2 pl-7 text-xs font-medium text-danger-450">
          {error}
        </p>
      )}
    </div>
  );
}
