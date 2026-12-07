import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  PAID_THROUGH_INTERVAL_MONTHS,
  derivePaidThroughPeriodEnd,
  isPeriodLapsed,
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
