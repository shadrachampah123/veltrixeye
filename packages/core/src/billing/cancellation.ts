import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import {
  BILLING_PROVIDER,
  billingCancellationResultDtoSchema,
  type BillingCancellationResultDto,
  type BillingInterval,
  type CommercialPlanId,
} from '@veltrixeye/contracts';
import { recordAuditEvent } from '../audit.js';
import { billingSubscriptionCancelRequestSchema, type BillingProviderRegistry } from './provider.js';

/**
 * Billing — the USER-requested cancellation of a provider-backed subscription.
 *
 * WHAT THIS OPERATION MEANS (and is not)
 *
 * Cancelling here means exactly one thing: the provider is asked to STOP
 * FUTURE RENEWALS. Access to the paid period already purchased is NEVER
 * ended by this operation — it runs to the DERIVED paid-through end
 * (`current_period_end`, derived at activation from the server-verified
 * Paystack `paid_at` plus the purchased calendar-month interval). The
 * Paystack adapter refuses `immediate: true` outright, so an irreversible
 * mid-period cancellation cannot be approximated through this build at all.
 *
 * WHAT THE SERVICE GUARANTEES (in this order)
 *  1. the subject is the caller's user id, validated as a uuid by the route;
 *  2. a registered billing provider is required (fail closed, nothing called);
 *  3. the subscription row is locked `FOR UPDATE` for the whole operation, so
 *     two concurrent cancellations cannot both reach the provider;
 *  4. a non-provider-backed row refuses with `subscription_not_found`;
 *  5. a terminal row (`canceled`/`expired`) refuses with `not_cancellable` —
 *     there is no renewal left to stop;
 *  6. a row missing the commercial identity (locked plan/interval) or the
 *     provider subscription identifier refuses typed — nothing is guessed;
 *  7. an ALREADY-SCHEDULED row (`cancel_at_period_end = true`) returns
 *     `already_scheduled` WITHOUT calling the provider and writes nothing;
 *  8. otherwise the provider's documented non-immediate cancellation is
 *     called ONCE (exactly-one-disable by the adapter; no retry here);
 *  9. on provider acknowledgement the schedule pair is recorded locally in
 *     the SAME transaction: `cancel_at_period_end = true`,
 *     `cancel_at = COALESCE(cancel_at, current_period_end)` (null stays
 *     null — never invented) and `cancellation_reason = COALESCE(..., 'user')`,
 *     bumping `state_version`; status / plan / periods / users.plan are
 *     NEVER written;
 * 10. a transactional audit event is recorded on the same client; both
 *     commit together or roll back together;
 * 11. a provider refusal/unavailability writes NOTHING locally.
 *
 * Replay: calling cancel twice is safe. The second call observes the stored
 * schedule and answers `already_scheduled` without touching the provider.
 * If the provider acknowledged but the local write failed, the error says so
 * plainly and points at the verification/sync path — the next verified
 * synchronization reconciles the local schedule from the provider's own
 * answer instead of this service guessing.
 */

export const BILLING_CANCELLATION_AUDIT_ACTION = 'billing.subscription_cancel_scheduled';

export const BILLING_CANCELLATION_ERROR_REASONS = [
  /** No billing provider is registered; nothing was called and nothing was written. */
  'provider_not_registered',
  /** No provider-backed subscription row exists for this user. */
  'subscription_not_found',
  /** The row is terminal or missing the commercial identity it is locked to. */
  'not_cancellable',
  /** The row carries neither provider subscription identifier yet; sync first. */
  'subscription_identity_missing',
  /** The provider was called and refused or was unavailable; nothing was written. */
  'provider_unavailable',
] as const;
export type BillingCancellationErrorReason = (typeof BILLING_CANCELLATION_ERROR_REASONS)[number];

export class BillingCancellationError extends Error {
  readonly code = 'billing_cancellation_unavailable' as const;
  constructor(
    readonly reason: BillingCancellationErrorReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'BillingCancellationError';
  }
}

export function isBillingCancellationError(error: unknown): error is BillingCancellationError {
  return error instanceof BillingCancellationError;
}

export interface BillingCancellationOptions {
  db: Pool;
  providers: BillingProviderRegistry;
  now?: () => Date;
}

interface CancellationRow {
  id: string;
  provider: string | null;
  catalogue_plan: string | null;
  billing_interval: string | null;
  provider_subscription_id: string | null;
  provider_subscription_code: string | null;
  current_period_end: Date | null;
  status: string;
  cancel_at_period_end: boolean | null;
}

const SELLABLE_PLANS: ReadonlySet<string> = new Set(['pro', 'elite']);
const INTERVALS: ReadonlySet<string> = new Set(['monthly', 'annual']);
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['canceled', 'expired']);

export class BillingCancellationService {
  constructor(private readonly options: BillingCancellationOptions) {}

  async cancel(userId: string): Promise<BillingCancellationResultDto> {
    const user = z.string().guid().parse(userId);
    const provider = this.options.providers.get(BILLING_PROVIDER);
    if (provider === undefined) {
      throw new BillingCancellationError(
        'provider_not_registered',
        'Cancellation refused: no billing provider is registered. Nothing was called and nothing was changed.',
      );
    }

    const client = await this.options.db.connect();
    try {
      await client.query('BEGIN');
      const row = await this.readSubscription(client, user);
      if (row === undefined || row.provider === null) {
        await client.query('ROLLBACK');
        throw new BillingCancellationError(
          'subscription_not_found',
          'Cancellation refused: no provider-backed subscription exists for this account. Nothing was called.',
        );
      }
      if (TERMINAL_STATUSES.has(row.status)) {
        await client.query('ROLLBACK');
        throw new BillingCancellationError(
          'not_cancellable',
          'Cancellation refused: this subscription has already ended, so there is no renewal left to stop. Nothing was called.',
        );
      }
      // The commercial identity is part of the answer (the DTO must state it).
      // An incoherent row refuses typed instead of being approximated.
      if (row.catalogue_plan === null || !SELLABLE_PLANS.has(row.catalogue_plan) ||
          row.billing_interval === null || !INTERVALS.has(row.billing_interval)) {
        await client.query('ROLLBACK');
        throw new BillingCancellationError(
          'not_cancellable',
          'Cancellation refused: the subscription row is missing the commercial identity it is locked to. Nothing was called.',
        );
      }

      const accessEndsAt = row.current_period_end === null
        ? null
        : new Date(row.current_period_end).toISOString();
      const plan = row.catalogue_plan as CommercialPlanId;
      const interval = row.billing_interval as BillingInterval;

      // Idempotent replay: the schedule is already stored. Nothing is called,
      // nothing is written, nothing is invented.
      if (row.cancel_at_period_end === true) {
        await client.query('COMMIT');
        return resultDto('already_scheduled', plan, interval, accessEndsAt);
      }

      // The provider addresses a subscription by its code when it has one
      // (what the documented disable operation takes), else the stored id.
      const identifier = row.provider_subscription_code ?? row.provider_subscription_id;
      if (identifier === null || identifier.trim() === '') {
        await client.query('ROLLBACK');
        throw new BillingCancellationError(
          'subscription_identity_missing',
          'Cancellation refused: the provider subscription identity is not recorded yet. Synchronize billing first, then cancel. Nothing was called.',
        );
      }

      const idempotencyKey = createHash('sha256')
        .update(JSON.stringify(['billing-cancel/v1', user, row.id]))
        .digest('hex');
      const request = billingSubscriptionCancelRequestSchema.parse({
        provider: BILLING_PROVIDER,
        userId: user,
        providerSubscriptionId: identifier,
        /** Non-immediate ONLY: the provider implements no mid-period verb. */
        immediate: false,
        reason: 'user',
        idempotencyKey,
        requestedAt: this.now().toISOString(),
      });

      try {
        await provider.cancelSubscription(request);
      } catch (error) {
        await client.query('ROLLBACK');
        throw new BillingCancellationError(
          'provider_unavailable',
          'Cancellation refused: the provider did not acknowledge stopping future renewals. Nothing was changed locally; synchronize billing to reconcile if the provider did act.',
          { cause: error },
        );
      }

      // Acknowledged: record the schedule ONCE, guarded, in the same
      // transaction. `cancel_at` falls back to the derived period end and
      // stays NULL when there is none — never invented. Status, plan,
      // periods and users.plan are never written.
      const { rows } = await client.query<{ current_period_end: Date | null }>(
        `UPDATE subscriptions
            SET cancel_at_period_end = true,
                cancel_at = COALESCE(cancel_at, current_period_end),
                cancellation_reason = COALESCE(cancellation_reason, 'user'),
                state_version = state_version + 1,
                updated_at = now()
          WHERE id = $1
            AND cancel_at_period_end IS NOT TRUE
          RETURNING current_period_end`,
        [row.id],
      );
      if (rows[0] === undefined) {
        await client.query('ROLLBACK');
        throw new BillingCancellationError(
          'provider_unavailable',
          'The provider acknowledged the cancellation but the local schedule could not be recorded. Nothing was partially applied; synchronize billing to reconcile from the provider.',
        );
      }

      await recordAuditEvent(client, {
        userId: user,
        action: BILLING_CANCELLATION_AUDIT_ACTION,
        entityType: 'subscription',
        entityId: row.id,
        metadata: {
          reason: 'user',
          // Pinned: stopping renewals grants no execution capability, changes
          // no plan and opens no entitlement — access runs to the paid end.
          grantsExecution: false,
          planChanged: false,
          entitlementsChanged: false,
          immediate: false,
          cancellationScheduled: true,
          accessEndsAt: rows[0].current_period_end === null
            ? null
            : new Date(rows[0].current_period_end).toISOString(),
        },
      });

      await client.query('COMMIT');
      const derivedEnd = rows[0].current_period_end === null
        ? null
        : new Date(rows[0].current_period_end).toISOString();
      return resultDto('scheduled', plan, interval, derivedEnd);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (isBillingCancellationError(error)) throw error;
      throw new BillingCancellationError(
        'provider_unavailable',
        'Cancellation refused: the operation could not be completed, so nothing was changed.',
        { cause: error },
      );
    } finally {
      client.release();
    }
  }

  private async readSubscription(client: PoolClient, userId: string): Promise<CancellationRow | undefined> {
    const { rows } = await client.query<CancellationRow>(
      `SELECT id, provider, catalogue_plan, billing_interval, provider_subscription_id,
              provider_subscription_code, current_period_end, status, cancel_at_period_end
         FROM subscriptions
        WHERE user_id = $1
        FOR UPDATE`,
      [userId],
    );
    return rows[0];
  }

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }
}

function resultDto(
  outcome: 'scheduled' | 'already_scheduled',
  plan: CommercialPlanId,
  interval: BillingInterval,
  accessEndsAt: string | null,
): BillingCancellationResultDto {
  // The contract is the last line of defence: a projection that cannot be
  // disclose safely is a refusal, never a partial payload.
  return billingCancellationResultDtoSchema.parse({
    provider: 'paystack',
    outcome,
    plan,
    interval,
    accessEndsAt,
    immediate: false,
    grantsExecution: false,
    canAccessAutomation: false,
    planChanged: false,
    entitlementsChanged: false,
  });
}
