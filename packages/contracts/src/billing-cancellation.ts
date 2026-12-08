import { z } from 'zod';
import { billingIntervalSchema } from './billing-catalogue.js';
import { billingCheckoutSellablePlanSchema } from './billing-checkout.js';
import { billingIsoDateTimeSchema } from './billing-refs.js';

/**
 * Billing — the STRICT response shape of `POST /api/billing/cancel`.
 *
 * WHAT THIS OPERATION IS (and is not)
 *
 * Cancelling a subscription here means exactly one thing: the provider stops
 * attempting future renewals. Access to the paid period already purchased is
 * NEVER ended by this operation — it runs to the DERIVED paid-through end
 * (`current_period_end`, derived at activation from the server-verified
 * Paystack `paid_at` plus the purchased interval). The derivation is done
 * server-side, is persisted once and is labelled as derived everywhere it is
 * shown; the provider is never asked to end access mid-period, and this build
 * implements no immediate cancellation verb at all (the Paystack adapter
 * refuses `immediate: true` rather than approximating an irreversible verb).
 *
 * WHAT THIS DTO MUST NEVER CONTAIN
 *  - no user, customer, subscription, pricing-snapshot, evidence or
 *    activation id;
 *  - no provider identity of any kind: no provider customer/subscription
 *    code, no provider plan code, no checkout/transaction reference, no
 *    idempotency key, no evidence hash;
 *  - no provider state string, no provider error, no credential-shaped
 *    material;
 *  - no plan-change, entitlement-change or execution claim
 *    (`planChanged`/`entitlementsChanged`/`grantsExecution` stay `false`).
 *
 * Every object is `.strict()`, so an unknown field is a validation failure
 * rather than a silent pass-through.
 */

/**
 * The cancellation answer. `accessEndsAt` is the DERIVED paid-through end of
 * the current period — the instant until which the paid entitlements remain
 * usable. It is `null` ONLY when the row predates derived periods (an
 * activation that recorded no verified `paid_at` end), never because a date
 * was invented; the UI renders "ends at the paid period" with no fabricated
 * instant. `outcome` distinguishes a fresh scheduling from an idempotent
 * replay; `already_scheduled` means nothing was called and nothing changed.
 */
export const BILLING_CANCELLATION_OUTCOMES = ['scheduled', 'already_scheduled'] as const;
export type BillingCancellationOutcome = (typeof BILLING_CANCELLATION_OUTCOMES)[number];
export const billingCancellationOutcomeSchema = z.enum(BILLING_CANCELLATION_OUTCOMES);

export const billingCancellationResultDtoSchema = z
  .object({
    /** Always `paystack`; no other billing provider exists in this build. */
    provider: z.literal('paystack'),
    outcome: billingCancellationOutcomeSchema,
    /** Commercial plan the row is locked to (`pro` | `elite`); never a price. */
    plan: billingCheckoutSellablePlanSchema,
    interval: billingIntervalSchema,
    /**
     * DERIVED paid-through end of the current period (UTC, derived from the
     * server-verified payment instant plus the purchased calendar-month
     * interval). `null` when the row carries no derived end yet — access is
     * still preserved to the end of the paid period; nothing is guessed.
     */
    accessEndsAt: billingIsoDateTimeSchema.nullable(),
    /** Cancellation is NON-IMMEDIATE: access continues until `accessEndsAt`. */
    immediate: z.literal(false),
    /** Pinned: scheduling a stop to renewals grants no execution capability. */
    grantsExecution: z.literal(false),
    /** Pinned: scheduling a stop to renewals never widens an entitlement. */
    canAccessAutomation: z.literal(false),
    planChanged: z.literal(false),
    entitlementsChanged: z.literal(false),
  })
  .strict();
export type BillingCancellationResultDto = z.infer<typeof billingCancellationResultDtoSchema>;
