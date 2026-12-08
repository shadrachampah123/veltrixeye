import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  billingCancellationResultDtoSchema,
  type ProviderSubscriptionState,
} from '@veltrixeye/contracts';
import {
  BILLING_CANCELLATION_AUDIT_ACTION,
  BillingCancellationService,
  BillingPricingSnapshotStore,
  FREE_ENTITLEMENTS,
  createBillingProviderRegistry,
  getEntitlements,
  createUnimplementedBillingProvider,
  createFreeSubscription,
  getBillingState,
  isBillingCancellationError,
  type BillingSubscriptionCancelRequest,
} from '../src/index.js';
import {
  deriveSnapshot, insertEpoch, insertUser, retireActiveEpochs, seedActivatedSubscription,
  startBillingTestDb,
} from './helpers/billing-checkout.js';

/* ==========================================================================
   Billing cancellation (Batch B step 3) — BillingCancellationService against a
   REAL database (embedded PG; no new migration).

   The provider is a canonical-seam stub: it records the ONE disable call it
   receives and answers with the documented scheduling state. Every refusal
   path must leave the database untouched.
   ========================================================================== */

const NOW = new Date('2027-06-01T12:00:00.000Z');
let sequence = 0;

let db: Awaited<ReturnType<typeof startBillingTestDb>>;

before(async () => {
  db = await startBillingTestDb(5507);
}, { timeout: 180_000 });
after(async () => { await db?.stop(); });

interface Fixture {
  userId: string;
  subscriptionId: string;
}

/** A provider-backed row exactly as checkout leaves it, with an optional bound code and period end. */
async function providerBackedRow(options: {
  plan?: 'pro' | 'elite';
  status?: string;
  periodEnd?: Date | null;
  periodStart?: Date | null;
  cancelAtPeriodEnd?: boolean;
  bindCode?: string | null;
} = {}): Promise<Fixture> {
  const cataloguePlan = options.plan ?? 'pro';
  await retireActiveEpochs(db.pool);
  const facts = await insertEpoch(db.pool, { plan: cataloguePlan });
  const snapshot = deriveSnapshot(facts);
  const stored = await new BillingPricingSnapshotStore(db.pool).create(snapshot);
  const user = await insertUser(db.pool, true);
  const { rows } = await db.pool.query(
    `INSERT INTO subscriptions (user_id, plan, status, catalogue_plan, billing_interval, currency,
       provider, provider_plan_id, provider_state, locked_pricing_snapshot_id,
       current_period_start, current_period_end, cancel_at_period_end, provider_subscription_code)
     VALUES ($1,$2,$3,$4,'monthly','USD','paystack',$5,'active',$6,$7,$8,$9,$10)
     RETURNING id`,
    [user.id, cataloguePlan === 'elite' ? 'premium' : 'pro', options.status ?? 'active', cataloguePlan,
      snapshot.providerPlanId, stored.id,
      options.periodStart === undefined ? new Date(Date.UTC(2027, 4, 1)) : options.periodStart,
      options.periodEnd === undefined ? new Date(Date.UTC(2027, 5, 15)) : options.periodEnd,
      options.cancelAtPeriodEnd ?? false,
      options.bindCode === undefined ? `SUB_boundCancel${String(++sequence).padStart(2, '0')}` : options.bindCode],
  );
  return { userId: user.id, subscriptionId: rows[0]!.id as string };
}

function cancellingProvider(answer?: (request: BillingSubscriptionCancelRequest) => ProviderSubscriptionState) {
  const calls: BillingSubscriptionCancelRequest[] = [];
  const defaults = (request: BillingSubscriptionCancelRequest): ProviderSubscriptionState => ({
    provider: 'paystack',
    state: 'unsubscribed',
    providerSubscriptionId: null,
    providerSubscriptionCode: request.providerSubscriptionId,
    providerCustomerId: null,
    providerCustomerCode: null,
    providerPlanId: null,
    providerReference: null,
    cataloguePlan: null,
    interval: null,
    currency: null,
    payment: null,
    currentPeriodStart: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: true,
    cancelAt: null,
    cancelledAt: null,
    cancellationReason: 'user',
    sourceEventIdempotencyKey: null,
    observedAt: NOW.toISOString(),
  });
  const registry = createBillingProviderRegistry();
  registry.register({
    ...createUnimplementedBillingProvider(),
    cancelSubscription: async (request: BillingSubscriptionCancelRequest) => {
      calls.push(request);
      if (answer) return answer(request);
      return defaults(request);
    },
  });
  return { calls, registry, service: new BillingCancellationService({ db: db.pool, providers: registry, now: () => NOW }) };
}

const row = async (id: string): Promise<Record<string, unknown>> =>
  (await db.pool.query('SELECT * FROM subscriptions WHERE id = $1', [id])).rows[0]! as Record<string, unknown>;

describe('BillingCancellationService (db) — stop renewals, preserve paid access', () => {
  it('schedules a non-immediate cancellation: pair persisted once, status and paid window untouched', async () => {
    const fixture = await providerBackedRow({ periodEnd: new Date(Date.UTC(2027, 5, 15)) });
    const { service, calls } = cancellingProvider();
    const result = await service.cancel(fixture.userId);

    assert.equal(calls.length, 1, 'exactly one provider call');
    assert.equal(calls[0]!.immediate, false, 'never immediate');
    assert.equal(calls[0]!.reason, 'user');
    assert.equal(calls[0]!.providerSubscriptionId, 'SUB_boundCancel01');

    const parsed = billingCancellationResultDtoSchema.parse(result);
    assert.equal(parsed.outcome, 'scheduled');
    assert.equal(parsed.accessEndsAt, '2027-06-15T00:00:00.000Z');
    assert.equal(parsed.immediate, false);

    const after = await row(fixture.subscriptionId);
    assert.equal(after.cancel_at_period_end, true);
    assert.equal((after.cancel_at as Date).toISOString(), '2027-06-15T00:00:00.000Z');
    assert.equal(after.cancellation_reason, 'user');
    assert.equal(after.cancelled_at, null, 'access continues; nothing is cancelled yet');
    assert.equal(after.status, 'active', 'paid access is preserved');
    assert.equal(after.plan, 'pro');
    // state_version advanced exactly once for the schedule write.
    assert.equal(Number(after.state_version), 2);

    const { rows: audits } = await db.pool.query<{ metadata: { grantsExecution?: boolean; planChanged?: boolean } }>(
      'SELECT metadata FROM audit_events WHERE action = $1 AND entity_id = $2',
      [BILLING_CANCELLATION_AUDIT_ACTION, fixture.subscriptionId],
    );
    assert.equal(audits.length, 1);
    assert.equal(audits[0]!.metadata.grantsExecution, false);
    assert.equal(audits[0]!.metadata.planChanged, false);
  });

  it('is idempotent: the replay does NOT call the provider and writes nothing', async () => {
    const fixture = await providerBackedRow({ periodEnd: new Date(Date.UTC(2027, 5, 15)) });
    const first = cancellingProvider();
    await first.service.cancel(fixture.userId);
    const before = await row(fixture.subscriptionId);

    const second = cancellingProvider();
    const replay = await second.service.cancel(fixture.userId);

    assert.equal(second.calls.length, 0, 'no provider call on replay');
    assert.equal(replay.outcome, 'already_scheduled');
    assert.equal(replay.accessEndsAt, '2027-06-15T00:00:00.000Z');
    const after = await row(fixture.subscriptionId);
    assert.deepEqual(after, before, 'nothing moved on replay');
  });

  it('keeps paid entitlements usable after scheduling: activation fact grants them, cancel only stops renewals', async () => {
    // Paid access is granted by the durable ACTIVATION fact, never by the
    // schedule: seed a full activation chain with a NOW-relative paid payment
    // (so the derived paid-through period is in the future).
    const user = await insertUser(db.pool, true);
    const commercial = await seedActivatedSubscription(db.pool, user.id, { cataloguePlan: 'pro' });
    await db.pool.query(
      `UPDATE subscriptions SET provider_subscription_code = $2, state_version = state_version + 1 WHERE id = $1`,
      [commercial.subscriptionId, 'SUB_activatedCancel01'],
    );
    const { service } = cancellingProvider();
    const result = await service.cancel(user.id);
    assert.equal(result.outcome, 'scheduled');

    const during = await getBillingState(db.pool, user.id);
    assert.equal(during.subscription.status, 'active');
    assert.equal(during.subscription.cancelAtPeriodEnd, true);
    assert.deepEqual(during.entitlements, getEntitlements('pro', 'active'));
    assert.equal(during.providerStatus.paymentConfirmed, true);
  });

  it('an already-lapsed paid-through period reads as expired (lapse wins at read time)', async () => {
    const lapsed = new Date(Date.now() - 60_000);
    const fixture = await providerBackedRow({ periodEnd: lapsed, periodStart: new Date(Date.now() - 40 * 86_400_000) });
    const { service } = cancellingProvider();
    await service.cancel(fixture.userId);

    const during = await getBillingState(db.pool, fixture.userId);
    assert.equal(during.subscription.status, 'expired');
    assert.deepEqual(during.entitlements, FREE_ENTITLEMENTS);
  });

  it('a free (non-provider-backed) account refuses without any provider call or write', async () => {
    const user = await insertUser(db.pool, true);
    await createFreeSubscription(db.pool, user.id);
    const { service, calls } = cancellingProvider();
    await assert.rejects(service.cancel(user.id), (error: unknown) => {
      assert.ok(isBillingCancellationError(error));
      assert.equal((error as { reason: string }).reason, 'subscription_not_found');
      return true;
    });
    assert.equal(calls.length, 0);
  });

  it('a terminal subscription refuses with not_cancellable and calls nothing', async () => {
    const fixture = await providerBackedRow({ status: 'expired' });
    const { service, calls } = cancellingProvider();
    await assert.rejects(service.cancel(fixture.userId), (error: unknown) => {
      assert.ok(isBillingCancellationError(error));
      assert.equal((error as { reason: string }).reason, 'not_cancellable');
      return true;
    });
    assert.equal(calls.length, 0);
  });

  it('a row missing the provider subscription identity refuses typed — the provider is not called blind', async () => {
    const fixture = await providerBackedRow({ bindCode: null });
    const { service, calls } = cancellingProvider();
    await assert.rejects(service.cancel(fixture.userId), (error: unknown) => {
      assert.ok(isBillingCancellationError(error));
      assert.equal((error as { reason: string }).reason, 'subscription_identity_missing');
      return true;
    });
    assert.equal(calls.length, 0);
    const after = await row(fixture.subscriptionId);
    assert.equal(after.cancel_at_period_end, false, 'nothing was scheduled');
  });

  it('a provider refusal writes nothing locally and reports provider_unavailable', async () => {
    const fixture = await providerBackedRow({ periodEnd: new Date(Date.UTC(2027, 5, 15)) });
    const { service, calls } = cancellingProvider(() => {
      throw new Error('provider 502');
    });
    await assert.rejects(service.cancel(fixture.userId), (error: unknown) => {
      assert.ok(isBillingCancellationError(error));
      assert.equal((error as { reason: string }).reason, 'provider_unavailable');
      return true;
    });
    assert.equal(calls.length, 1);
    const after = await row(fixture.subscriptionId);
    assert.equal(after.cancel_at_period_end, false, 'nothing was scheduled');
    assert.equal(after.status, 'active');
    const { rows: audits } = await db.pool.query(
      'SELECT 1 FROM audit_events WHERE action = $1 AND entity_id = $2',
      [BILLING_CANCELLATION_AUDIT_ACTION, fixture.subscriptionId],
    );
    assert.equal(audits.length, 0, 'no audit for a refused cancellation');
  });
});
