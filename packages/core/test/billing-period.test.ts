import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  PAID_LIFECYCLE_STATUSES,
  PAID_THROUGH_INTERVAL_MONTHS,
  derivePaidThroughPeriodEnd,
  isPaidLifecycleLapsed,
  isPeriodLapsed,
  lapseEffectiveStatus,
} from '../src/billing/period.js';

/* ==========================================================================
   Billing — the derived paid-through period (owner-approved derivation).

   The trusted paid-through end is `paid_at` (server-verified) + the purchased
   calendar-month interval, UTC, clamped. Nothing else computes it and the
   provider is never asked for one.
   ========================================================================== */

describe('derivePaidThroughPeriodEnd', () => {
  it('monthly: adds exactly one calendar month, preserving the instant', () => {
    const end = derivePaidThroughPeriodEnd('2026-06-15T08:30:00.000Z', 'monthly');
    assert.equal(end.toISOString(), '2026-07-15T08:30:00.000Z');
  });

  it('annual: adds exactly twelve calendar months, preserving the instant', () => {
    const end = derivePaidThroughPeriodEnd('2026-06-15T08:30:00.000Z', 'annual');
    assert.equal(end.toISOString(), '2027-06-15T08:30:00.000Z');
  });

  it('clamps January 31 + 1 month to February 28 in a non-leap year', () => {
    const end = derivePaidThroughPeriodEnd('2026-01-31T10:00:00.000Z', 'monthly');
    assert.equal(end.toISOString(), '2026-02-28T10:00:00.000Z');
  });

  it('clamps January 31 + 1 month to February 29 in a leap year', () => {
    const end = derivePaidThroughPeriodEnd('2028-01-31T10:00:00.000Z', 'monthly');
    assert.equal(end.toISOString(), '2028-02-29T10:00:00.000Z');
  });

  it('clamps August 31 + 1 month to September 30', () => {
    const end = derivePaidThroughPeriodEnd('2026-08-31T23:59:59.000Z', 'monthly');
    assert.equal(end.toISOString(), '2026-09-30T23:59:59.000Z');
  });

  it('clamps February 29 2028 + 12 months to February 28 2029', () => {
    const end = derivePaidThroughPeriodEnd('2028-02-29T12:00:00.000Z', 'annual');
    assert.equal(end.toISOString(), '2029-02-28T12:00:00.000Z');
  });

  it('rolls over the year boundary correctly', () => {
    const monthly = derivePaidThroughPeriodEnd('2026-12-15T09:00:00.000Z', 'monthly');
    assert.equal(monthly.toISOString(), '2027-01-15T09:00:00.000Z');
    const annual = derivePaidThroughPeriodEnd('2026-12-15T09:00:00.000Z', 'annual');
    assert.equal(annual.toISOString(), '2027-12-15T09:00:00.000Z');
  });

  it('crosses only whole months: Oct 31 + 1 month is Nov 30, Nov 30 + 1 month is Dec 30', () => {
    const oct = derivePaidThroughPeriodEnd('2026-10-31T00:00:00.000Z', 'monthly');
    assert.equal(oct.toISOString(), '2026-11-30T00:00:00.000Z');
    const nov = derivePaidThroughPeriodEnd('2026-11-30T00:00:00.000Z', 'monthly');
    assert.equal(nov.toISOString(), '2026-12-30T00:00:00.000Z');
  });

  it('accepts a Date as well as an ISO string', () => {
    const end = derivePaidThroughPeriodEnd(new Date('2026-06-15T08:30:00.000Z'), 'monthly');
    assert.equal(end.toISOString(), '2026-07-15T08:30:00.000Z');
  });

  it('throws on an unparseable paid_at instead of inventing a date', () => {
    assert.throws(() => derivePaidThroughPeriodEnd('not-a-date', 'monthly'), /not a parseable instant/);
  });

  it('throws on an unsupported interval instead of guessing a month count', () => {
    assert.throws(() => derivePaidThroughPeriodEnd('2026-06-15T08:30:00.000Z', 'quarterly' as never));
  });

  it('exposes the pinned interval→month mapping', () => {
    assert.deepEqual({ ...PAID_THROUGH_INTERVAL_MONTHS }, { monthly: 1, annual: 12 });
  });
});

describe('isPeriodLapsed', () => {
  const now = new Date('2026-12-07T12:00:00.000Z');

  it('is lapsed exactly AT the period end (inclusive boundary)', () => {
    assert.equal(isPeriodLapsed(new Date('2026-12-07T12:00:00.000Z'), now), true);
  });

  it('is not lapsed one millisecond before the period end', () => {
    assert.equal(isPeriodLapsed(new Date('2026-12-07T12:00:00.001Z'), now), false);
  });

  it('is lapsed after the period end', () => {
    assert.equal(isPeriodLapsed(new Date('2026-12-07T11:59:59.999Z'), now), true);
  });

  it('accepts an ISO string', () => {
    assert.equal(isPeriodLapsed('2026-12-07T12:00:00.000Z', now), true);
    assert.equal(isPeriodLapsed('2026-12-08T00:00:00.000Z', now), false);
  });

  it('an unparseable stored end is NEVER lapsed (missing data is not evidence of expiry)', () => {
    assert.equal(isPeriodLapsed('not-a-date', now), false);
  });
});

describe('isPaidLifecycleLapsed / lapseEffectiveStatus (shared Batch B predicate)', () => {
  const now = new Date('2026-12-07T12:00:00.000Z');

  it('a live lifecycle whose trusted end is exactly now is spent', () => {
    assert.equal(isPaidLifecycleLapsed('active', new Date('2026-12-07T12:00:00.000Z'), now), true);
    assert.equal(lapseEffectiveStatus('active', new Date('2026-12-07T12:00:00.000Z'), now), 'expired');
  });

  it('a live lifecycle one millisecond before its end is still live', () => {
    assert.equal(isPaidLifecycleLapsed('active', new Date('2026-12-07T12:00:00.001Z'), now), false);
    assert.equal(lapseEffectiveStatus('active', new Date('2026-12-07T12:00:00.001Z'), now), 'active');
  });

  it('trialing and past_due are live lifecycles and lapse the same way', () => {
    assert.equal(isPaidLifecycleLapsed('trialing', new Date('2026-12-07T11:59:00.000Z'), now), true);
    assert.equal(isPaidLifecycleLapsed('past_due', new Date('2026-12-07T11:59:00.000Z'), now), true);
  });

  it('missing or unreadable ends are NEVER lapsed (fail-open on data, not on entitlement)', () => {
    assert.equal(isPaidLifecycleLapsed('active', null, now), false);
    assert.equal(isPaidLifecycleLapsed('active', undefined, now), false);
    assert.equal(isPaidLifecycleLapsed('active', 'not-a-date', now), false);
    assert.equal(isPaidLifecycleLapsed('active', new Date('not-a-date'), now), false);
  });

  it('non-live statuses are never revived (and terminal statuses are never lapsed-by-predicate)', () => {
    assert.equal(isPaidLifecycleLapsed('expired', new Date('2020-01-01T00:00:00.000Z'), now), false);
    assert.equal(isPaidLifecycleLapsed('canceled', new Date('2020-01-01T00:00:00.000Z'), now), false);
    assert.equal(isPaidLifecycleLapsed('free', new Date('2020-01-01T00:00:00.000Z'), now), false);
    assert.equal(isPaidLifecycleLapsed(null, new Date('2020-01-01T00:00:00.000Z'), now), false);
    assert.equal(isPaidLifecycleLapsed(undefined, new Date('2020-01-01T00:00:00.000Z'), now), false);
  });

  it('accepts ISO strings as well as Dates', () => {
    assert.equal(isPaidLifecycleLapsed('active', '2026-12-07T12:00:00.000Z', now), true);
    assert.equal(isPaidLifecycleLapsed('active', '2026-12-08T00:00:00.000Z', now), false);
  });

  it('the live-status set is pinned to the entitlement matrix', () => {
    assert.deepEqual([...PAID_LIFECYCLE_STATUSES], ['active', 'trialing', 'past_due']);
  });
});
