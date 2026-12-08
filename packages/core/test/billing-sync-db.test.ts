import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  BILLING_LIFECYCLE_STATES,
  BILLING_PROVIDER,
  SUBSCRIPTION_STATUS_FOR_PROVIDER_STATE,
  projectBillingPortalSummary,
  subscriptionSyncResultSchema,
  type BillingEventType,
  type BillingLifecycleState,
  type NormalizedBillingEvent,
  type ProviderSubscriptionState,
} from '@veltrixeye/contracts';
import {
  BILLING_CANCELLATION_AUDIT_ACTION,
  BILLING_SYNC_REASONS,
  BillingPricingSnapshotStore,
  BillingProviderEventStore,
  BillingSubscriptionSyncService,
  BillingWebhookReceiver,
  FREE_ENTITLEMENTS,
  billingCheckoutReference,
  billingEventIdempotencyKey,
  billingEventPayloadHash,
  billingSyncVerificationKey,
  createBillingProviderRegistry,
  createFreeSubscription,
  createUnimplementedBillingProvider,
  getBillingState,
  isBillingSubscriptionSyncError,
  readBillingPortalFacts,
  type BillingProviderRawEvent,
  type BillingSubscriptionQuery,
  type BillingSubscriptionVerifyRequest,
} from '../src/index.js';
import {
  deriveSnapshot, insertEpoch, insertUser, retireActiveEpochs, startBillingTestDb,
} from './helpers/billing-checkout.js';

/* ==========================================================================
   Later-billing-PR #7 — BillingSubscriptionSyncService against a REAL
   database (embedded PG, migrations 0001–0032; no new migration).

   The provider is a stub behind the canonical seam, so every canonical
   lifecycle state can be exercised. The transaction-verify fallback still
   reports `unknown`; when a locally bound provider subscription id/code is
   available, Part 3 exercises the subscription-read path separately.
   ========================================================================== */

const SECRET = 'sk_test_0123456789abcdef0123456789abcdef01234567';
const NOW = new Date('2027-06-01T12:00:00.000Z');

/** The columns synchronization is allowed to move — nothing else. */
const SYNC_WRITABLE_COLUMNS = new Set([
  'status', 'provider_state', 'sync_state', 'sync_required', 'last_sync_source',
  'last_synced_at', 'last_event_idempotency_key', 'provider_subscription_id', 'state_version', 'updated_at',
  // Written ONLY by the will-not-renew path, once per row (never by replays).
  'cancel_at_period_end', 'cancel_at', 'cancellation_reason',
]);

let db: Awaited<ReturnType<typeof startBillingTestDb>>;

before(async () => {
  db = await startBillingTestDb(5497);
}, { timeout: 180_000 });
after(async () => { await db?.stop(); });
beforeEach(async () => {
  // 0031 refuses to delete unprocessed rows; test hygiene only.
  await db.pool.query(
    `UPDATE billing_provider_events SET status = 'ignored', processed_at = now() WHERE status = 'received'`,
  );
  await db.pool.query('DELETE FROM billing_provider_events');
});

interface Fixture {
  userId: string;
  subscriptionId: string;
  reference: string;
  customerCode: string;
}

/** A provider-backed subscription exactly as checkout leaves it (status active, provider_state pending). */
async function providerBacked(options: { plan?: 'pro' | 'elite'; status?: string; currentPeriodEnd?: Date | null } = {}): Promise<Fixture> {
  const cataloguePlan = options.plan ?? 'pro';
  // One active epoch per plan (0032): retire the previous test's epoch first.
  // Existing locks are immutable, so earlier fixtures are unaffected.
  await retireActiveEpochs(db.pool);
  const facts = await insertEpoch(db.pool, { plan: cataloguePlan });
  const snapshot = deriveSnapshot(facts);
  const stored = await new BillingPricingSnapshotStore(db.pool).create(snapshot);
  const user = await insertUser(db.pool, true);
  const { rows } = await db.pool.query(
    `INSERT INTO subscriptions (user_id, plan, status, catalogue_plan, billing_interval, currency,
       provider, provider_plan_id, provider_state, locked_pricing_snapshot_id,
       current_period_start, current_period_end)
     VALUES ($1, $2, $3, $4, 'monthly', 'USD', 'paystack', $5, 'pending', $6, $7, $8)
     RETURNING id`,
    [user.id, cataloguePlan === 'elite' ? 'premium' : 'pro', options.status ?? 'active', cataloguePlan,
      snapshot.providerPlanId, stored.id,
      options.currentPeriodEnd === undefined || options.currentPeriodEnd === null ? null : new Date(Date.UTC(2000, 0, 1)),
      options.currentPeriodEnd === undefined ? null : options.currentPeriodEnd],
  );
  const customer = await db.pool.query(
    'SELECT provider_customer_code FROM billing_customers WHERE user_id = $1', [user.id],
  );
  return {
    userId: user.id,
    subscriptionId: rows[0]!.id as string,
    reference: billingCheckoutReference(user.id, stored.idempotencyKey),
    customerCode: customer.rows[0]!.provider_customer_code as string,
  };
}

function observed(overrides: Partial<ProviderSubscriptionState> = {}): ProviderSubscriptionState {
  return {
    provider: 'paystack',
    state: 'unknown',
    providerSubscriptionId: null,
    providerSubscriptionCode: null,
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
    cancelAtPeriodEnd: false,
    cancelAt: null,
    cancelledAt: null,
    cancellationReason: null,
    sourceEventIdempotencyKey: null,
    observedAt: NOW.toISOString(),
    ...overrides,
  };
}

async function bindSubscriptionCode(fixture: Fixture, code = 'SUB_bound00001'): Promise<void> {
  await db.pool.query(
    `UPDATE subscriptions SET provider_subscription_code = $2, state_version = state_version + 1 WHERE id = $1`,
    [fixture.subscriptionId, code],
  );
}

function serviceWith(
  verify: (request: BillingSubscriptionVerifyRequest) => Promise<ProviderSubscriptionState>,
  extras: { normalizeEvent?: (request: BillingProviderRawEvent) => Promise<NormalizedBillingEvent> } = {},
) {
  const calls: BillingSubscriptionVerifyRequest[] = [];
  const registry = createBillingProviderRegistry();
  registry.register({
    ...createUnimplementedBillingProvider(),
    verifySubscription: async (request: BillingSubscriptionVerifyRequest) => {
      calls.push(request);
      return verify(request);
    },
    ...extras,
  });
  return {
    calls,
    registry,
    service: new BillingSubscriptionSyncService({ db: db.pool, providers: registry, now: () => NOW }),
  };
}

function serviceWithSubscriptionRead(
  read: (query: BillingSubscriptionQuery) => Promise<ProviderSubscriptionState | null>,
) {
  const calls: BillingSubscriptionQuery[] = [];
  const registry = createBillingProviderRegistry();
  registry.register({
    ...createUnimplementedBillingProvider(),
    findSubscription: async (query: BillingSubscriptionQuery) => {
      calls.push(query);
      return read(query);
    },
  });
  return {
    calls,
    registry,
    service: new BillingSubscriptionSyncService({ db: db.pool, providers: registry, now: () => NOW }),
  };
}

const reporting = (fixture: Fixture, state: BillingLifecycleState, overrides: Partial<ProviderSubscriptionState> = {}) =>
  async () => observed({ state, providerReference: fixture.reference, providerCustomerCode: fixture.customerCode, ...overrides });

async function subscriptionRow(id: string): Promise<Record<string, unknown>> {
  const { rows } = await db.pool.query('SELECT * FROM subscriptions WHERE id = $1', [id]);
  return rows[0] as Record<string, unknown>;
}

function changedColumns(before: Record<string, unknown>, afterRow: Record<string, unknown>): string[] {
  return Object.keys(before).filter(
    (key) => JSON.stringify(before[key]) !== JSON.stringify(afterRow[key]),
  );
}

async function recordEvent(
  fixture: Pick<Fixture, 'subscriptionId' | 'userId'> | null,
  eventType: BillingEventType,
  options: { failureReason?: string | null; seed?: string } = {},
) {
  const payloadHash = billingEventPayloadHash({ event: eventType, seed: options.seed ?? randomUUID() });
  const identity = {
    provider: BILLING_PROVIDER, providerEventId: null, eventType, occurredAt: null, payloadHash,
  };
  const idempotencyKey = billingEventIdempotencyKey(identity);
  await new BillingProviderEventStore(db.pool).record({
    ...identity,
    idempotencyKey,
    subscriptionId: fixture?.subscriptionId ?? null,
    userId: fixture?.userId ?? null,
    providerCustomerId: null,
    providerSubscriptionId: null,
    providerReference: null,
    failureReason: options.failureReason ?? null,
    receivedAt: new Date(NOW.getTime() - 60_000).toISOString(),
  });
  return idempotencyKey;
}

async function ledger(idempotencyKey: string) {
  const { rows } = await db.pool.query(
    `SELECT status, processed_at, failure_reason FROM billing_provider_events WHERE idempotency_key = $1`,
    [idempotencyKey],
  );
  return rows[0] as { status: string; processed_at: Date | null; failure_reason: string | null };
}

/* -------------------------------------------------------------------------- */

describe('PR #7 (db) — every canonical state goes through the ONE mapping', () => {
  const expectations: Record<BillingLifecycleState, { outcome: string; status: string; syncState: string; syncRequired: boolean; review: boolean }> = {
    active: { outcome: 'unchanged', status: 'active', syncState: 'synced', syncRequired: false, review: false },
    trialing: { outcome: 'updated', status: 'trialing', syncState: 'synced', syncRequired: false, review: false },
    past_due: { outcome: 'updated', status: 'past_due', syncState: 'synced', syncRequired: false, review: false },
    // Will-not-renew signals NEVER move the status (the paid period keeps its
    // entitlement); they persist the schedule instead. See the dedicated test.
    cancelled: { outcome: 'updated', status: 'active', syncState: 'synced', syncRequired: false, review: false },
    unsubscribed: { outcome: 'updated', status: 'active', syncState: 'synced', syncRequired: false, review: false },
    expired: { outcome: 'updated', status: 'expired', syncState: 'synced', syncRequired: false, review: false },
    unprovisioned: { outcome: 'ignored', status: 'active', syncState: 'pending', syncRequired: false, review: false },
    pending: { outcome: 'requires_manual_review', status: 'active', syncState: 'conflict', syncRequired: true, review: true },
    unknown: { outcome: 'requires_manual_review', status: 'active', syncState: 'conflict', syncRequired: true, review: true },
  };

  it('covers the whole canonical vocabulary', () => {
    assert.deepEqual(Object.keys(expectations).sort(), [...BILLING_LIFECYCLE_STATES].sort());
  });

  for (const state of BILLING_LIFECYCLE_STATES) {
    it(`${state} → ${expectations[state].outcome} (status ${expectations[state].status})`, async () => {
      const fixture = await providerBacked();
      const before = await subscriptionRow(fixture.subscriptionId);
      const { service, calls } = serviceWith(reporting(fixture, state));
      const result = await service.synchronize(fixture.userId);
      const expected = expectations[state];

      assert.deepEqual(subscriptionSyncResultSchema.parse(result), result, 'canonical result');
      assert.equal(result.outcome, expected.outcome);
      assert.equal(result.requiresManualReview, expected.review);
      assert.equal(result.providerState, state);
      assert.equal(result.fromStatus, 'active');
      if (state === 'cancelled' || state === 'unsubscribed') {
        assert.equal(result.toStatus, 'active', 'scheduling keeps the authoritative status');
      } else {
        assert.equal(result.toStatus, SUBSCRIPTION_STATUS_FOR_PROVIDER_STATE[state]);
      }
      assert.equal(result.planChanged, false);
      assert.equal(result.entitlementsChanged, false);
      assert.equal(result.grantsExecution, false);
      assert.equal(result.stateVersion, 2);
      assert.equal(calls.length, 1);

      const afterRow = await subscriptionRow(fixture.subscriptionId);
      assert.equal(afterRow.status, expected.status);
      assert.equal(afterRow.provider_state, state);
      assert.equal(afterRow.sync_state, expected.syncState);
      assert.equal(afterRow.sync_required, expected.syncRequired);
      assert.equal(afterRow.last_sync_source, 'verification');
      assert.equal((afterRow.last_synced_at as Date).toISOString(), NOW.toISOString());
      assert.equal(afterRow.state_version, 2);

      // `plan` and every commercial/lock/period/cancellation column are byte-identical.
      for (const column of changedColumns(before, afterRow)) {
        assert.ok(SYNC_WRITABLE_COLUMNS.has(column), `synchronization must not write ${column}`);
      }
      const scheduling = state === 'cancelled' || state === 'unsubscribed';
      for (const column of ['plan', 'catalogue_plan', 'billing_interval', 'locked_pricing_snapshot_id',
        'provider_plan_id', 'current_period_start', 'current_period_end', 'cancelled_at',
        scheduling ? 'provider_subscription_id' : 'cancel_at',
        'provider_reference', 'provider_customer_id', 'provider_subscription_code']) {
        assert.deepEqual(afterRow[column], before[column], `${column} unchanged`);
      }
      if (scheduling) {
        // Batch B (M1): provider-initiated scheduling records provider provenance.
        assert.equal(afterRow.cancellation_reason, 'provider');
      } else {
        assert.equal(afterRow.cancellation_reason, before.cancellation_reason);
      }
      if (!scheduling) {
        for (const column of ['cancel_at', 'cancel_at_period_end']) {
          assert.deepEqual(afterRow[column], before[column], `${column} unchanged`);
        }
        assert.deepEqual(afterRow.provider_subscription_id, before.provider_subscription_id,
          'provider_subscription_id unchanged');
      } else {
        assert.equal(afterRow.cancel_at_period_end, true, 'will-not-renew records the schedule');
        assert.equal(afterRow.cancel_at, before.current_period_end,
          'cancel_at falls back to the stored period end when unset (null here)');
      }
    });
  }

  it('an elite (premium) subscription keeps its plan byte-identical through an update', async () => {
    const fixture = await providerBacked({ plan: 'elite' });
    const before = await subscriptionRow(fixture.subscriptionId);
    const { service } = serviceWith(reporting(fixture, 'expired'));
    const result = await service.synchronize(fixture.userId);
    assert.equal(result.outcome, 'updated');
    const afterRow = await subscriptionRow(fixture.subscriptionId);
    assert.equal(afterRow.plan, 'premium');
    assert.equal(afterRow.catalogue_plan, 'elite');
    assert.equal(afterRow.plan, before.plan);
    assert.equal(afterRow.status, 'expired');
  });
});

describe('Batch B (db) — will-not-renew records the schedule, never the lapse', () => {
  it('with a stored period end, cancel_at falls back to it and the status is untouched', async () => {
    const paidThrough = new Date(NOW.getTime() + 30 * 86_400_000);
    const fixture = await providerBacked({ currentPeriodEnd: paidThrough });
    const before = await subscriptionRow(fixture.subscriptionId);
    const { service } = serviceWith(reporting(fixture, 'unsubscribed'));
    const result = await service.synchronize(fixture.userId);

    assert.equal(result.outcome, 'updated');
    assert.equal(result.toStatus, 'active');
    const afterRow = await subscriptionRow(fixture.subscriptionId);
    assert.equal(afterRow.status, 'active', 'paid access is preserved');
    assert.equal(afterRow.cancel_at_period_end, true);
    assert.equal((afterRow.cancel_at as Date).toISOString(), paidThrough.toISOString());
    assert.equal(afterRow.cancelled_at, null);
    assert.equal(afterRow.state_version, Number(before.state_version) + 1);

    // Re-synchronization is a fixed point: the schedule stays, nothing drifts.
    const { service: second } = serviceWith(reporting(fixture, 'unsubscribed'));
    const replay = await second.synchronize(fixture.userId);
    assert.equal(replay.outcome, 'unchanged');
    const after2 = await subscriptionRow(fixture.subscriptionId);
    assert.equal(after2.cancel_at_period_end, true);
    assert.equal((after2.cancel_at as Date).toISOString(), paidThrough.toISOString());
    assert.equal(after2.status, 'active');
    assert.equal(after2.state_version, Number(afterRow.state_version) + 1);
  });

  it('a paid-through period that has lapsed reads as expired with stamped cancellation facts', async () => {
    const paidThrough = new Date(Date.now() - 60_000); // genuinely in the past on the real clock
    const fixture = await providerBacked({ currentPeriodEnd: paidThrough });
    const state = await getBillingState(db.pool, fixture.userId);
    assert.equal(state.subscription.status, 'expired');
    assert.deepEqual(state.entitlements, FREE_ENTITLEMENTS);
    const afterRow = await subscriptionRow(fixture.subscriptionId);
    assert.equal(afterRow.status, 'expired');
    assert.ok(afterRow.cancelled_at !== null, 'the paid-through lapse stamps cancelled_at');
    assert.equal(afterRow.cancellation_reason, 'expired');
  });
});

describe('PR #7 (db) — verification request', () => {
  it('verifies OUR derived checkout reference with a deterministic key and no subscription id', async () => {
    const fixture = await providerBacked();
    const { service, calls } = serviceWith(reporting(fixture, 'unknown'));
    await service.synchronize(fixture.userId);
    assert.equal(calls.length, 1);
    const request = calls[0]!;
    assert.equal(request.provider, 'paystack');
    assert.equal(request.userId, fixture.userId);
    assert.equal(request.providerReference, fixture.reference);
    assert.equal(request.providerSubscriptionId, undefined);
    assert.equal(request.idempotencyKey, billingSyncVerificationKey(fixture.subscriptionId, 1));
    assert.equal(request.requestedAt, NOW.toISOString());
  });
});

describe('Part 3 (db) — a bound provider code drives the exact subscription read', () => {
  it('prefers the bound code, applies provider lifecycle state and binds the read provider id', async () => {
    const fixture = await providerBacked();
    const code = 'SUB_part300001';
    await bindSubscriptionCode(fixture, code);
    const before = await subscriptionRow(fixture.subscriptionId);
    const { service, calls } = serviceWithSubscriptionRead(async () => observed({
      state: 'cancelled',
      providerSubscriptionId: '292646',
      providerSubscriptionCode: code,
      providerCustomerCode: fixture.customerCode,
    }));

    const result = await service.synchronize(fixture.userId);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      provider: 'paystack', userId: fixture.userId, providerSubscriptionId: code,
    });
    assert.equal(result.outcome, 'updated');
    assert.equal(result.providerState, 'cancelled');
    assert.equal(result.toStatus, 'active');

    const afterRow = await subscriptionRow(fixture.subscriptionId);
    assert.equal(afterRow.provider_subscription_id, '292646');
    assert.equal(afterRow.provider_subscription_code, code);
    assert.equal(afterRow.status, 'active');
    assert.equal(afterRow.cancel_at_period_end, true);
    assert.equal(afterRow.cancel_at, before.current_period_end,
      'cancel_at falls back to the stored period end (null here)');
    assert.equal(afterRow.cancelled_at, null, 'cancelled_at is stamped only when the paid period lapses');
    assert.equal(afterRow.state_version, Number(before.state_version) + 1);

    // Batch B (M1): the provider-initiated scheduling is audited exactly once,
    // on the same transaction, with provider provenance.
    const { rows: audits } = await db.pool.query<{ metadata: Record<string, unknown> }>(
      'SELECT metadata FROM audit_events WHERE action = $1 AND entity_id = $2',
      [BILLING_CANCELLATION_AUDIT_ACTION, fixture.subscriptionId],
    );
    assert.equal(audits.length, 1, 'exactly one scheduling audit event');
    assert.equal(audits[0]!.metadata.reason, 'provider');
    assert.equal(audits[0]!.metadata.source, 'synchronization');
    assert.equal(audits[0]!.metadata.grantsExecution, false);
    assert.equal(audits[0]!.metadata.immediate, false);

    // Existing portal projection consumes only its current summary facts: a
    // will-not-renew schedule exposes the SCHEDULE (cancel_at_period_end) and
    // nothing provider-shaped, and never becomes an activation/receipt claim.
    const portal = projectBillingPortalSummary(await readBillingPortalFacts(db.pool, fixture.userId));
    assert.equal(portal.state, 'awaiting_verification');
    // The portal contract REQUIRES the commercial plan it states for any state
    // that carries a subscription; nothing more is exposed.
    assert.deepEqual(portal.plan, { cataloguePlan: 'pro', interval: 'monthly' });
    assert.equal(portal.periodEnd, null);
    assert.equal(portal.cancelAtPeriodEnd, true);
    assert.equal('providerState' in portal, false);
    assert.equal('providerSubscriptionId' in portal, false);

    for (const column of changedColumns(before, afterRow)) {
      assert.ok(SYNC_WRITABLE_COLUMNS.has(column), `synchronization must not write ${column}`);
    }
    for (const column of ['plan', 'catalogue_plan', 'billing_interval', 'locked_pricing_snapshot_id',
      'provider_plan_id', 'current_period_start', 'current_period_end', 'cancelled_at',
      'provider_reference', 'provider_customer_id',
      'provider_subscription_code']) {
      assert.deepEqual(afterRow[column], before[column], `${column} unchanged`);
    }
    // Batch B (M1): the will-not-renew scheduling path records PROVIDER
    // provenance exactly once — never the user reason, and a replay leaves it
    // untouched.
    assert.equal(afterRow.cancellation_reason, 'provider');
  });

  it('a replayed will-not-renew observation writes nothing further and audits nothing further', async () => {
    const fixture = await providerBacked();
    const code = 'SUB_replay300001';
    await bindSubscriptionCode(fixture, code);
    const { service } = serviceWithSubscriptionRead(async () => observed({
      state: 'cancelled',
      providerSubscriptionId: '292647',
      providerSubscriptionCode: code,
      providerCustomerCode: fixture.customerCode,
    }));

    const first = await service.synchronize(fixture.userId);
    assert.equal(first.outcome, 'updated');
    const afterFirst = await subscriptionRow(fixture.subscriptionId);

    const { rows: auditsAfterFirst } = await db.pool.query(
      'SELECT 1 FROM audit_events WHERE action = $1 AND entity_id = $2',
      [BILLING_CANCELLATION_AUDIT_ACTION, fixture.subscriptionId],
    );
    assert.equal(auditsAfterFirst.length, 1);

    const replay = await service.synchronize(fixture.userId);
    assert.equal(replay.outcome, 'unchanged', 'the will-not-renew fixed point holds');
    const afterReplay = await subscriptionRow(fixture.subscriptionId);
    // The replay is a fixed point on every durable fact (only the bookkeeping
    // version/sync timestamps advance, exactly as the canonical replay test shows).
    assert.equal(afterReplay.cancel_at_period_end, true);
    assert.deepEqual(afterReplay.cancel_at, afterFirst.cancel_at);
    assert.equal(afterReplay.cancellation_reason, 'provider');
    assert.equal(afterReplay.cancelled_at, afterFirst.cancelled_at);
    assert.equal(afterReplay.status, 'active');
    assert.equal(afterReplay.current_period_end, afterFirst.current_period_end);

    const { rows: auditsAfterReplay } = await db.pool.query(
      'SELECT 1 FROM audit_events WHERE action = $1 AND entity_id = $2',
      [BILLING_CANCELLATION_AUDIT_ACTION, fixture.subscriptionId],
    );
    assert.equal(auditsAfterReplay.length, 1, 'no second audit event');
  });

  it('refuses to bind an id already owned by another subscription and records a conflict', async () => {
    const fixture = await providerBacked();
    const other = await providerBacked();
    const code = 'SUB_part300002';
    await bindSubscriptionCode(fixture, code);
    await bindSubscriptionCode(other, 'SUB_part300003');
    await db.pool.query(
      `UPDATE subscriptions SET provider_subscription_id = $2, state_version = state_version + 1 WHERE id = $1`,
      [other.subscriptionId, '555999'],
    );
    const before = await subscriptionRow(fixture.subscriptionId);
    const { service } = serviceWithSubscriptionRead(async () => observed({
      state: 'active',
      providerSubscriptionId: '555999',
      providerSubscriptionCode: code,
      providerCustomerCode: fixture.customerCode,
    }));

    const result = await service.synchronize(fixture.userId);
    assert.equal(result.outcome, 'conflict');
    assert.equal(result.requiresManualReview, true);
    assert.equal(result.reason, BILLING_SYNC_REASONS.identityConflict);
    const afterRow = await subscriptionRow(fixture.subscriptionId);
    assert.equal(afterRow.provider_subscription_id, null);
    assert.equal(afterRow.provider_subscription_code, code);
    assert.equal(afterRow.status, before.status);
    assert.equal(afterRow.provider_state, before.provider_state);
    assert.equal(afterRow.sync_state, 'conflict');
    assert.equal(afterRow.sync_required, true);
  });

  it('a null exact-subscription read is unavailable and writes neither row nor ledger', async () => {
    const fixture = await providerBacked();
    await bindSubscriptionCode(fixture, 'SUB_part300004');
    const before = await subscriptionRow(fixture.subscriptionId);
    const { service } = serviceWithSubscriptionRead(async () => null);
    await assert.rejects(
      service.synchronize(fixture.userId),
      (error: unknown) => isBillingSubscriptionSyncError(error) && error.reason === 'verification_unavailable',
    );
    assert.deepEqual(await subscriptionRow(fixture.subscriptionId), before);
  });
});

describe('PR #7 (db) — ledger received → processed / ignored / failed', () => {
  it('an applied sync processes bound events, ignores bound unrecognized ones, leaves others alone', async () => {
    const fixture = await providerBacked();
    const other = await providerBacked();
    const paid = await recordEvent(fixture, 'payment.succeeded');
    const unrecognized = await recordEvent(fixture, 'unrecognized', { failureReason: 'refused delivery kept as evidence' });
    const invoice = await recordEvent(fixture, 'invoice.processed');
    const foreign = await recordEvent(other, 'payment.succeeded');
    const unbound = await recordEvent(null, 'payment.succeeded');

    const { service } = serviceWith(reporting(fixture, 'active'));
    const result = await service.synchronize(fixture.userId);
    assert.equal(result.outcome, 'unchanged');
    assert.deepEqual([...result.appliedEventIdempotencyKeys].sort(), [paid, invoice].sort());

    for (const key of [paid, invoice]) {
      const row = await ledger(key);
      assert.equal(row.status, 'processed');
      assert.equal(row.processed_at?.toISOString(), NOW.toISOString());
      assert.equal(row.failure_reason, null);
    }
    const ignored = await ledger(unrecognized);
    assert.equal(ignored.status, 'ignored');
    assert.equal(ignored.failure_reason, 'refused delivery kept as evidence', 'an existing reason is kept');
    assert.equal((await ledger(foreign)).status, 'received', "another subscription's events are untouched");
    assert.equal((await ledger(unbound)).status, 'received', 'unbound events are untouched');

    const row = await subscriptionRow(fixture.subscriptionId);
    assert.ok([paid, invoice].includes(row.last_event_idempotency_key as string));
  });

  it('a review outcome ignores bound events with the review reason and applies nothing', async () => {
    const fixture = await providerBacked();
    const paid = await recordEvent(fixture, 'payment.succeeded');
    const { service } = serviceWith(reporting(fixture, 'unknown'));
    const result = await service.synchronize(fixture.userId);
    assert.equal(result.outcome, 'requires_manual_review');
    assert.deepEqual(result.appliedEventIdempotencyKeys, []);
    assert.equal(result.reason, BILLING_SYNC_REASONS.reviewRequired);
    const row = await ledger(paid);
    assert.equal(row.status, 'ignored');
    assert.equal(row.failure_reason, BILLING_SYNC_REASONS.reviewRequired);
    assert.equal((await subscriptionRow(fixture.subscriptionId)).last_event_idempotency_key, null);
  });

  it('an identity conflict fails bound events and moves neither status nor provider_state', async () => {
    for (const overrides of [
      { providerCustomerCode: 'CUS_someoneelse' },
      { providerReference: 've-chk-not-ours' },
      { providerSubscriptionId: null, provider: 'paystack' as const, providerCustomerId: null, providerCustomerCode: 'CUS_mismatch' },
    ]) {
      const fixture = await providerBacked();
      const paid = await recordEvent(fixture, 'payment.succeeded');
      const before = await subscriptionRow(fixture.subscriptionId);
      const { service } = serviceWith(reporting(fixture, 'cancelled', overrides));
      const result = await service.synchronize(fixture.userId);
      assert.equal(result.outcome, 'conflict');
      assert.equal(result.requiresManualReview, true);
      assert.equal(result.toStatus, null);
      assert.equal(result.providerState, null);
      assert.equal(result.reason, BILLING_SYNC_REASONS.identityConflict);
      const afterRow = await subscriptionRow(fixture.subscriptionId);
      assert.equal(afterRow.status, before.status);
      assert.equal(afterRow.provider_state, before.provider_state);
      assert.equal(afterRow.sync_state, 'conflict');
      assert.equal(afterRow.sync_required, true);
      const row = await ledger(paid);
      assert.equal(row.status, 'failed');
      assert.equal(row.failure_reason, BILLING_SYNC_REASONS.identityConflict);
    }
  });
});

describe('PR #7 (db) — idempotent replay and optimistic concurrency', () => {
  it('replaying the same verified state changes no status, plan or ledger row again', async () => {
    const fixture = await providerBacked();
    const paid = await recordEvent(fixture, 'payment.succeeded');
    const { service } = serviceWith(reporting(fixture, 'cancelled'));
    const first = await service.synchronize(fixture.userId);
    assert.equal(first.outcome, 'updated');
    assert.deepEqual(first.appliedEventIdempotencyKeys, [paid]);
    const afterFirst = await subscriptionRow(fixture.subscriptionId);
    const ledgerAfterFirst = await ledger(paid);

    const second = await service.synchronize(fixture.userId);
    assert.equal(second.outcome, 'unchanged');
    assert.equal(second.fromStatus, 'active');
    assert.equal(second.toStatus, 'active');
    assert.deepEqual(second.appliedEventIdempotencyKeys, []);
    assert.equal(second.stateVersion, first.stateVersion + 1);
    const afterSecond = await subscriptionRow(fixture.subscriptionId);
    assert.equal(afterSecond.status, 'active', 'scheduling never moves the authoritative status');
    assert.equal(afterSecond.cancel_at_period_end, true, 'the recorded schedule is kept');
    assert.equal(afterSecond.cancel_at, afterFirst.cancel_at, 'the schedule is not rewritten on replay');
    assert.equal(afterSecond.plan, afterFirst.plan);
    assert.equal(afterSecond.last_event_idempotency_key, paid, 'the last applied key is kept');
    assert.deepEqual(await ledger(paid), ledgerAfterFirst, 'a settled row is never re-settled');
  });

  it('a writer that lands during verification wins: the stale sync applies nothing', async () => {
    const fixture = await providerBacked();
    const paid = await recordEvent(fixture, 'payment.succeeded');
    const { service } = serviceWith(async () => {
      // A concurrent writer bumps the version while the provider is being read.
      await db.pool.query('UPDATE subscriptions SET state_version = state_version + 1 WHERE id = $1', [fixture.subscriptionId]);
      return observed({ state: 'expired', providerReference: fixture.reference });
    });
    const before = await subscriptionRow(fixture.subscriptionId);
    const result = await service.synchronize(fixture.userId);
    assert.equal(result.outcome, 'conflict');
    assert.equal(result.requiresManualReview, true);
    assert.equal(result.reason, BILLING_SYNC_REASONS.staleVersion);
    assert.equal(result.stateVersion, 2, 'reports the winning version');
    const afterRow = await subscriptionRow(fixture.subscriptionId);
    assert.equal(afterRow.status, before.status);
    assert.equal(afterRow.provider_state, before.provider_state);
    assert.equal(afterRow.sync_state, 'never_synced');
    assert.equal(afterRow.last_synced_at, null);
    assert.equal((await ledger(paid)).status, 'received', 'the loser settles nothing');
  });

  it('the database refuses a stale (decreasing) version outright', async () => {
    const fixture = await providerBacked();
    await db.pool.query('UPDATE subscriptions SET state_version = 5 WHERE id = $1', [fixture.subscriptionId]);
    await assert.rejects(
      () => db.pool.query('UPDATE subscriptions SET state_version = 4 WHERE id = $1', [fixture.subscriptionId]),
      /state_version cannot decrease/,
    );
  });
});

describe('PR #7 (db) — refusals write nothing', () => {
  it('a verification failure throws verification_unavailable; row and ledger untouched', async () => {
    const fixture = await providerBacked();
    const paid = await recordEvent(fixture, 'payment.succeeded');
    const before = await subscriptionRow(fixture.subscriptionId);
    for (const verify of [
      async () => { throw new Error('provider unreachable'); },
      async () => ({ not: 'canonical' }) as unknown as ProviderSubscriptionState,
      async () => ({ ...observed(), extra: 'provider-shaped field' }) as unknown as ProviderSubscriptionState,
    ]) {
      const { service } = serviceWith(verify);
      await assert.rejects(
        () => service.synchronize(fixture.userId),
        (error: unknown) => isBillingSubscriptionSyncError(error) && error.reason === 'verification_unavailable',
      );
    }
    assert.deepEqual(await subscriptionRow(fixture.subscriptionId), before);
    assert.equal((await ledger(paid)).status, 'received');
  });

  it('no registered provider refuses with provider_not_registered before any read', async () => {
    const fixture = await providerBacked();
    const before = await subscriptionRow(fixture.subscriptionId);
    const service = new BillingSubscriptionSyncService({
      db: db.pool, providers: createBillingProviderRegistry(), now: () => NOW,
    });
    await assert.rejects(
      () => service.synchronize(fixture.userId),
      (error: unknown) => isBillingSubscriptionSyncError(error) && error.reason === 'provider_not_registered',
    );
    assert.deepEqual(await subscriptionRow(fixture.subscriptionId), before);
  });

  it('a user without a provider-backed row is ignored with no provider call and no write', async () => {
    const free = await insertUser(db.pool, false);
    await createFreeSubscription(db.pool, free.id);
    const { rows: beforeRows } = await db.pool.query('SELECT * FROM subscriptions WHERE user_id = $1', [free.id]);
    const nobody = await insertUser(db.pool, false);
    const { service, calls } = serviceWith(async () => observed({ state: 'active' }));
    for (const userId of [free.id, nobody.id]) {
      const result = await service.synchronize(userId);
      assert.equal(result.outcome, 'ignored');
      assert.equal(result.subscriptionId, null);
      assert.equal(result.requiresManualReview, false);
      assert.equal(result.reason, BILLING_SYNC_REASONS.noProviderSubscription);
    }
    assert.equal(calls.length, 0);
    const { rows: afterRows } = await db.pool.query('SELECT * FROM subscriptions WHERE user_id = $1', [free.id]);
    assert.deepEqual(afterRows, beforeRows);
  });

  it('a provider-backed row without a price lock needs review and is never verified', async () => {
    const user = await insertUser(db.pool, true);
    await db.pool.query(
      `INSERT INTO subscriptions (user_id, plan, status, currency, provider, provider_state)
       VALUES ($1, 'pro', 'active', 'USD', 'paystack', 'pending')`, [user.id],
    );
    const { rows: beforeRows } = await db.pool.query('SELECT * FROM subscriptions WHERE user_id = $1', [user.id]);
    const { service, calls } = serviceWith(async () => observed({ state: 'active' }));
    const result = await service.synchronize(user.id);
    assert.equal(result.outcome, 'requires_manual_review');
    assert.equal(result.reason, BILLING_SYNC_REASONS.noPricingLock);
    assert.equal(calls.length, 0);
    const { rows: afterRows } = await db.pool.query('SELECT * FROM subscriptions WHERE user_id = $1', [user.id]);
    assert.deepEqual(afterRows, beforeRows);
  });

  it('refuses a non-uuid user id before anything', async () => {
    const { service, calls } = serviceWith(async () => observed());
    await assert.rejects(() => service.synchronize('not-a-uuid'));
    assert.equal(calls.length, 0);
  });
});

describe('PR #7 (db) — entitlement boundary and redaction', () => {
  it('a provider-backed row still resolves to FREE after every applied status', async () => {
    for (const state of ['active', 'trialing', 'past_due', 'cancelled', 'expired'] as const) {
      const fixture = await providerBacked({ plan: 'elite' });
      const { service } = serviceWith(reporting(fixture, state));
      await service.synchronize(fixture.userId);
      const billing = await getBillingState(db.pool, fixture.userId);
      assert.deepEqual(billing.entitlements, FREE_ENTITLEMENTS, `${state}: provider→FREE gate unchanged`);
      assert.equal(billing.entitlements.canAccessAutomation, false);
      assert.equal(billing.providerStatus.paymentConfirmed, false);
      assert.equal(billing.providerStatus.provider, 'paystack');
    }
  });

  it('transaction verification persists no payment, customer-id or observation-time payload fields', async () => {
    const fixture = await providerBacked();
    const paid = await recordEvent(fixture, 'payment.succeeded');
    const { service } = serviceWith(async () => observed({
      state: 'active',
      providerReference: fixture.reference,
      providerCustomerCode: fixture.customerCode,
      providerCustomerId: '987654321',
      payment: { paymentCurrency: 'GHS', paymentAmountMinor: 48_751, paymentAmountExponent: 2 },
      observedAt: '2027-06-01T11:59:59.123Z',
    }));
    await service.synchronize(fixture.userId);
    const subscription = JSON.stringify(await subscriptionRow(fixture.subscriptionId));
    const { rows } = await db.pool.query('SELECT * FROM billing_provider_events WHERE idempotency_key = $1', [paid]);
    const events = JSON.stringify(rows);
    for (const needle of ['48751', '987654321', '11:59:59.123']) {
      assert.ok(!subscription.includes(needle), `subscriptions must not store ${needle}`);
      assert.ok(!events.includes(needle), `ledger must not store ${needle}`);
    }
  });
});

describe('PR #7 (db) — the webhook receiver stays receipt-only', () => {
  it('a verified delivery records a received row, moves no state and never verifies', async () => {
    const fixture = await providerBacked();
    const before = await subscriptionRow(fixture.subscriptionId);
    const { registry, calls } = serviceWith(async () => observed({ state: 'active' }), {
      normalizeEvent: async (request) => {
        const payloadHash = billingEventPayloadHash(request.payload);
        const input = {
          provider: BILLING_PROVIDER, providerEventId: null,
          eventType: 'payment.succeeded' as const, occurredAt: '2027-06-01T11:00:00.000Z', payloadHash,
        };
        return {
          identity: { ...input, idempotencyKey: billingEventIdempotencyKey(input), receivedAt: request.receivedAt },
          category: 'payment',
          subject: {
            userId: null, subscriptionId: null, billingCustomerId: null,
            providerCustomerId: null, providerSubscriptionId: null, providerReference: fixture.reference,
          },
          data: null,
          grantsExecution: false,
        };
      },
    });
    const receiver = new BillingWebhookReceiver({ db: db.pool, providers: registry, secretKey: SECRET });
    const raw = JSON.stringify({ event: 'charge.success', data: { reference: fixture.reference } });
    const receipt = await receiver.receive({
      rawBody: Buffer.from(raw),
      signatureHeader: createHmac('sha512', SECRET).update(raw).digest('hex'),
      receivedAt: NOW,
    });
    assert.equal(receipt.outcome, 'recorded');
    assert.equal(calls.length, 0, 'the receiver never calls verifySubscription');
    assert.deepEqual(await subscriptionRow(fixture.subscriptionId), before, 'the receiver moves no state');
    const { rows } = await db.pool.query(
      'SELECT status, subscription_id FROM billing_provider_events WHERE subscription_id = $1', [fixture.subscriptionId],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, 'received');
  });
});
