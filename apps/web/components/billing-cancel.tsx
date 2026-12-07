'use client';

import * as React from 'react';
import { Alert, Badge, Button, Card, CardHeader } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/formats';
import {
  billingCancellationResultDtoSchema,
  type BillingCancellationResultDto,
  type BillingPortalSummaryDto,
} from '@veltrixeye/contracts';

/**
 * Billing cancellation — "stop renewals", never "end access".
 *
 * WHAT THIS CARD IS
 *
 * The one self-service billing action in the product: scheduling a
 * non-immediate cancellation for the caller's OWN provider-backed subscription
 * (`POST /api/billing/cancel`, empty `{}` body — the subject is always the
 * session user). Cancelling stops FUTURE RENEWALS with the provider; the paid
 * period already purchased runs to the server-derived paid-through end and is
 * never shortened by this operation.
 *
 * WHAT THIS CARD DELIBERATELY IS NOT
 *  - Not an immediate cancellation. The API implements no immediate verb at
 *    all, this UI offers none, and nothing here refunds, claws back or ends
 *    paid access mid-period.
 *  - Not a plan change and not an entitlement editor. Automation, live
 *    execution and broker execution stay unavailable on every plan, whatever
 *    is shown here.
 *  - Not a provider surface. The answer is parsed through the strict
 *    `BillingCancellationResultDto`; provider identity cannot render because
 *    the DTO carries none.
 *  - Not rendered when the server states no cancellation posture at all
 *    (`cancelAtPeriodEnd: null` — a free or unreadable overview): a failed
 *    read is never a licence to offer a destructive action.
 */

export interface BillingCancelPanelProps {
  /** The server summary (same answer the overview shows), or `null` while loading / unreadable. */
  portal: BillingPortalSummaryDto | null;
  /** Re-read the billing surfaces after a scheduling (or a replay) lands. */
  onCancelled?: () => void;
}

export function BillingCancelPanel({ portal, onCancelled }: BillingCancelPanelProps) {
  const [confirming, setConfirming] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [result, setResult] = React.useState<BillingCancellationResultDto | null>(null);

  // Fail closed: nothing to render until the server has stated a posture.
  if (!portal || portal.cancelAtPeriodEnd === null) return null;

  const scheduled = result?.outcome === 'scheduled' || result?.outcome === 'already_scheduled' || portal.cancelAtPeriodEnd;
  const accessEndsAt = result?.accessEndsAt ?? portal.periodEnd;

  const schedule = async () => {
    setBusy(true);
    setError(null);
    try {
      const answer = billingCancellationResultDtoSchema.parse(await api.cancelBillingSubscription());
      setResult(answer);
      setConfirming(false);
      onCancelled?.();
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : 'The cancellation could not be scheduled. Nothing was changed — you can try again.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader
        title="Cancel subscription"
        subtitle="Stops future renewals · access continues to the end of the paid period"
        actions={
          <Badge tone={scheduled ? 'warning' : 'neutral'}>
            {scheduled ? 'will not renew' : 'renewing'}
          </Badge>
        }
      />
      <div className="space-y-3 px-5 py-4 text-xs leading-snug text-ink-300">
        {scheduled ? (
          <>
            <p>
              Renewals will stop. Your access to the plan you already paid for continues until{' '}
              {accessEndsAt ? <strong className="text-ink-50">{formatDateTime(accessEndsAt)}</strong> : 'the end of the paid period'}
              {' — '}cancelling never shortens a paid period and never refunds one.
            </p>
            <p>
              Automation, live execution and broker execution remain unavailable, and your plan entitlements are
              unchanged until the paid period lapses.
            </p>
            {result?.outcome === 'already_scheduled' ? (
              <p className="text-ink-300">This subscription was already scheduled not to renew — nothing further was called or changed.</p>
            ) : null}
          </>
        ) : (
          <>
            <p>
              Cancelling stops <strong className="text-ink-50">future renewals only</strong>. The paid period you
              already have runs to the end it was paid for — access is never ended mid-period, and there is no
              mid-period cancellation in this product. Automation, live execution and broker execution remain
              unavailable on every plan.
            </p>
            {!confirming ? (
              <div>
                <Button variant="ghost" className="border-danger-450/40 text-danger-450" onClick={() => setConfirming(true)}>
                  Cancel subscription
                </Button>
              </div>
            ) : (
              <Alert tone="warning" title="Stop future renewals?">
                <p className="mb-2">
                  The provider will stop charging after the current paid period. You keep access until it ends; no
                  refund is issued for unused time. This can be undone only by creating a new checkout afterwards.
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="ghost"
                    className="border-danger-450/40 text-danger-450"
                    onClick={() => void schedule()}
                    disabled={busy}
                  >
                    {busy ? 'Scheduling…' : 'Stop renewals'}
                  </Button>
                  <Button variant="ghost" onClick={() => setConfirming(false)} disabled={busy}>
                    Keep subscription
                  </Button>
                </div>
              </Alert>
            )}
          </>
        )}
        {error ? (
          <Alert tone="danger" role="alert" title="Cancellation not scheduled">
            <p>{error}</p>
          </Alert>
        ) : null}
      </div>
    </Card>
  );
}
