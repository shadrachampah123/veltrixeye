import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import {
  BILLING_PROVIDER,
  SUBSCRIPTION_STATUS_FOR_PROVIDER_STATE,
  isSchedulingProviderState,
  providerSubscriptionStateSchema,
  subscriptionStatusSchema,
  subscriptionSyncResultSchema,
  unappliedSyncResult,
  type BillingLifecycleState,
  type BillingSyncOutcome,
  type BillingSyncState,
  type ProviderSubscriptionState,
  type SubscriptionStatus,
  type SubscriptionSyncResult,
} from '@veltrixeye/contracts';
import { billingCheckoutReference } from './checkout.js';
import {
  billingSubscriptionQuerySchema,
  billingSubscriptionVerifyRequestSchema,
  type BillingProviderRegistry,
} from './provider.js';
import {
  claimReceivedBillingProviderEvents,
  settleBillingProviderEvents,
  type ClaimedBillingProviderEvent,
  type SettledBillingProviderEventState,
} from './webhook.js';
import { recordAuditEvent } from '../audit.js';
import { BILLING_CANCELLATION_AUDIT_ACTION } from './cancellation.js';

/**
 * Later-billing-PR #7 — VERIFY + SYNCHRONIZE a provider-backed subscription.
 * SANDBOX ONLY.
 *
 * One call = one user's provider-backed subscription:
 *
 *   1. read the local row (no lock held across the network);
 *   2. derive OUR checkout reference from the locked pricing snapshot, through
 *      the SAME `billingCheckoutReference` checkout uses;
 *   3. when a local provider subscription code/id is known, read that exact
 *      subscription (`findSubscription`, one documented read); otherwise
 *      verify OUR checkout reference (`verifySubscription`, one documented
 *      transaction read, whose lifecycle state remains unknown);
 *   4. in ONE transaction: claim the `received` ledger rows bound to the
 *      subscription, apply the verified state — "will not renew" scheduling
 *      signals record the will-not-renew pair instead of moving status,
 *      every other mapped state moves through
 *      `SUBSCRIPTION_STATUS_FOR_PROVIDER_STATE` (the ONLY path from provider
 *      state to `subscriptions.status`) — guarded by `state_version`
 *      optimistic concurrency, write the synchronization bookkeeping, and
 *      settle the claimed ledger rows exactly once;
 *   5. return the canonical `SubscriptionSyncResult`.
 *
 * ---------------------------------------------------------------------------
 * WHAT IT NEVER DOES
 * ---------------------------------------------------------------------------
 *  - It never writes `plan` (the entitlement identity), `catalogue_plan`,
 *    `billing_interval`, the price lock or ANY period field. The one exception
 *    to "no cancellation bookkeeping" is the will-not-renew pair
 *    (`cancel_at_period_end` / `cancel_at`), recorded ONCE per row when the
 *    provider first says "will not renew", and never again afterwards. It may
 *    bind a previously-null `provider_subscription_id` from an identity-checked
 *    subscription read; it also moves `status` (via the canonical mapping, and
 *    only when a mapping exists), `provider_state` (the canonical lifecycle
 *    value), and 0031 synchronization bookkeeping (`sync_state`, `sync_required`,
 *    `last_sync_source`, `last_synced_at`, `last_event_idempotency_key`,
 *    `state_version`).
 *  - It never widens an entitlement. A provider-backed row still resolves to
 *    the free tier through `resolveEntitlements` (the provider→FREE gate is
 *    unchanged), and the result pins `planChanged`, `entitlementsChanged` and
 *    `grantsExecution` to `false` at the type level.
 *  - It never applies an unmodelled state. `unknown`, `pending` (and any state
 *    the mapping sends to `null`) leave `status` exactly as it is and flag the
 *    row for manual review (`sync_state = 'conflict'`, `sync_required = true`).
 *  - It never infers cancellation, periods or a plan from a provider response,
 *    and it never persists a provider payload/full observation: only the
 *    canonical lifecycle value and (from an exact subscription read) its
 *    identity-checked provider id may reach the database.
 *  - It is not called by the webhook receiver. Receipt stays receipt-only; the
 *    receiver performs no verification and moves no state.
 *  - It performs no transport and reads no environment: the provider and the
 *    database are injected, and the provider is reached through the seam.
 */

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export const BILLING_SYNC_ERROR_REASONS = ['provider_not_registered', 'verification_unavailable'] as const;
export type BillingSubscriptionSyncErrorReason = (typeof BILLING_SYNC_ERROR_REASONS)[number];

/**
 * A synchronization that could not reach a verified provider view. Nothing was
 * written: the subscription row and the ledger are exactly as they were, so the
 * unsettled ledger rows remain `received` for a later attempt.
 */
export class BillingSubscriptionSyncError extends Error {
  readonly code = 'billing_sync_unavailable';

  constructor(
    readonly reason: BillingSubscriptionSyncErrorReason,
    options?: { cause?: unknown },
  ) {
    super(
      reason === 'provider_not_registered'
        ? 'Synchronization refused: no billing provider is registered. Nothing was changed.'
        : 'Synchronization refused: the provider verification did not produce a usable result. Nothing was changed.',
      options,
    );
    this.name = 'BillingSubscriptionSyncError';
  }
}

export function isBillingSubscriptionSyncError(error: unknown): error is BillingSubscriptionSyncError {
  return error instanceof BillingSubscriptionSyncError;
}

/* -------------------------------------------------------------------------- */
/* Fixed, credential-free reasons (≤ 200 characters, storable in 0031)        */
/* -------------------------------------------------------------------------- */

export const BILLING_SYNC_REASONS = Object.freeze({
  noProviderSubscription: 'no provider-backed subscription exists for this user; nothing to synchronize',
  noPricingLock:
    'the provider-backed subscription has no locked pricing snapshot, so no checkout reference can be verified',
  reviewRequired: 'the verified provider state maps to no subscription status; left unchanged for manual review',
  unprovisioned: 'the provider reports nothing provisioned yet; subscription status left unchanged',
  identityConflict: 'the verified provider view disagrees with the local billing identity; nothing was applied',
  staleVersion: 'the subscription changed while it was being verified (stale state_version); nothing was applied',
});

/* -------------------------------------------------------------------------- */
/* The service                                                                */
/* -------------------------------------------------------------------------- */

export interface BillingSubscriptionSyncOptions {
  db: Pool;
  providers: BillingProviderRegistry;
  now?: () => Date;
}

interface SyncSubscriptionRow {
  id: string;
  user_id: string;
  status: string;
  provider: string | null;
  provider_subscription_id: string | null;
  provider_subscription_code: string | null;
  /** Persisted will-not-renew schedule: the fixed-point marker for scheduling observations. */
  cancel_at_period_end: boolean;
  state_version: number;
  pricing_idempotency_key: string | null;
}

interface LocalCustomerRow {
  provider_customer_id: string | null;
  provider_customer_code: string | null;
}

/** The planned effect of one verified observation (decided before any write). */
interface SyncPlan {
  outcome: Extract<BillingSyncOutcome, 'updated' | 'unchanged' | 'ignored' | 'requires_manual_review' | 'conflict'>;
  toStatus: SubscriptionStatus | null;
  /** Canonical lifecycle value to persist, or null to leave `provider_state` untouched. */
  providerState: BillingLifecycleState | null;
  /** Identity-checked id to bind only when it came from a subscription read. */
  providerSubscriptionIdToBind: string | null;
  syncState: Exclude<BillingSyncState, 'never_synced'>;
  syncRequired: boolean;
  reason: string | null;
  /**
   * True only when this observation is the FIRST scheduling signal for the
   * row: the apply path then records `cancel_at_period_end` (and `cancel_at`
   * falling back to the persisted period end) exactly once. Replays resolve
   * to outcome `unchanged` here and write no scheduling column at all.
   */
  cancellationScheduled?: boolean;
}

/** Deterministic idempotency key of one verification request (subscription, version). */
export function billingSyncVerificationKey(subscriptionId: string, stateVersion: number): string {
  return createHash('sha256')
    .update(JSON.stringify(['billing-sync-verify/v1', subscriptionId, stateVersion]))
    .digest('hex');
}

export class BillingSubscriptionSyncService {
  constructor(private readonly options: BillingSubscriptionSyncOptions) {}

  /**
   * Verify and synchronize the user's provider-backed subscription.
   *
   * Returns a canonical result for every decided outcome (including review and
   * conflict). Throws `BillingSubscriptionSyncError` — with nothing written —
   * when no provider is registered or the verification produced no usable
   * provider view.
   */
  async synchronize(userId: string): Promise<SubscriptionSyncResult> {
    const user = z.string().guid().parse(userId);
    const provider = this.options.providers.get(BILLING_PROVIDER);
    if (provider === undefined) throw new BillingSubscriptionSyncError('provider_not_registered');

    const { db } = this.options;
    const row = await readSubscription(db, user);
    if (row === undefined || row.provider === null) {
      // Nothing provider-backed: no provider call, no write.
      return unappliedSyncResult({
        provider: BILLING_PROVIDER,
        userId: user,
        subscriptionId: null,
        outcome: 'ignored',
        reason: BILLING_SYNC_REASONS.noProviderSubscription,
        syncedAt: this.now().toISOString(),
        stateVersion: row?.state_version ?? 1,
      });
    }
    if (row.pricing_idempotency_key === null) {
      // A provider-backed row always carries a price lock (checkout writes it);
      // one without cannot be tied to a checkout reference. Review, no call.
      return unappliedSyncResult({
        provider: BILLING_PROVIDER,
        userId: user,
        subscriptionId: row.id,
        outcome: 'requires_manual_review',
        reason: BILLING_SYNC_REASONS.noPricingLock,
        syncedAt: this.now().toISOString(),
        stateVersion: row.state_version,
      });
    }

    const reference = billingCheckoutReference(row.user_id, row.pricing_idempotency_key);
    const subscriptionIdentifier = row.provider_subscription_code ?? row.provider_subscription_id;

    // ONE provider read, outside any transaction. Prefer the already-bound
    // subscription code, then the provider id. Only rows without either known
    // identity fall back to the original checkout transaction verification.
    // A null subscription read is not proof that local state is cancelled or
    // absent: it is an unusable view and writes nothing.
    let observed: ProviderSubscriptionState;
    try {
      if (subscriptionIdentifier !== null) {
        const query = billingSubscriptionQuerySchema.parse({
          provider: BILLING_PROVIDER,
          userId: user,
          providerSubscriptionId: subscriptionIdentifier,
        });
        const found = await provider.findSubscription(query);
        if (found === null) throw new Error('The provider returned no subscription for the local identity.');
        observed = providerSubscriptionStateSchema.parse(found);
      } else {
        const request = billingSubscriptionVerifyRequestSchema.parse({
          provider: BILLING_PROVIDER,
          userId: user,
          providerReference: reference,
          idempotencyKey: billingSyncVerificationKey(row.id, row.state_version),
          requestedAt: this.now().toISOString(),
        });
        observed = providerSubscriptionStateSchema.parse(await provider.verifySubscription(request));
      }
    } catch (error) {
      throw new BillingSubscriptionSyncError('verification_unavailable', { cause: error });
    }

    const customer = await readLocalCustomer(db, user);
    const fromStatus = subscriptionStatusSchema.parse(row.status);
    const planned = planSync(fromStatus, observed, { reference, row, customer });
    const plan: SyncPlan = {
      ...planned,
      // A numeric/provider id is learned from the subscription read, not from
      // transaction verification. Keep the code binding as the lookup key and
      // bind this additional identity only after all identity checks pass.
      providerSubscriptionIdToBind:
        subscriptionIdentifier !== null && planned.outcome !== 'conflict' ? observed.providerSubscriptionId : null,
    };
    return this.apply(row, fromStatus, plan);
  }

  private async apply(
    row: SyncSubscriptionRow,
    fromStatus: SubscriptionStatus,
    plan: SyncPlan,
  ): Promise<SubscriptionSyncResult> {
    const syncedAt = this.now().toISOString();
    const client = await this.options.db.connect();
    let retryAsIdentityConflict = false;
    try {
      await client.query('BEGIN');
      let appliedPlan = plan;
      if (plan.providerSubscriptionIdToBind !== null) {
        const owner = await client.query<{ id: string }>(
          `SELECT id FROM subscriptions
            WHERE provider = $1 AND provider_subscription_id = $2 AND id <> $3
            LIMIT 1`,
          [BILLING_PROVIDER, plan.providerSubscriptionIdToBind, row.id],
        );
        if (owner.rows.length > 0) appliedPlan = subscriptionIdentityConflictPlan();
      }
      const claimed = await claimReceivedBillingProviderEvents(client, {
        subscriptionId: row.id,
        userId: row.user_id,
      });
      const settlement = settlementFor(appliedPlan, claimed);
      const lastAppliedKey = settlement.processed.at(-1)?.idempotencyKey ?? null;

      // Optimistic concurrency: the write lands only on the version that was
      // verified. `plan` and every commercial column are absent from SET.
      const updated = await client.query<{ state_version: number; current_period_end: Date | null }>(
        `UPDATE subscriptions
            SET status = COALESCE($3, status),
                provider_state = COALESCE($4, provider_state),
                provider_subscription_id = COALESCE(provider_subscription_id, $10),
                cancel_at_period_end = CASE WHEN $11::boolean THEN true ELSE cancel_at_period_end END,
                cancel_at = CASE WHEN $11::boolean THEN COALESCE(cancel_at, current_period_end) ELSE cancel_at END,
                cancellation_reason = CASE WHEN $11::boolean THEN COALESCE(cancellation_reason, 'provider') ELSE cancellation_reason END,
                sync_state = $5,
                sync_required = $6,
                last_sync_source = 'verification',
                last_synced_at = $7,
                last_event_idempotency_key = COALESCE($8, last_event_idempotency_key),
                state_version = state_version + 1
          WHERE id = $1 AND state_version = $2 AND provider = $9
            AND ($10::text IS NULL OR provider_subscription_id IS NULL OR provider_subscription_id = $10)
          RETURNING state_version, current_period_end`,
        [
          row.id,
          row.state_version,
          appliedPlan.outcome === 'updated' ? appliedPlan.toStatus : null,
          appliedPlan.providerState,
          appliedPlan.syncState,
          appliedPlan.syncRequired,
          syncedAt,
          lastAppliedKey,
          BILLING_PROVIDER,
          appliedPlan.providerSubscriptionIdToBind,
          appliedPlan.cancellationScheduled === true,
        ],
      );
      const written = updated.rows[0];
      if (written === undefined) {
        // A newer writer won. Nothing of ours lands; the claimed rows are
        // released untouched by the rollback.
        await client.query('ROLLBACK');
        const current = await readSubscription(this.options.db, row.user_id);
        return unappliedSyncResult({
          provider: BILLING_PROVIDER,
          userId: row.user_id,
          subscriptionId: row.id,
          outcome: 'conflict',
          reason: BILLING_SYNC_REASONS.staleVersion,
          syncedAt,
          stateVersion: current?.state_version ?? row.state_version,
        });
      }

      await settle(client, settlement.processed, 'processed', syncedAt, null);
      await settle(client, settlement.ignored, 'ignored', syncedAt, appliedPlan.reason);
      await settle(client, settlement.failed, 'failed', syncedAt, appliedPlan.reason);

      // Batch B (M1): a provider-initiated will-not-renew observation is
      // audited on the same transaction, exactly once per row (the
      // `cancellationScheduled` fixed point makes re-observations `unchanged`
      // and reach this point with $11 = false — no event then). Provenance is
      // `provider`; `reason` is free of any user claim and nothing here
      // touches entitlements, plans or periods.
      if (appliedPlan.cancellationScheduled === true) {
        await recordAuditEvent(client, {
          userId: row.user_id,
          action: BILLING_CANCELLATION_AUDIT_ACTION,
          entityType: 'subscription',
          entityId: row.id,
          metadata: {
            reason: 'provider',
            source: 'synchronization',
            grantsExecution: false,
            planChanged: false,
            entitlementsChanged: false,
            immediate: false,
            cancellationScheduled: true,
            accessEndsAt: written.current_period_end === null || written.current_period_end === undefined
              ? null
              : new Date(written.current_period_end).toISOString(),
          },
        });
      }
      await client.query('COMMIT');

      return subscriptionSyncResultSchema.parse({
        provider: BILLING_PROVIDER,
        userId: row.user_id,
        subscriptionId: row.id,
        outcome: appliedPlan.outcome,
        fromStatus,
        toStatus: appliedPlan.toStatus,
        providerState: appliedPlan.providerState,
        appliedEventIdempotencyKeys: settlement.processed.map((event) => event.idempotencyKey),
        requiresManualReview: appliedPlan.outcome === 'requires_manual_review' || appliedPlan.outcome === 'conflict',
        reason: appliedPlan.reason,
        syncedAt,
        stateVersion: written.state_version,
        planChanged: false,
        entitlementsChanged: false,
        grantsExecution: false,
      });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (plan.providerSubscriptionIdToBind !== null && isProviderSubscriptionIdUniqueViolation(error)) {
        // A concurrent sync bound the same provider id to another row after
        // our ownership probe. Roll back the attempted status/ledger changes,
        // then record a normal identity conflict without binding the id.
        retryAsIdentityConflict = true;
      } else {
        throw error;
      }
    } finally {
      client.release();
    }

    if (retryAsIdentityConflict) {
      return this.apply(row, fromStatus, subscriptionIdentityConflictPlan());
    }
    throw new Error('Synchronization transaction ended without a result.');
  }

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }
}

/* -------------------------------------------------------------------------- */
/* Pure decision                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Decide the effect of a verified observation. Pure: no I/O. Identity is
 * checked first — a verified view that disagrees with the local billing
 * identity applies NOTHING (not even `provider_state`).
 */
export function planSync(
  fromStatus: SubscriptionStatus,
  observed: ProviderSubscriptionState,
  local: {
    reference: string;
    row: {
      provider_subscription_id: string | null;
      provider_subscription_code: string | null;
      cancel_at_period_end: boolean | null;
    };
    customer: LocalCustomerRow | null;
  },
): SyncPlan {
  const disagrees = (remote: string | null, mine: string | null | undefined): boolean =>
    remote !== null && mine !== null && mine !== undefined && remote !== mine;
  const expectedSubscriptionIdentityMissing =
    local.row.provider_subscription_code !== null
      ? observed.providerSubscriptionCode !== local.row.provider_subscription_code
      : local.row.provider_subscription_id !== null &&
        observed.providerSubscriptionId !== local.row.provider_subscription_id;
  if (
    observed.provider !== BILLING_PROVIDER ||
    expectedSubscriptionIdentityMissing ||
    disagrees(observed.providerReference, local.reference) ||
    disagrees(observed.providerSubscriptionId, local.row.provider_subscription_id) ||
    disagrees(observed.providerSubscriptionCode, local.row.provider_subscription_code) ||
    disagrees(observed.providerCustomerCode, local.customer?.provider_customer_code) ||
    disagrees(observed.providerCustomerId, local.customer?.provider_customer_id)
  ) {
    return {
      outcome: 'conflict',
      toStatus: null,
      providerState: null,
      providerSubscriptionIdToBind: null,
      syncState: 'conflict',
      syncRequired: true,
      reason: BILLING_SYNC_REASONS.identityConflict,
    };
  }

  // "Will not renew" is NOT "lapsed". A provider-side cancel/disable is a
  // SCHEDULING signal: the authoritative status is left untouched and the row
  // records that no further renewal will be attempted (the paid period keeps
  // paying until its DERIVED paid-through end recorded at activation, then
  // the read-time derivation in `getBillingState` lapses it). This decouples
  // provider lifecycle from entitlement timing in both directions — paid
  // access is never cut early, and no provider event can widen an
  // entitlement either.
  //
  // The FIXED POINT makes redelivery/replay a no-op: once the row already
  // records the will-not-renew schedule, an identical observation is
  // `unchanged` and records nothing — exactly one scheduling write per
  // subscription, ever.
  if (isSchedulingProviderState(observed.state)) {
    const alreadyScheduled = local.row.cancel_at_period_end === true;
    return {
      outcome: alreadyScheduled ? 'unchanged' : 'updated',
      toStatus: fromStatus,
      providerState: observed.state,
      providerSubscriptionIdToBind: null,
      syncState: 'synced',
      syncRequired: false,
      reason: null,
      cancellationScheduled: !alreadyScheduled,
    };
  }

  // The ONLY path from provider state to authoritative status.
  const target = SUBSCRIPTION_STATUS_FOR_PROVIDER_STATE[observed.state];
  if (target === null) {
    if (observed.state === 'unprovisioned') {
      return {
        outcome: 'ignored',
        toStatus: null,
        providerState: observed.state,
        providerSubscriptionIdToBind: null,
        syncState: 'pending',
        syncRequired: false,
        reason: BILLING_SYNC_REASONS.unprovisioned,
      };
    }
    return {
      outcome: 'requires_manual_review',
      toStatus: null,
      providerState: observed.state,
      providerSubscriptionIdToBind: null,
      syncState: 'conflict',
      syncRequired: true,
      reason: BILLING_SYNC_REASONS.reviewRequired,
    };
  }
  return {
    outcome: target === fromStatus ? 'unchanged' : 'updated',
    toStatus: target,
    providerState: observed.state,
    providerSubscriptionIdToBind: null,
    syncState: 'synced',
    syncRequired: false,
    reason: null,
  };
}

/** A persisted provider id already belongs to another local subscription. */
function subscriptionIdentityConflictPlan(): SyncPlan {
  return {
    outcome: 'conflict',
    toStatus: null,
    providerState: null,
    providerSubscriptionIdToBind: null,
    syncState: 'conflict',
    syncRequired: true,
    reason: BILLING_SYNC_REASONS.identityConflict,
  };
}

function isProviderSubscriptionIdUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null &&
    'code' in error && error.code === '23505' &&
    'constraint' in error && error.constraint === 'subscriptions_provider_subscription_uniq'
  );
}

/** Which claimed ledger rows move where, for one plan. */
function settlementFor(
  plan: SyncPlan,
  claimed: readonly ClaimedBillingProviderEvent[],
): Record<SettledBillingProviderEventState, ClaimedBillingProviderEvent[]> {
  const none: ClaimedBillingProviderEvent[] = [];
  switch (plan.outcome) {
    case 'updated':
    case 'unchanged':
      return {
        processed: claimed.filter((event) => event.eventType !== 'unrecognized'),
        ignored: claimed.filter((event) => event.eventType === 'unrecognized'),
        failed: none,
      };
    case 'conflict':
      return { processed: none, ignored: none, failed: [...claimed] };
    case 'ignored':
    case 'requires_manual_review':
      return { processed: none, ignored: [...claimed], failed: none };
  }
}

/* -------------------------------------------------------------------------- */
/* Local reads                                                                */
/* -------------------------------------------------------------------------- */

async function readSubscription(db: Pool, userId: string): Promise<SyncSubscriptionRow | undefined> {
  const { rows } = await db.query<SyncSubscriptionRow>(
    `SELECT s.id, s.user_id, s.status, s.provider, s.provider_subscription_id,
            s.provider_subscription_code, s.cancel_at_period_end, s.state_version,
            p.idempotency_key AS pricing_idempotency_key
       FROM subscriptions s
       LEFT JOIN billing_pricing_snapshots p ON p.id = s.locked_pricing_snapshot_id
      WHERE s.user_id = $1`,
    [userId],
  );
  return rows[0];
}

async function readLocalCustomer(db: Pool, userId: string): Promise<LocalCustomerRow | null> {
  const { rows } = await db.query<LocalCustomerRow>(
    `SELECT provider_customer_id, provider_customer_code
       FROM billing_customers
      WHERE provider = $1 AND user_id = $2`,
    [BILLING_PROVIDER, userId],
  );
  return rows[0] ?? null;
}

async function settle(
  client: PoolClient,
  events: readonly ClaimedBillingProviderEvent[],
  state: SettledBillingProviderEventState,
  processedAt: string,
  failureReason: string | null,
): Promise<void> {
  await settleBillingProviderEvents(client, {
    ids: events.map((event) => event.id),
    state,
    processedAt,
    failureReason,
  });
}
