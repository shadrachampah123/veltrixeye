import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { billingCancellationResultDtoSchema } from '@veltrixeye/contracts';
import { BillingPricingSnapshotStore } from '@veltrixeye/core';
import { createPaystackProvider } from '@veltrixeye/provider-paystack';
import { buildApp, createAppContext } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { paystackCustomerDirectory, paystackPlanDirectory } from '../src/billing-composition.js';
import { BILLING_CANCEL_RATE_LIMIT_MAX } from '../src/routes/billing.js';
import {
  AS_OF, deriveSnapshot, insertEpoch, insertUser, retireActiveEpochs, startBillingTestDb,
} from '../../../packages/core/test/helpers/billing-checkout.js';

/* ==========================================================================
   Batch B — POST /api/billing/cancel (sandbox only).

   The ACTUAL Paystack sandbox adapter with an entirely fake transport: the
   route performs the documented, non-immediate disable (GET /subscription/:code
   then POST /subscription/disable) and nothing else. Cancellation stops FUTURE
   RENEWALS; the paid period already purchased runs to its derived end.
   ========================================================================== */

let db: Awaited<ReturnType<typeof startBillingTestDb>>;
let ctx: ReturnType<typeof createAppContext>;
let app: Awaited<ReturnType<typeof buildApp>>;
let bare: Awaited<ReturnType<typeof buildApp>>;
let bareCtx: ReturnType<typeof createAppContext>;
let calls: { url: string; method: string; body: string | undefined }[];
let respond: (url: string) => { status: number; body: unknown };
let ipCounter = 0;
const nextIp = () => `203.0.113.${(ipCounter++ % 250) + 1}`;

let activeCode = 'SUB_cancel000001';
const PERIOD_START = '2027-05-15T00:00:00.000Z';
const PERIOD_END = '2027-06-15T00:00:00.000Z';

const config = () => loadConfig({
  NODE_ENV: 'test', DATABASE_URL: db?.dbUrl ?? 'postgres://test:test@localhost/test',
  LOG_LEVEL: 'silent', COOKIE_SECURE: 'never',
  PUBLIC_APPLICATION_ORIGIN: 'https://app.example.test',
});

const fetched = (code: string) => ({
  status: 200,
  body: {
    status: true,
    message: 'Subscription retrieved',
    data: {
      id: 292646,
      domain: 'test',
      status: 'active',
      subscription_code: code,
      email_token: 'd7gofp6yppn3qz7',
      amount: 48_750,
      customer: { id: 178433, customer_code: 'CUS_1rkzaqsv4rrhqo6' },
      plan: { id: 100971, plan_code: 'PLN_gx2wn530m0i3w3m', amount: 48_750, currency: 'GHS', interval: 'monthly' },
      authorization: { authorization_code: 'AUTH_neverstored', last4: '4081', signature: 'SIG_neverstored' },
    },
  },
});
const disabled = { status: 200, body: { status: true, message: 'Subscription disabled' } };

before(async () => {
  db = await startBillingTestDb(5498);
  const cfg = config();
  ctx = createAppContext(db.pool, cfg);
  ctx.billingProviders.register(createPaystackProvider({
    secretKey: 'sk_test_0123456789abcdef0123456789abcdef01234567', timeoutMs: 1000,
    customers: paystackCustomerDirectory(db.pool),
    plans: paystackPlanDirectory(db.pool),
    clock: () => AS_OF,
    fetchFn: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body });
      const response = respond(url);
      return { status: response.status, json: async () => response.body };
    },
  }));
  app = await buildApp(cfg, ctx);
  await app.ready();
  // A second app with NO provider registered (no sandbox key configured).
  bareCtx = createAppContext(db.pool, cfg);
  bare = await buildApp(cfg, bareCtx);
  await bare.ready();
}, { timeout: 180_000 });
after(async () => { await app?.close(); await bare?.close(); await db?.stop(); });
beforeEach(() => {
  calls = [];
  respond = (url) => {
    if (url.endsWith('/subscription/disable')) return disabled;
    if (url.includes('/subscription/')) return fetched(activeCode);
    return { status: 500, body: { status: false, message: 'unexpected call' } };
  };
});

const cancel = (cookie: string, options: { payload?: unknown; target?: typeof app; ip?: string } = {}) =>
  (options.target ?? app).inject({
    method: 'POST', url: '/api/billing/cancel', headers: { cookie },
    remoteAddress: options.ip ?? nextIp(),
    ...(options.payload === undefined ? {} : { payload: options.payload as object }),
  });

const subscriptionRow = async (id: string) =>
  (await db.pool.query('SELECT * FROM subscriptions WHERE id = $1', [id])).rows[0] as Record<string, unknown>;

/** A provider-backed, paid-period-carrying row exactly as checkout leaves it, bound to a provider code. */
async function providerBackedUser(options: { status?: string; target?: typeof ctx } = {}) {
  await retireActiveEpochs(db.pool);
  const facts = await insertEpoch(db.pool);
  const snapshot = deriveSnapshot(facts);
  const stored = await new BillingPricingSnapshotStore(db.pool).create(snapshot);
  const user = await insertUser(db.pool, true);
  activeCode = `SUB_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const { rows } = await db.pool.query(
    `INSERT INTO subscriptions (user_id, plan, status, catalogue_plan, billing_interval, currency,
       provider, provider_plan_id, provider_state, locked_pricing_snapshot_id,
       current_period_start, current_period_end, provider_subscription_code)
     VALUES ($1, 'pro', $3, 'pro', 'monthly', 'USD', 'paystack', $2, 'active', $4, $5, $6, $7) RETURNING id`,
    [user.id, snapshot.providerPlanId, options.status ?? 'active', stored.id,
      PERIOD_START, PERIOD_END, activeCode],
  );
  const session = await (options.target ?? ctx).sessions.create(user.id, {});
  return {
    userId: user.id,
    subscriptionId: rows[0]!.id as string,
    cookie: `ve_session=${session.token}`,
    code: activeCode,
  };
}

describe('Batch B route — authentication and payload', () => {
  test('requires a session: 401, no provider call, nothing written', async () => {
    const fixture = await providerBackedUser();
    const before = await subscriptionRow(fixture.subscriptionId);
    for (const cookie of ['', 've_session=not-a-real-session']) {
      const result = await cancel(cookie);
      assert.equal(result.statusCode, 401, result.body);
    }
    assert.equal(calls.length, 0);
    assert.deepEqual(await subscriptionRow(fixture.subscriptionId), before);
  });

  test('accepts no payload: a client cannot name a user, a code or a state', async () => {
    const fixture = await providerBackedUser();
    const before = await subscriptionRow(fixture.subscriptionId);
    for (const payload of [
      { userId: randomUUID() }, { code: 'SUB_anything' }, { immediate: true },
      { state: 'cancelled' }, { plan: 'elite' }, [1],
    ]) {
      const result = await cancel(fixture.cookie, { payload });
      assert.equal(result.statusCode, 400, `${JSON.stringify(payload)}: ${result.body}`);
      assert.equal(result.json().error.code, 'invalid_input');
    }
    assert.equal(calls.length, 0);
    assert.deepEqual(await subscriptionRow(fixture.subscriptionId), before);
  });
});

describe('Batch B route — scheduling a non-immediate cancellation', () => {
  test('stops future renewals; paid access and the row facts are preserved', async () => {
    const fixture = await providerBackedUser();
    const before = await subscriptionRow(fixture.subscriptionId);

    const result = await cancel(fixture.cookie);
    assert.equal(result.statusCode, 200, result.body);
    const body = billingCancellationResultDtoSchema.parse(result.json());
    assert.deepEqual(result.json(), body, 'exactly the canonical BillingCancellationResultDto');
    assert.equal(body.provider, 'paystack');
    assert.equal(body.outcome, 'scheduled');
    assert.equal(body.plan, 'pro');
    assert.equal(body.interval, 'monthly');
    assert.equal(body.accessEndsAt, PERIOD_END);
    assert.equal(body.immediate, false);
    assert.equal(body.grantsExecution, false);
    assert.equal(body.canAccessAutomation, false);
    assert.equal(body.planChanged, false);
    assert.equal(body.entitlementsChanged, false);

    // The documented, non-immediate disable — and nothing else.
    assert.deepEqual(calls.map((c) => [c.method, new URL(c.url).pathname]), [
      ['GET', `/subscription/${fixture.code}`],
      ['POST', '/subscription/disable'],
    ]);
    assert.equal(calls[1]!.body !== undefined && calls[1]!.body.includes('code='), true);

    const after = await subscriptionRow(fixture.subscriptionId);
    assert.equal(after.cancel_at_period_end, true);
    assert.equal((after.cancel_at as Date).toISOString(), PERIOD_END);
    assert.equal(after.cancellation_reason, 'user');
    assert.equal(after.status, before.status, 'paid access is preserved');
    assert.equal(after.plan, before.plan);
    assert.equal((after.current_period_end as Date).toISOString(), (before.current_period_end as Date).toISOString(), 'the paid window is untouched');
    assert.equal(after.state_version, Number(before.state_version) + 1);

    // No provider identity of any kind crosses to the browser.
    for (const marker of [fixture.code, 'd7gofp6yppn3qz7', 'PLN_gx2wn530m0i3w3m', 'AUTH_', 'SIG_', 'CUS_']) {
      assert.ok(!result.body.includes(marker), `the response must not carry ${marker}`);
    }

    const { rows: audits } = await db.pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'billing.subscription_cancel_scheduled' AND entity_id = $1`,
      [fixture.subscriptionId],
    );
    assert.equal(audits.length, 1);
    assert.equal((audits[0].metadata as Record<string, unknown>).grantsExecution, false);
  });

  test('a replay answers already_scheduled — no provider call, nothing written', async () => {
    const fixture = await providerBackedUser();
    const first = await cancel(fixture.cookie, { ip: nextIp() });
    assert.equal(first.statusCode, 200, first.body);
    calls = [];
    const rowBefore = await subscriptionRow(fixture.subscriptionId);

    const result = await cancel(fixture.cookie);
    assert.equal(result.statusCode, 200, result.body);
    const body = billingCancellationResultDtoSchema.parse(result.json());
    assert.equal(body.outcome, 'already_scheduled');
    assert.equal(body.accessEndsAt, PERIOD_END);
    assert.equal(calls.length, 0, 'no provider call on replay');
    assert.deepEqual(await subscriptionRow(fixture.subscriptionId), rowBefore);
  });

  test('a provider refusal writes nothing and reports provider_unavailable (502)', async () => {
    const fixture = await providerBackedUser();
    const before = await subscriptionRow(fixture.subscriptionId);
    for (const refusal of [
      () => ({ status: 500, body: { status: false, message: 'Server error' } }),
      () => ({ status: 404, body: { status: false, message: 'Subscription not found' } }),
    ]) {
      respond = (url) => (url.endsWith('/subscription/disable')
        ? { status: 500, body: { status: false, message: 'disable failed' } }
        : refusal());
      const result = await cancel(fixture.cookie, { ip: nextIp() });
      assert.equal(result.statusCode, 502, result.body);
      assert.equal(result.json().error.code, 'provider_unavailable');
      assert.equal(result.json().error.message.includes('AUTH_'), false);
    }
    assert.deepEqual(await subscriptionRow(fixture.subscriptionId), before);
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS c FROM audit_events WHERE action = 'billing.subscription_cancel_scheduled' AND entity_id = $1`,
      [fixture.subscriptionId],
    );
    assert.equal(rows[0].c, 0);
  });

  test('with no registered provider the route refuses as provider_not_registered (502), nothing written', async () => {
    const user = await insertUser(db.pool, true);
    const session = await bareCtx.sessions.create(user.id, {});
    const result = await cancel(`ve_session=${session.token}`, { target: bare });
    assert.equal(result.statusCode, 502, result.body);
    assert.equal(result.json().error.code, 'provider_unavailable');
    assert.match(result.json().error.message, /provider_not_registered/);
  });

  test('a free (non-provider-backed) account gets 404 and nothing is written', async () => {
    const user = await insertUser(db.pool, true);
    const session = await ctx.sessions.create(user.id, {});
    const result = await cancel(`ve_session=${session.token}`);
    assert.equal(result.statusCode, 404, result.body);
    assert.equal(result.json().error.code, 'not_found');
    assert.equal(calls.length, 0);
  });

  test('a terminal subscription gets 409 and the provider is never called', async () => {
    const fixture = await providerBackedUser({ status: 'expired' });
    const result = await cancel(fixture.cookie);
    assert.equal(result.statusCode, 409, result.body);
    assert.equal(result.json().error.code, 'conflict');
    assert.match(result.json().error.message, /not_cancellable/);
    assert.equal(calls.length, 0);
  });

  test('a row missing the provider subscription identity gets 409, fail closed', async () => {
    // Seed a provider-backed row WITHOUT a code and WITHOUT an id.
    await retireActiveEpochs(db.pool);
    const facts = await insertEpoch(db.pool);
    const snapshot = deriveSnapshot(facts);
    const stored = await new BillingPricingSnapshotStore(db.pool).create(snapshot);
    const user = await insertUser(db.pool, true);
    await db.pool.query(
      `INSERT INTO subscriptions (user_id, plan, status, catalogue_plan, billing_interval, currency,
         provider, provider_plan_id, provider_state, locked_pricing_snapshot_id,
         current_period_start, current_period_end)
       VALUES ($1, 'pro', 'active', 'pro', 'monthly', 'USD', 'paystack', $2, 'active', $3, $4, $5)`,
      [user.id, snapshot.providerPlanId, stored.id, PERIOD_START, PERIOD_END],
    );
    const session = await ctx.sessions.create(user.id, {});
    const result = await cancel(`ve_session=${session.token}`);
    assert.equal(result.statusCode, 409, result.body);
    assert.equal(result.json().error.code, 'conflict');
    assert.match(result.json().error.message, /subscription_identity_missing/);
    assert.equal(calls.length, 0);
  });

  test('BILLING_CANCEL_RATE_LIMIT_MAX is bounded like the other provider-touching routes', () => {
    assert.equal(BILLING_CANCEL_RATE_LIMIT_MAX, 10);
  });
});
