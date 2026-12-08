/**
 * Billing — DERIVED paid-through period arithmetic.
 *
 * THE ONE DERIVATION (owner-approved)
 *
 * A commercial subscription pays for exactly what it was sold: a
 * calendar-month interval. The trusted paid-through end is derived from the
 * SERVER-VERIFIED Paystack `paid_at` instant plus the purchased interval
 * (one calendar month for `monthly`, twelve for `annual`), evaluated in UTC
 * and CLAMPED to the last day of the target month (January 31st + 1 month is
 * February 28/29th, never a marched-over date into the following month).
 * The wall-clock time of day is preserved; only the calendar day arithmetic
 * is performed.
 *
 * This function is PURE: no I/O, no clock of its own (`paidAt` is always an
 * explicit argument), and unparseable input throws rather than producing a
 * silently wrong date — a date we cannot derive is never invented. The
 * caller persists the result ONCE at activation/evidence time
 * (`current_period_end`); reads never re-derive it.
 *
 * The derived end is a DERIVED date, labelled as such everywhere it is
 * shown (portal, verify result, cancellation receipt, docs). It is not a
 * provider fact: the provider publishes no period end for the documented
 * transaction-verify read, and this build never invents one for a payment
 * whose verification evidence lacks `paid_at`.
 */

import { billingIntervalSchema, type BillingInterval } from '@veltrixeye/contracts';

/** Purchased-interval → calendar months of paid access. */
export const PAID_THROUGH_INTERVAL_MONTHS: Readonly<Record<BillingInterval, number>> = Object.freeze({
  monthly: 1,
  annual: 12,
});

/** True for a genuinely parseable instant (never NaN-producing). */
function parseInstant(value: Date | string, what: string): Date {
  const instant = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(instant.getTime())) {
    throw new Error(`${what} is not a parseable instant.`);
  }
  return instant;
}

/** Day arithmetic in UTC: add whole calendar months, clamped to month length. */
function addCalendarMonthsUTC(start: Date, months: number): Date {
  const total = start.getUTCFullYear() * 12 + start.getUTCMonth() + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12;
  const lastDayOfTarget = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const day = Math.min(start.getUTCDate(), lastDayOfTarget);
  return new Date(
    Date.UTC(
      year,
      month,
      day,
      start.getUTCHours(),
      start.getUTCMinutes(),
      start.getUTCSeconds(),
      start.getUTCMilliseconds(),
    ),
  );
}

/**
 * Derive the paid-through period end from the server-verified payment instant
 * and the purchased interval.
 *
 * @param paidAt  the provider-reported `paidAt` of the verified evidence
 * @param interval the locked pricing snapshot's interval (`monthly` | `annual`)
 * @throws when `paidAt` is unparseable or `interval` is not a supported interval
 */
export function derivePaidThroughPeriodEnd(paidAt: Date | string, interval: BillingInterval): Date {
  const parsed = billingIntervalSchema.safeParse(interval);
  if (!parsed.success) {
    throw new Error(`The interval is not supported for a paid-through derivation: ${String(interval)}.`);
  }
  const start = parseInstant(paidAt, 'paidAt');
  return addCalendarMonthsUTC(start, PAID_THROUGH_INTERVAL_MONTHS[parsed.data]);
}

/** True when a paid period has lapsed at `now` — ends at or before `now`. */
export function isPeriodLapsed(periodEnd: Date | string, now: Date = new Date()): boolean {
  const end = periodEnd instanceof Date ? periodEnd : new Date(periodEnd);
  if (Number.isNaN(end.getTime())) return false;
  return end.getTime() <= now.getTime();
}

/**
 * The lifecycle statuses whose paid entitlement may be in force — the exact
 * set `getEntitlements()` resolves a paid tier for. Every enforcement site
 * that consults an entitlement must use this same list, or display and
 * enforcement drift apart.
 */
export const PAID_LIFECYCLE_STATUSES: ReadonlySet<string> = new Set(['active', 'trialing', 'past_due']);

/**
 * The ONE paid-lifecycle lapse predicate, shared by the read-time derivation
 * (`getBillingState`), the billing portal projection and every atomic
 * entitlement gate (M7.4).
 *
 * True only when the row is a live paid lifecycle (`active` / `trialing` /
 * `past_due`) AND its trusted `current_period_end` is at or before `now`
 * (inclusive — an end at exactly `now` is spent). A missing or unreadable end
 * is NEVER treated as lapsed (missing data is not evidence of an expiry), and
 * a non-live status is never revived by this predicate. Callers use it at the
 * point of decision; none of them relies on a prior read or on the
 * best-effort write-back.
 */
export function isPaidLifecycleLapsed(
  status: string | null | undefined,
  currentPeriodEnd: Date | string | null | undefined,
  now: Date = new Date(),
): boolean {
  if (status === null || status === undefined || !PAID_LIFECYCLE_STATUSES.has(status)) return false;
  if (currentPeriodEnd === null || currentPeriodEnd === undefined) return false;
  return isPeriodLapsed(currentPeriodEnd, now);
}

/**
 * The status entitlement resolution must see: `expired` once the trusted
 * paid-through end is at or before `now`, whatever the stored status says.
 * The stored row is never rewritten by this helper — the answer is derived
 * at the point of decision.
 */
export function lapseEffectiveStatus(
  status: string,
  currentPeriodEnd: Date | string | null | undefined,
  now: Date = new Date(),
): string {
  return isPaidLifecycleLapsed(status, currentPeriodEnd, now) ? 'expired' : status;
}
