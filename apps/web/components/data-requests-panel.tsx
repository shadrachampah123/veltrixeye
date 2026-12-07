'use client';

import * as React from 'react';
import Link from 'next/link';
import type { DataRequestDto, DataRequestKind, LegalConsentDto } from '@veltrixeye/contracts';
import { DATA_REQUEST_EXPLANATION } from '@veltrixeye/contracts';
import { api, ApiError } from '@/lib/api';
import { Alert, Badge, Button, Card, CardHeader, Spinner } from '@/components/ui';
import { formatDateTime } from '@/lib/formats';
import { legalDocumentHref } from '@/components/legal-consent';

/**
 * Batch A — Settings card "Your data & privacy".
 *
 * Shows (1) the legal document versions this account accepted — the record
 * written at registration, which the application never edits — and (2) the person's export / deletion
 * requests, with a two-step confirmation to file one and a cancel action while
 * a request is still pending. Every sentence here describes this build: a
 * request is a record for an operator to act on out of band; nothing is
 * exported or deleted automatically. No retention period, legal basis or
 * promise is stated — those are the legal documents' business, not a card's.
 */

const KIND_LABEL: Record<DataRequestKind, string> = {
  export: 'Copy of my data',
  deletion: 'Account deletion',
};

const STATUS_TONE: Record<DataRequestDto['status'], 'warning' | 'info' | 'success' | 'neutral' | 'danger'> = {
  pending: 'warning',
  approved: 'info',
  completed: 'success',
  rejected: 'danger',
  cancelled: 'neutral',
};

const DOCUMENT_LABEL: Record<LegalConsentDto['document'], string> = {
  terms: 'Terms of Use',
  privacy: 'Privacy Notice',
};

const LINK = 'font-medium text-signal-400 underline-offset-2 hover:underline';

function describeError(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  return 'Something went wrong. Try again.';
}

export function DataRequestsPanel() {
  const [consents, setConsents] = React.useState<LegalConsentDto[] | null>(null);
  const [requests, setRequests] = React.useState<DataRequestDto[] | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [confirming, setConfirming] = React.useState<DataRequestKind | null>(null);
  const [busyKind, setBusyKind] = React.useState<DataRequestKind | null>(null);
  const [cancellingId, setCancellingId] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<{ tone: 'success' | 'danger'; text: string } | null>(null);

  const load = React.useCallback(async () => {
    setLoadError(null);
    const [consentResult, requestResult] = await Promise.allSettled([api.legalConsents(), api.listDataRequests()]);
    if (consentResult.status === 'fulfilled') setConsents(consentResult.value.consents);
    if (requestResult.status === 'fulfilled') setRequests(requestResult.value.requests);
    const failed = [consentResult, requestResult].find((r) => r.status === 'rejected');
    if (failed && failed.status === 'rejected') {
      setLoadError(describeError(failed.reason));
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const openRequest = (kind: DataRequestKind): DataRequestDto | undefined =>
    requests?.find((r) => r.kind === kind && (r.status === 'pending' || r.status === 'approved'));

  const submit = async (kind: DataRequestKind) => {
    setBusyKind(kind);
    setNotice(null);
    try {
      const { request } = await api.createDataRequest(kind);
      setRequests((current) => [request, ...(current ?? [])]);
      setConfirming(null);
      setNotice({
        tone: 'success',
        text:
          kind === 'deletion'
            ? 'Deletion request recorded (pending). Nothing has been deleted. You can withdraw it while it is pending.'
            : 'Export request recorded (pending). Nothing has been sent. You can withdraw it while it is pending.',
      });
    } catch (err) {
      setNotice({ tone: 'danger', text: describeError(err) });
      setConfirming(null);
      // A 409 means an open request already exists (e.g. filed from another
      // device); refresh so the card shows it instead of offering the button.
      if (err instanceof ApiError && err.status === 409) void load();
    } finally {
      setBusyKind(null);
    }
  };

  const cancel = async (id: string) => {
    setCancellingId(id);
    setNotice(null);
    try {
      const { request } = await api.cancelDataRequest(id);
      setRequests((current) => (current ?? []).map((r) => (r.id === request.id ? request : r)));
      setNotice({ tone: 'success', text: 'Request withdrawn. No action was taken.' });
    } catch (err) {
      setNotice({ tone: 'danger', text: describeError(err) });
    } finally {
      setCancellingId(null);
    }
  };

  const action = (kind: DataRequestKind) => {
    const open = openRequest(kind);
    return (
      <div className="rounded-md border border-ink-700 p-4" data-testid={`data-request-${kind}`}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-ink-50">{KIND_LABEL[kind]}</h3>
            <p className="mt-1 text-xs leading-relaxed text-ink-300">{DATA_REQUEST_EXPLANATION[kind]}</p>
          </div>
          <Button
            type="button"
            variant={kind === 'deletion' ? 'danger' : 'secondary'}
            disabled={Boolean(open) || busyKind !== null || confirming !== null}
            onClick={() => {
              setNotice(null);
              setConfirming(kind);
            }}
            aria-describedby={`data-request-${kind}-state`}
          >
            {kind === 'deletion' ? 'Request account deletion' : 'Request a copy of my data'}
          </Button>
        </div>
        <p id={`data-request-${kind}-state`} className="mt-2 text-xs text-ink-300">
          {open ? `You already have an open ${kind === 'deletion' ? 'deletion' : 'export'} request (${open.status}). You can withdraw it below while it is pending.` : 'Recorded for operator review. Nothing happens automatically.'}
        </p>
        {confirming === kind && !open && (
          <div className="mt-3 rounded-md border border-ink-600 bg-ink-750/40 p-3" role="group" aria-label={`Confirm ${KIND_LABEL[kind].toLowerCase()} request`}>
            <p className="text-sm leading-relaxed text-ink-100">
              {kind === 'deletion'
                ? 'This records a request to delete your account and data. Nothing is deleted now: the request stays pending until an operator is authorised to act on it. You can withdraw it while it is pending.'
                : 'This records a request for a copy of the personal data held about you. Nothing is sent now: the request stays pending until an operator is authorised to act on it. You can withdraw it while it is pending.'}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button type="button" variant={kind === 'deletion' ? 'danger' : 'primary'} disabled={busyKind !== null} onClick={() => void submit(kind)}>
                {busyKind === kind ? 'Submitting…' : 'Confirm request'}
              </Button>
              <Button type="button" variant="ghost" disabled={busyKind !== null} onClick={() => setConfirming(null)}>
                Not now
              </Button>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <Card>
      <CardHeader title="Your data & privacy" subtitle="What you agreed to, and how to ask for a copy of your data or for deletion." />
      <div className="space-y-5 px-5 py-4">
        {notice && (
          <Alert tone={notice.tone} role="status">
            {notice.text}
          </Alert>
        )}
        {loadError && (
          <Alert tone="danger" title="Couldn't load your data requests" role="alert">
            <p>{loadError}</p>
            <Button type="button" variant="secondary" className="mt-2" onClick={() => void load()}>
              Try again
            </Button>
          </Alert>
        )}

        <section aria-labelledby="legal-consents-title">
          <h3 id="legal-consents-title" className="text-sm font-semibold text-ink-50">
            Legal documents you accepted
          </h3>
          {consents === null ? (
            loadError ? null : <p className="mt-2 text-xs text-ink-300">Loading…</p>
          ) : consents.length > 0 ? (
            <ul className="mt-2 space-y-2">
              {consents.map((consent) => (
                <li key={`${consent.document}:${consent.version}:${consent.acceptedAt}`} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="text-ink-200">
                    <Link href={legalDocumentHref(consent.document)} className={LINK}>
                      {DOCUMENT_LABEL[consent.document]}
                    </Link>{' '}
                    <span className="font-mono text-ink-300">{consent.version}</span>
                  </span>
                  <span className="text-ink-300">Accepted {formatDateTime(consent.acceptedAt)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-xs leading-relaxed text-ink-300">
              No acceptance is on record for this account (it was created before consent recording was introduced). Current documents:{' '}
              <Link href={legalDocumentHref('terms')} className={LINK}>
                Terms of Use
              </Link>{' '}
              and{' '}
              <Link href={legalDocumentHref('privacy')} className={LINK}>
                Privacy Notice
              </Link>
              .
            </p>
          )}
        </section>

        <div className="space-y-3">
          {action('export')}
          {action('deletion')}
        </div>

        <section aria-labelledby="data-requests-title">
          <h3 id="data-requests-title" className="text-sm font-semibold text-ink-50">
            Your requests
          </h3>
          {requests === null ? (
            loadError ? null : <Spinner label="Loading your requests" />
          ) : requests.length > 0 ? (
            <ul className="mt-2 space-y-3">
              {requests.map((request) => (
                <li key={request.id} className="rounded-md border border-ink-700 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium text-ink-50">{KIND_LABEL[request.kind]}</span>
                    <Badge tone={STATUS_TONE[request.status]}>{request.status}</Badge>
                  </div>
                  <p className="mt-1 text-xs text-ink-300">Requested {formatDateTime(request.requestedAt)}</p>
                  <p className="mt-1 text-xs leading-relaxed text-ink-200">{DATA_REQUEST_EXPLANATION[request.status]}</p>
                  {request.status === 'rejected' && request.decisionNote && (
                    <p className="mt-1 text-xs leading-relaxed text-ink-200">
                      <span className="font-medium">Operator note:</span> {request.decisionNote}
                    </p>
                  )}
                  {request.status === 'completed' && request.completedAt && (
                    <p className="mt-1 text-xs text-ink-300">Completed {formatDateTime(request.completedAt)}</p>
                  )}
                  {request.status === 'pending' && (
                    <Button
                      type="button"
                      variant="ghost"
                      className="mt-2"
                      disabled={cancellingId !== null}
                      onClick={() => void cancel(request.id)}
                    >
                      {cancellingId === request.id ? 'Withdrawing…' : 'Withdraw request'}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-xs leading-relaxed text-ink-300">
              No requests yet. Questions about your data? <Link href="/support" className={LINK}>Contact support</Link>.
            </p>
          )}
        </section>
      </div>
    </Card>
  );
}
