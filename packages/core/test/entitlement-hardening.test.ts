/**
 * READ-SIDE ENTITLEMENT HARDENING — a provider-backed subscription fails closed
 * until an operator activates it.
 *
 * The gap this pins: `BillingCheckoutService` INSERTs a subscription row with
 * `provider='paystack'`, `status='active'` and `provider_state='pending'` at
 * checkout INITIALIZATION — before any money has moved. `plan='pro' +
 * status='active'` alone therefore used to hand an unpaid checkout the full
 * paid entitlement set.
 *
 * The fix is a single resolver beside the entitlement layer
 * (`src/billing/entitlement-resolution.ts`):
 *
 *   provider IS NULL, not activated → getEntitlements(plan, status)  (history preserved)
 *   provider IS NULL, activated     → FREE_ENTITLEMENTS              (incoherent: fail closed)
 *   provider IS NOT NULL, no fact   → FREE_ENTITLEMENTS              (evidence is not authority)
 *   provider IS NOT NULL, fact      → getEntitlements(plan, status)  (the activation authority)
 *
 * Billing Step 8 adds the missing authority: an immutable ACTIVATION FACT
 * (`billing_subscription_activations`, migration 0034) written out of band by
 * an operator through `BillingActivationService`. Verified payment evidence
 * (0033) alone still grants nothing; the fact is the only thing that widens a
 * provider-backed row to its paid tier, and it can never grant execution.
 *
 * What is asserted here:
 *  1. the resolver itself, over every plan × status × provider × activation;
 *  2. `getBillingState` — historical paid rows keep their entitlements, and
 *     provider-backed rows get the free tier for EVERY provider state until an
 *     activation fact exists, at which point they get their paid tier and
 *     `paymentConfirmed` becomes true;
 *  3. `AutomationService.readState` — `canAccessAutomation` stays false, and a
 *     provider-backed premium row resolves to the free tier;
 *  4. one real limit-enforcing reader (`StrategyService.createStrategy`) to
 *     prove the gate is wired into a transactional service, not just a helper;
 *  5. static boundaries — `entitlements.ts` stays provider-agnostic, the
 *     resolver introduces no second matrix, every production reader selects
 *     `provider` AND the activation state, the checkout/pricing-lock shape is
 *     untouched, and 0034 is the only added migration.
 *
 * Nothing here invents a payment confirmation, and nothing here changes
 * checkout, pricing, the Paystack adapter or any execution safety gate.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import {
  BILLING_LIFECYCLE_STATES,
  USER_PLANS,
  billingStateDtoSchema,
  type UserPlan,
} from '@veltrixeye/contracts';
import {
  AutomationService,
  AuditService,
  FREE_ENTITLEMENTS,
  KillSwitchService,
  MIGRATIONS_DIR,
  StrategyService,
  getBillingState,
  getEntitlements,
  resolveEntitlements,
} from '../src/index.js';
import {
  activateSeededSubscription, insertUser, seedActivatedSubscription,
  seedCommercialSubscription, seedPaymentEvidence, startBillingTestDb,
} from './helpers/billing-checkout.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORE_SRC = path.resolve(HERE, '..', 'src');
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const read = (...parts: string[]): string => readFileSync(path.join(...parts), 'utf8');

/** Code only: drops full-line comments so prose cannot satisfy (or trip) a check. */
function codeOnly(source: string): string {
  return source
    .split('\n')
    .filter((line) => !/^(?:\s*)(?:\/\/|\/\*|\*)/.test(line))
    .join('\n');
}

function importsOf(source: string): string[] {
  return [...codeOnly(source).matchAll(/\bfrom\s+'([^']+)'/g)].map((match) => match[1]!);
}

/** Every canonical provider-reported lifecycle state, plus "never reported". */
const PROVIDER_STATES: (string | null)[] = [null, ...BILLING_LIFECYCLE_STATES];
/** The 0014 statuses `getEntitlements()` treats as live. */
const LIVE_STATUSES = ['active', 'trialing', 'past_due'];
/** The 0014 statuses that already fell back to free before this change. */
const LAPSED_STATUSES = ['canceled', 'expired'];
const PAID_PLANS: UserPlan[] = ['pro', 'premium'];
/** A state no provider vocabulary contains — proves the gate is not a whitelist. */
const IMPOSSIBLE_PROVIDER = 'some-future-provider';

let db: Awaited<ReturnType<typeof startBillingTestDb>>;
let pool: Pool;

before(async () => {
  db = await startBillingTestDb(5493);
  pool = db.pool;
}, { timeout: 180_000 });
after(async () => { await db?.stop(); });

/**
 * Write the subscription row under test. `provider_state` may only be set when
 * a provider is set (migration 0031 `subscriptions_provider_binding_check`), so
 * the two are always written together.
 */
async function seedSubscription(userId: string, args: {
  plan: UserPlan;
  status: string;
  provider?: string | null;
  providerState?: string | null;
  /** Batch B fixture: the trusted derived paid-through end. */
  periodEnd?: Date | string | null;
}): Promise<void> {
  const provider = args.provider ?? null;
  const periodEnd = args.periodEnd === undefined ? null : args.periodEnd;
  await pool.query(
    `INSERT INTO subscriptions (user_id, plan, status, provider, provider_state, current_period_end)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id) DO UPDATE
       SET plan = EXCLUDED.plan, status = EXCLUDED.status,
           provider = EXCLUDED.provider, provider_state = EXCLUDED.provider_state,
           current_period_end = EXCLUDED.current_period_end`,
    [userId, args.plan, args.status, provider, provider === null ? null : (args.providerState ?? null), periodEnd],
  );
}

/** A user whose subscription row is exactly `args`, plus the user id. */
async function seededUser(args: Parameters<typeof seedSubscription>[1]): Promise<string> {
  const user = await insertUser(pool, false);
  await seedSubscription(user.id, args);
  return user.id;
}

/* -------------------------------------------------------------------------- */
/* 1. The resolver                                                            */
/* -------------------------------------------------------------------------- */

describe('resolveEntitlements — provider IS NULL preserves the existing matrix', () => {
  it('is byte-identical to getEntitlements for every plan and status', () => {
    for (const plan of USER_PLANS) {
      for (const status of [...LIVE_STATUSES, ...LAPSED_STATUSES, 'anything-else', '']) {
        assert.deepEqual(
          resolveEntitlements(plan, status, null, false, null),
          getEntitlements(plan, status),
          `${plan}/${status} with provider NULL must be unchanged`,
        );
      }
    }
  });

  it('keeps the paid tiers for historical live subscriptions', () => {
    for (const plan of PAID_PLANS) {
      for (const status of LIVE_STATUSES) {
        const entitlements = resolveEntitlements(plan, status, null, false, null);
        assert.equal(entitlements.canAccessScanner, true, `${plan}/${status} keeps scanner access`);
        assert.equal(entitlements.canAccessAdvancedStrategies, true);
        assert.equal(entitlements.canAccessAdvancedAlerts, true);
        assert.deepEqual(entitlements, getEntitlements(plan, status));
      }
    }
    assert.equal(resolveEntitlements('pro', 'active', null, false, null).maxStrategies, 5);
    assert.equal(resolveEntitlements('premium', 'active', null, false, null).maxStrategies, null);
  });

  it('keeps the existing free fallback for lapsed historical subscriptions', () => {
    for (const plan of PAID_PLANS) {
      for (const status of LAPSED_STATUSES) {
        assert.deepEqual(resolveEntitlements(plan, status, null, false, null), FREE_ENTITLEMENTS);
      }
    }
    assert.deepEqual(resolveEntitlements('free', 'active', null, false, null), FREE_ENTITLEMENTS);
  });

  it('fails closed if an activation fact is ever claimed for a provider-null row', () => {
    // The database refuses such a fact (0034 coherence), so a reader that sees
    // one is looking at an incoherent state: free, never paid.
    for (const plan of PAID_PLANS) {
      for (const status of LIVE_STATUSES) {
        assert.equal(
          resolveEntitlements(plan, status, null, true, null),
          FREE_ENTITLEMENTS,
          `${plan}/${status}/activated must not escalate a non-commercial row`,
        );
      }
    }
  });
});

describe('resolveEntitlements — provider IS NOT NULL is fail-closed until activated', () => {
  it('returns the very FREE_ENTITLEMENTS object, not a copy or a new matrix', () => {
    // Reference equality: there is exactly one definition of the free tier.
    assert.equal(resolveEntitlements('premium', 'active', 'paystack', false, null), FREE_ENTITLEMENTS);
    assert.equal(FREE_ENTITLEMENTS, getEntitlements('free', 'active'));
  });

  it('grants nothing paid for any plan, status or provider state', () => {
    for (const plan of USER_PLANS) {
      for (const status of [...LIVE_STATUSES, ...LAPSED_STATUSES]) {
        for (const provider of ['paystack', IMPOSSIBLE_PROVIDER]) {
          const entitlements = resolveEntitlements(plan, status, provider, false, null);
          assert.equal(entitlements, FREE_ENTITLEMENTS, `${plan}/${status}/${provider}`);
          assert.equal(entitlements.canAccessScanner, false);
          assert.equal(entitlements.canAccessAdvancedStrategies, false);
          assert.equal(entitlements.canAccessAdvancedAlerts, false);
          assert.equal(entitlements.canAccessAutomation, false);
          assert.equal(entitlements.maxStrategies, 1);
          assert.equal(entitlements.maxBacktestsPerMonth, 100);
          assert.equal(entitlements.maxAlertsPerMonth, 1000);
          assert.equal(entitlements.maxSavedSetups, 1000);
        }
      }
    }
  });

  it('grants the plan entitlement only when an activation fact exists', () => {
    for (const plan of PAID_PLANS) {
      for (const status of LIVE_STATUSES) {
        const entitlements = resolveEntitlements(plan, status, 'paystack', true, null);
        assert.deepEqual(
          entitlements,
          getEntitlements(plan, status),
          `${plan}/${status}/activated resolves through the same matrix`,
        );
        assert.equal(entitlements.canAccessAutomation, false, 'activation never grants execution');
      }
    }
    // A lapsed subscription is still lapsed: an activation is not a lifecycle.
    for (const status of LAPSED_STATUSES) {
      assert.deepEqual(
        resolveEntitlements('premium', status, 'paystack', true, null),
        FREE_ENTITLEMENTS,
        `an activation is not a lifecycle: ${status} stays free`,
      );
    }
  });

  it('never reads provider_state: the gate is the provider column plus the activation fact', () => {
    // The resolver takes exactly five arguments — plan, status, provider, the
    // durable activation state and the non-commercial grant tier. There is no
    // provider_state parameter to misread as a confirmation.
    assert.equal(resolveEntitlements.length, 5);
  });

  it('fails closed when a reader forgets to select the provider column', () => {
    // `undefined` is `!== null`, so an unwired reader resolves to free rather
    // than silently escalating to a paid tier.
    const forgotten = undefined as unknown as string | null;
    assert.equal(resolveEntitlements('premium', 'active', forgotten, false, null), FREE_ENTITLEMENTS);
  });

  it('fails closed when a reader forgets the activation state', () => {
    // `undefined` is not `true`, so a reader that forgets to ask whether an
    // activation fact exists can never reach a paid tier.
    const forgotten = undefined as unknown as boolean;
    assert.equal(resolveEntitlements('premium', 'active', 'paystack', forgotten, null), FREE_ENTITLEMENTS);
  });

  it('leaves canAccessAutomation false for every plan, status, provider and activation', () => {
    for (const plan of USER_PLANS) {
      for (const status of [...LIVE_STATUSES, ...LAPSED_STATUSES]) {
        for (const provider of [null, 'paystack']) {
          for (const activated of [false, true]) {
            assert.equal(
              resolveEntitlements(plan, status, provider, activated, null).canAccessAutomation,
              false,
              `${plan}/${status}/${provider}/activated=${activated}`,
            );
          }
        }
      }
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 2. getBillingState                                                         */
/* -------------------------------------------------------------------------- */

describe('getBillingState — historical (provider IS NULL) subscriptions are preserved', () => {
  it('treats a missing subscription row as free with no provider status', async () => {
    const user = await insertUser(pool, false);
    const state = await getBillingState(pool, user.id);
    assert.deepEqual(state.entitlements, FREE_ENTITLEMENTS);
    assert.deepEqual(state.providerStatus, { provider: null, providerState: null, paymentConfirmed: false });
    assert.equal(state.subscription.plan, 'free');
    assert.equal(state.subscription.id, '');
    assert.ok(billingStateDtoSchema.safeParse(state).success, 'the response still validates');
  });

  it('keeps an existing free subscription free', async () => {
    const userId = await seededUser({ plan: 'free', status: 'active' });
    const state = await getBillingState(pool, userId);
    assert.deepEqual(state.entitlements, getEntitlements('free', 'active'));
    assert.equal(state.entitlements.canAccessScanner, false);
    assert.deepEqual(state.providerStatus, { provider: null, providerState: null, paymentConfirmed: false });
    // A historical row publishes no provider at all.
    const row = await pool.query('SELECT provider, provider_state FROM subscriptions WHERE user_id=$1', [userId]);
    assert.equal(row.rows[0]!.provider, null);
    assert.equal(row.rows[0]!.provider_state, null);
  });

  it('preserves paid entitlements for pro and premium across active/trialing/past_due', async () => {
    for (const plan of PAID_PLANS) {
      for (const status of LIVE_STATUSES) {
        const userId = await seededUser({ plan, status });
        const state = await getBillingState(pool, userId);
        assert.deepEqual(state.entitlements, getEntitlements(plan, status), `${plan}/${status}`);
        assert.equal(state.entitlements.canAccessScanner, true, `${plan}/${status} keeps the scanner`);
        assert.equal(state.subscription.plan, plan);
        assert.equal(state.subscription.status, status);
        assert.deepEqual(state.providerStatus, { provider: null, providerState: null, paymentConfirmed: false });
      }
    }
    const premium = await getBillingState(pool, await seededUser({ plan: 'premium', status: 'active' }));
    assert.equal(premium.entitlements.maxStrategies, null);
    assert.equal(premium.entitlements.maxBacktestsPerMonth, 5000);
    assert.equal(premium.entitlements.maxAlertsPerMonth, 10000);
    assert.equal(premium.entitlements.maxSavedSetups, 10000);
  });

  it('still falls back to free for canceled/expired historical rows', async () => {
    for (const plan of PAID_PLANS) {
      for (const status of LAPSED_STATUSES) {
        const userId = await seededUser({ plan, status });
        const state = await getBillingState(pool, userId);
        assert.deepEqual(state.entitlements, FREE_ENTITLEMENTS, `${plan}/${status}`);
      }
    }
  });

  it('never touches users.plan', async () => {
    const user = await insertUser(pool, false);
    await seedSubscription(user.id, { plan: 'premium', status: 'active' });
    await getBillingState(pool, user.id);
    const row = await pool.query('SELECT plan FROM users WHERE id=$1', [user.id]);
    assert.equal(row.rows[0]!.plan, 'free', 'users.plan is not a billing output');
  });
});

describe('getBillingState — provider-backed subscriptions are fail-closed', () => {
  it('gives a pending paystack checkout the free tier, whatever the plan', async () => {
    for (const plan of PAID_PLANS) {
      const userId = await seededUser({
        plan, status: 'active', provider: 'paystack', providerState: 'pending',
      });
      const state = await getBillingState(pool, userId);
      assert.deepEqual(state.entitlements, FREE_ENTITLEMENTS, `${plan}/active/pending`);
      assert.equal(state.entitlements.canAccessScanner, false);
      assert.equal(state.entitlements.canAccessAutomation, false);
      // The stored authoritative values are reported honestly, not rewritten.
      assert.equal(state.subscription.plan, plan);
      assert.equal(state.subscription.status, 'active');
      assert.deepEqual(state.providerStatus, {
        provider: 'paystack', providerState: 'pending', paymentConfirmed: false,
      });
      assert.ok(billingStateDtoSchema.safeParse(state).success, 'the response still validates');
    }
  });

  it('stays free for EVERY provider state, including the ones that look paid', async () => {
    for (const plan of PAID_PLANS) {
      for (const status of LIVE_STATUSES) {
        for (const providerState of PROVIDER_STATES) {
          const userId = await seededUser({
            plan, status, provider: 'paystack', providerState,
          });
          const state = await getBillingState(pool, userId);
          assert.deepEqual(
            state.entitlements, FREE_ENTITLEMENTS,
            `${plan}/${status}/provider_state=${providerState ?? 'NULL'} must not escalate`,
          );
          assert.equal(state.entitlements.canAccessScanner, false);
          assert.equal(state.providerStatus.provider, 'paystack');
          assert.equal(state.providerStatus.providerState, providerState);
          assert.equal(state.providerStatus.paymentConfirmed, false);
        }
      }
    }
  });

  it('does not treat provider_state=active or trialing as payment confirmation', async () => {
    for (const providerState of ['active', 'trialing']) {
      const userId = await seededUser({
        plan: 'premium', status: 'active', provider: 'paystack', providerState,
      });
      const state = await getBillingState(pool, userId);
      assert.equal(state.providerStatus.paymentConfirmed, false);
      assert.deepEqual(state.entitlements, FREE_ENTITLEMENTS);
      assert.notDeepEqual(state.entitlements, getEntitlements('premium', 'active'));
    }
  });

  it('fails closed for a provider value outside the modelled vocabulary', async () => {
    // `subscriptions_provider_check` pins provider to 'paystack'; the resolver
    // is still not a whitelist: an unexpected value with no activation fact
    // cannot escalate. (A provider-backed row WITH an activation fact is
    // pinned to `paystack` by migration 0034's coherence trigger, which
    // requires the fact's provider to equal the subscription's.)
    const entitlements = resolveEntitlements('premium', 'active', IMPOSSIBLE_PROVIDER, false, null);
    assert.equal(entitlements, FREE_ENTITLEMENTS);
  });

  it('grants the paid tier and reports paymentConfirmed once an activation fact exists', async () => {
    for (const plan of PAID_PLANS) {
      const cataloguePlan = plan === 'pro' ? 'pro' : 'elite';
      const user = await insertUser(pool, true);
      const commercial = await seedCommercialSubscription(pool, user.id, { cataloguePlan });

      // Before activation: a locked, provider-backed checkout is still free.
      const before = await getBillingState(pool, user.id);
      assert.deepEqual(before.entitlements, FREE_ENTITLEMENTS);
      assert.equal(before.providerStatus.paymentConfirmed, false);

      const paidAt = new Date();
      await activateSeededSubscription(
        pool, user.id, commercial,
        await seedPaymentEvidence(pool, user.id, commercial, { paidAt }),
        { paidAt },
      );

      const after = await getBillingState(pool, user.id);
      assert.deepEqual(
        after.entitlements,
        getEntitlements(plan, 'active'),
        `${plan}/activated resolves through the plan matrix`,
      );
      assert.equal(after.entitlements.canAccessScanner, true);
      assert.equal(after.entitlements.canAccessAutomation, false, 'activation never grants execution');
      assert.equal(after.providerStatus.paymentConfirmed, true, 'derived from the durable fact');
      assert.equal(after.providerStatus.provider, 'paystack');
      assert.equal(after.providerStatus.providerState, 'pending', 'provider_state is untouched');
      assert.equal(after.subscription.plan, plan, 'the stored plan is reported, never rewritten');
      assert.ok(billingStateDtoSchema.safeParse(after).success, 'the response still validates');
      // The activation writes nothing on the subscription row itself.
      const row = await pool.query(
        'SELECT plan, status, provider, provider_state FROM subscriptions WHERE user_id = $1',
        [user.id],
      );
      assert.deepEqual(row.rows[0], {
        plan, status: 'active', provider: 'paystack', provider_state: 'pending',
      });
      assert.equal(commercial.cataloguePlan, cataloguePlan);
    }
  });

  it('an activation fact is a fact: a second read is identical and writes nothing', async () => {
    const user = await insertUser(pool, true);
    await seedActivatedSubscription(pool, user.id, { cataloguePlan: 'pro' });
    const first = await getBillingState(pool, user.id);
    const second = await getBillingState(pool, user.id);
    assert.deepEqual(second.entitlements, first.entitlements);
    assert.equal(second.providerStatus.paymentConfirmed, true);
    const rows = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM billing_subscription_activations WHERE user_id = $1',
      [user.id],
    );
    assert.equal(rows.rows[0]!.n, 1, 'reading an entitlement creates no second fact');
  });

  it('evidence alone is not authority: a verified transaction without an activation stays free', async () => {
    const user = await insertUser(pool, true);
    const commercial = await seedCommercialSubscription(pool, user.id, { cataloguePlan: 'pro' });
    await seedPaymentEvidence(pool, user.id, commercial);
    const state = await getBillingState(pool, user.id);
    assert.deepEqual(state.entitlements, FREE_ENTITLEMENTS, 'evidence is a receipt, not an activation');
    assert.equal(state.providerStatus.paymentConfirmed, false);
    assert.equal(state.providerStatus.providerState, 'pending');
    const activations = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM billing_subscription_activations WHERE user_id = $1',
      [user.id],
    );
    assert.equal(activations.rows[0]!.n, 0);
  });

  it('a historical provider-null row is unchanged even next to an activation fact', async () => {
    // Two users: one historical paid row, one activated provider-backed row.
    // The activation of one user can never widen another user's entitlement.
    const historical = await seededUser({ plan: 'premium', status: 'active' });
    const activated = await insertUser(pool, true);
    await seedActivatedSubscription(pool, activated.id, { cataloguePlan: 'elite' });
    assert.deepEqual(
      (await getBillingState(pool, historical)).entitlements,
      getEntitlements('premium', 'active'),
    );
    assert.deepEqual(
      (await getBillingState(pool, activated.id)).entitlements,
      getEntitlements('premium', 'active'),
    );
    assert.equal(
      (await getBillingState(pool, activated.id)).providerStatus.paymentConfirmed,
      true,
    );
    assert.equal(
      (await getBillingState(pool, historical)).providerStatus.paymentConfirmed,
      false,
      'a provider-null row has no activation fact and says so',
    );
  });

  it('leaves the row itself untouched — reading entitlements writes nothing', async () => {
    const userId = await seededUser({
      plan: 'pro', status: 'active', provider: 'paystack', providerState: 'pending',
    });
    const before = await pool.query('SELECT * FROM subscriptions WHERE user_id=$1', [userId]);
    await getBillingState(pool, userId);
    const after = await pool.query('SELECT * FROM subscriptions WHERE user_id=$1', [userId]);
    assert.deepEqual(after.rows, before.rows);
  });
});

describe('billing-state DTO — paymentConfirmed is derived, never client input', () => {
  const base = {
    subscription: {
      id: '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d',
      plan: 'pro' as const,
      status: 'active' as const,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
    },
    mode: 'test' as const,
    entitlements: FREE_ENTITLEMENTS,
    providerStatus: { provider: 'paystack', providerState: 'pending', paymentConfirmed: false as const },
    // A non-commercial operator grant is disclosed when one exists and is
    // always present, so a client never has to tell 'no grant' apart from
    // 'this build does not know about grants'.
    entitlementGrant: null as { plan: 'pro' | 'premium' } | null,
  };

  it('carries a real boolean, because the activation fact can exist', () => {
    // The contract widened from z.literal(false) to z.boolean() for exactly one
    // reason: Billing Step 8's immutable activation fact makes a confirmed
    // payment REPRESENTABLE. Nothing else changed — the API-side test pins the
    // derivation, so no client can supply the value.
    assert.ok(billingStateDtoSchema.safeParse(base).success);
    assert.ok(
      billingStateDtoSchema.safeParse({
        ...base,
        providerStatus: { ...base.providerStatus, paymentConfirmed: true },
      }).success,
      'a derived confirmation is representable',
    );
    assert.ok(
      !billingStateDtoSchema.safeParse({
        ...base,
        providerStatus: { ...base.providerStatus, verified: true },
      }).success,
      'the provider status object is still strict',
    );
    assert.ok(
      !billingStateDtoSchema.safeParse({
        ...base,
        providerStatus: { ...base.providerStatus, paymentConfirmed: 'yes' },
      }).success,
      'it is a boolean, not a string',
    );
  });
});

/* -------------------------------------------------------------------------- */
/* 3. AutomationService.readState                                             */
/* -------------------------------------------------------------------------- */

describe('AutomationService.readState — the execution gate reads the same resolver', () => {
  const automation = (): AutomationService =>
    new AutomationService(pool, new KillSwitchService(pool), new AuditService(pool));

  it('resolves historical premium rows to the premium tier, automation still off', async () => {
    const userId = await seededUser({ plan: 'premium', status: 'active' });
    const state = await automation().readState(userId);
    assert.deepEqual(state.entitlements, getEntitlements('premium', 'active'));
    assert.equal(state.entitlements.canAccessAutomation, false);
  });

  it('resolves provider-backed premium rows to the free tier, automation still off', async () => {
    for (const providerState of PROVIDER_STATES) {
      const userId = await seededUser({
        plan: 'premium', status: 'active', provider: 'paystack', providerState,
      });
      const state = await automation().readState(userId);
      assert.deepEqual(state.entitlements, FREE_ENTITLEMENTS, `provider_state=${providerState ?? 'NULL'}`);
      assert.equal(state.entitlements.canAccessAutomation, false);
    }
  });

  it('a stored live status whose paid-through end has passed resolves to the free tier (Batch B B1)', async () => {
    const userId = await seededUser({
      plan: 'premium', status: 'active', provider: null,
      periodEnd: new Date(Date.now() - 60_000),
    });
    const state = await automation().readState(userId);
    assert.deepEqual(state.entitlements, FREE_ENTITLEMENTS);
    assert.equal(state.entitlements.canAccessAutomation, false);
  });

  it('a live paid-through end keeps the paid tier; the boundary at now() is spent', async () => {
    const live = await seededUser({
      plan: 'premium', status: 'active', provider: null,
      periodEnd: new Date(Date.now() + 3_600_000),
    });
    assert.deepEqual(
      (await automation().readState(live)).entitlements,
      getEntitlements('premium', 'active'),
    );
    const boundary = await seededUser({
      plan: 'premium', status: 'active', provider: null,
      periodEnd: new Date(),
    });
    assert.deepEqual((await automation().readState(boundary)).entitlements, FREE_ENTITLEMENTS);
  });

  it('is unchanged for a user with no subscription row at all', async () => {
    const user = await insertUser(pool, false);
    const state = await automation().readState(user.id);
    assert.deepEqual(state.entitlements, getEntitlements('free', 'active'));
    assert.equal(state.entitlements.canAccessAutomation, false);
    assert.equal(state.automationEnabled, false);
  });

  it('still reports the users.automation_enabled switch verbatim', async () => {
    const userId = await seededUser({
      plan: 'premium', status: 'active', provider: 'paystack', providerState: 'active',
    });
    await pool.query('UPDATE users SET automation_enabled = true WHERE id = $1', [userId]);
    const state = await automation().readState(userId);
    assert.equal(state.automationEnabled, true, 'the switch is read, never rewritten');
    assert.equal(state.entitlements.canAccessAutomation, false, 'and it still grants nothing');
    // The public status therefore stays refused.
    const status = await automation().getStatus(userId);
    assert.equal(status.entitled, false);
    assert.equal(status.effective, false);
    assert.ok(status.reasons.includes('entitlement_not_granted'));
  });
});

/* -------------------------------------------------------------------------- */
/* 4. A real transactional limit reader                                       */
/* -------------------------------------------------------------------------- */

describe('StrategyService.createStrategy — commercial strategy ceilings', () => {
  const strategies = (): StrategyService => new StrategyService(pool, new AuditService(pool));

  async function seedStrategyCount(userId: string, count: number): Promise<void> {
    if (count === 0) return;
    await pool.query(
      `INSERT INTO strategies (user_id, name, description)
       SELECT $1, 'Seeded ' || i, 'fixture' FROM generate_series(1, $2) i`,
      [userId, count],
    );
  }

  async function strategyCount(userId: string): Promise<number> {
    const result = await pool.query<{ c: number }>(
      'SELECT count(*)::int AS c FROM strategies WHERE user_id=$1', [userId],
    );
    return result.rows[0]!.c;
  }

  it('Starter/free: allows one strategy, refuses the next, and retains existing rows', async () => {
    const userId = await seededUser({ plan: 'free', status: 'active' });
    await strategies().createStrategy(userId, { name: 'Starter strategy' });
    await assert.rejects(
      strategies().createStrategy(userId, { name: 'Over Starter limit' }),
      /up to 1 strategies/,
    );
    assert.equal(await strategyCount(userId), 1);
  });

  it('serializes concurrent Free creations when the account has no subscription row', async () => {
    const user = await insertUser(pool, false);
    const subscription = await pool.query(
      'SELECT 1 FROM subscriptions WHERE user_id = $1', [user.id],
    );
    assert.equal(subscription.rowCount, 0, 'the ordinary Free account has no subscription row');

    const results = await Promise.allSettled([
      strategies().createStrategy(user.id, { name: 'Concurrent Free A' }),
      strategies().createStrategy(user.id, { name: 'Concurrent Free B' }),
    ]);
    const created = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    assert.equal(created.length, 1, 'only one concurrent request may use the Free allowance');
    assert.equal(rejected.length, 1);
    assert.match(String((rejected[0] as PromiseRejectedResult).reason), /up to 1 strategies/);
    assert.equal(await strategyCount(user.id), 1, 'the persisted count must not exceed Free');
  });

  it('pending provider-backed Pro checkout remains Starter-sized until activation', async () => {
    const userId = await seededUser({
      plan: 'pro', status: 'active', provider: 'paystack', providerState: 'pending',
    });
    await seedStrategyCount(userId, 1);
    await assert.rejects(
      strategies().createStrategy(userId, { name: 'Unpaid checkout strategy' }),
      /up to 1 strategies/,
    );
    assert.equal(await strategyCount(userId), 1);
  });

  it('activated/historical Pro: allows the fifth strategy and refuses a sixth', async () => {
    const userId = await seededUser({ plan: 'pro', status: 'active' });
    await seedStrategyCount(userId, 4);
    await strategies().createStrategy(userId, { name: 'Pro strategy five' });
    await assert.rejects(
      strategies().createStrategy(userId, { name: 'Over Pro limit' }),
      /up to 5 strategies/,
    );
    assert.equal(await strategyCount(userId), 5);
  });

  it('Elite: does not retain the old 1,000-strategy cap', async () => {
    const userId = await seededUser({ plan: 'premium', status: 'active' });
    await seedStrategyCount(userId, 1_000);
    await strategies().createStrategy(userId, { name: 'Elite strategy 1001' });
    assert.equal(await strategyCount(userId), 1_001);
  });
});

/* -------------------------------------------------------------------------- */
/* 5. Static boundaries                                                       */
/* -------------------------------------------------------------------------- */

describe('static boundaries — the plan matrix stays provider-agnostic', () => {
  const ENTITLEMENTS = read(CORE_SRC, 'billing', 'entitlements.ts');
  const RESOLUTION = read(CORE_SRC, 'billing', 'entitlement-resolution.ts');

  it('entitlements.ts imports only the internal plan vocabulary', () => {
    assert.deepEqual(importsOf(ENTITLEMENTS), ['@veltrixeye/contracts']);
  });

  it('entitlements.ts contains no provider, catalogue or commercial logic', () => {
    assert.doesNotMatch(
      codeOnly(ENTITLEMENTS),
      /catalogue|provider|paystack|commercial|webhook|verify/i,
      'no provider or catalogue input reaches the plan matrix',
    );
  });

  it('getEntitlements keeps its exact provider-agnostic signature', () => {
    assert.match(
      ENTITLEMENTS,
      /export function getEntitlements\(plan: UserPlan, status: string\): Entitlements \{/,
    );
    assert.doesNotMatch(codeOnly(ENTITLEMENTS), /resolveEntitlements/);
  });

  it('the resolver is the only bridge, and it delegates rather than restating limits', () => {
    // It reaches the matrix and nothing else: the paid policy is now stated
    // once, in `resolvePaidTier`, so the resolver no longer needs the free tier
    // object itself — only `getEntitlements` and the contracts vocabulary.
    assert.deepEqual(importsOf(RESOLUTION).sort(), ['@veltrixeye/contracts', './entitlements.js'].sort());
    assert.match(codeOnly(RESOLUTION), /if \(provider !== null\) \{/);
    assert.match(codeOnly(RESOLUTION), /if \(activated !== true\) return 'free';/);
    assert.match(codeOnly(RESOLUTION), /return activated === true \? 'free' : plan;/);
    assert.match(
      codeOnly(RESOLUTION),
      /return getEntitlements\(resolvePaidTier\(plan, provider, activated\), status\);/,
    );
    assert.match(codeOnly(RESOLUTION), /if \(grantedPlan != null\) return getEntitlements\(grantedPlan, status\);/);
    // No second matrix: the resolver declares no limit of its own.
    assert.doesNotMatch(
      codeOnly(RESOLUTION),
      /maxStrategies|maxBacktestsPerMonth|maxAlertsPerMonth|maxSavedSetups|canAccess|\b\d+\b/,
      'the resolver must not restate a single entitlement value',
    );
    // No payment confirmation, no I/O, no provider adapter.
    assert.doesNotMatch(
      codeOnly(RESOLUTION),
      /paystack|fetch|http|query|INSERT|UPDATE|SELECT|confirmed|verified/i,
      'the resolver performs no I/O and confirms no payment',
    );
  });

  it('every production entitlement reader selects provider and uses the resolver', () => {
    const readers = [
      path.join(CORE_SRC, 'billing', 'subscriptions.ts'),
      path.join(CORE_SRC, 'strategies', 'strategies.ts'),
      path.join(CORE_SRC, 'setups', 'service.ts'),
      path.join(CORE_SRC, 'alerts', 'service.ts'),
      path.join(CORE_SRC, 'backtest', 'service.ts'),
      path.join(CORE_SRC, 'scanner', 'service.ts'),
      path.join(CORE_SRC, 'execution', 'automation.ts'),
      path.join(REPO_ROOT, 'apps', 'api', 'src', 'routes', 'scanner.ts'),
    ];
    for (const file of readers) {
      const code = codeOnly(read(file));
      assert.match(code, /resolveEntitlements\(/, `${path.relative(REPO_ROOT, file)} must use the resolver`);
      assert.match(code, /provider/, `${path.relative(REPO_ROOT, file)} must read the provider column`);
      assert.doesNotMatch(code, /getEntitlements\(/, `${path.relative(REPO_ROOT, file)} must not bypass the gate`);
    }
  });

  it('no production module outside the entitlement layer calls getEntitlements directly', () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.tsx')) continue;
        const relative = path.relative(REPO_ROOT, full);
        if (relative.includes('billing/entitlements.ts') ||
            relative.includes('billing/entitlement-resolution.ts')) continue;
        if (/getEntitlements\s*\(/.test(codeOnly(read(full)))) offenders.push(relative);
      }
    };
    for (const root of [path.join(CORE_SRC), path.join(REPO_ROOT, 'apps', 'api', 'src'), path.join(REPO_ROOT, 'apps', 'web')]) {
      walk(root);
    }
    assert.deepEqual(offenders, [], 'every reader goes through resolveEntitlements');
  });

  it('adds 0034–0041 additively, leaving 0001–0033 untouched', () => {
    const files = readdirSync(MIGRATIONS_DIR).sort();
    assert.equal(files.length, 47, `unexpected migration set: ${files.join(', ')}`);
    assert.equal(files[0], '0001_identity_and_audit.sql');
    assert.equal(files[files.length - 1], '0047_operator_reconciliation_receipt_binding.sql');
  });

  it('leaves the checkout INSERT shape and the pricing lock untouched', () => {
    const checkout = read(CORE_SRC, 'billing', 'checkout.ts');
    assert.match(checkout, /VALUES \(\$1,\$2,'active',\$3,\$4,'USD','paystack',\$5,'pending',\$6\)/);
    assert.match(checkout, /locked_pricing_snapshot_id/);
    assert.match(checkout, /ON CONFLICT \(user_id\) DO NOTHING/);
    assert.doesNotMatch(codeOnly(checkout), /resolveEntitlements|getEntitlements|FREE_ENTITLEMENTS/,
      'checkout still never resolves an entitlement');
  });

  it('receipt is still not confirmation: the Step 5.2 receiver grants nothing', () => {
    const billingRoute = read(REPO_ROOT, 'apps', 'api', 'src', 'routes', 'billing.ts');
    // Code only: prose must not satisfy (or trip) the checks. The route file
    // still contains NO confirmation/verification authority of its own.
    // Step 7 adds the payment-evidence verification route (POST /api/billing/verify). It is
    // evidence-only and does not itself grant entitlements: the grant pins below
    // still enforce that. The route file therefore now contains verify/confirm
    // only for that evidence boundary.
    assert.match(codeOnly(billingRoute), /verify/);
    const writes = [...billingRoute.matchAll(/app\.(post|put|patch|delete)\s*\(\s*'([^']+)'/g)]
      .map((match) => [match[1], match[2]]);
    // Later-billing-PR #7 added exactly ONE sanctioned write route: the
    // verification + synchronization trigger. Billing Step 6 added exactly one
    // more: customer provisioning. Billing Step 7 adds one more: payment-evidence
    // verification (POST /api/billing/verify). Batch B adds one more: non-immediate
    // cancellation (POST /api/billing/cancel) — stops future renewals only. Nothing else.
    assert.deepEqual(writes, [
      ['post', '/api/billing/checkout'], ['post', '/api/billing/sync'], ['post', '/api/billing/customer'], ['post', '/api/billing/verify'], ['post', '/api/billing/cancel'],
    ], 'no billing write route beyond checkout + the PR #7 sync trigger + Step 6 customer provisioning + Step 7 verify + the Batch B non-immediate cancel');

    // Billing Step 6: customer provisioning is identity bookkeeping only. It
    // resolves no entitlement, never touches subscriptions or users, grants
    // nothing, and its only write target is billing_customers.
    const customersCore = codeOnly(read(REPO_ROOT, 'packages', 'core', 'src', 'billing', 'customers.ts'));
    assert.doesNotMatch(customersCore, /resolveEntitlements|getEntitlements|FREE_ENTITLEMENTS/);
    assert.doesNotMatch(customersCore, /canAccessAutomation|grantsExecution:\s*true|entitlementsChanged:\s*true/);
    assert.doesNotMatch(customersCore, /paymentConfirmed/);
    assert.doesNotMatch(customersCore, /\b(UPDATE|INSERT\s+INTO|DELETE\s+FROM)\s+(subscriptions|users|billing_provider_events|billing_provider_plans|billing_pricing_snapshots)\b/i);
    // (`ON CONFLICT … DO UPDATE SET` is the same statement's upsert clause.)
    const customerWrites = [...customersCore.matchAll(/\b(?<!DO\s)(?:UPDATE|INSERT\s+INTO|DELETE\s+FROM)\s+(\w+)/gi)].map((m) => m[1]);
    assert.deepEqual(customerWrites, ['billing_customers'], 'exactly one write statement, into billing_customers');
    assert.match(customersCore, /ON CONFLICT \(provider, user_id\) DO UPDATE/);
    assert.match(customersCore, /WHERE billing_customers\.status = 'unprovisioned'/, 'a provisioned row is never overwritten');

    // The PR #7 sync service may move status only through the canonical
    // mapping — it never writes `plan`, never resolves an entitlement and
    // never grants execution.
    const syncCore = codeOnly(read(REPO_ROOT, 'packages', 'core', 'src', 'billing', 'sync.ts'));
    assert.doesNotMatch(syncCore, /resolveEntitlements|getEntitlements|FREE_ENTITLEMENTS/);
    assert.doesNotMatch(syncCore, /canAccessAutomation|grantsExecution:\s*true/);
    const setClauses = [...syncCore.matchAll(/UPDATE\s+subscriptions\s+SET([\s\S]*?)WHERE/gi)];
    assert.equal(setClauses.length, 1, 'exactly one subscriptions UPDATE');
    assert.doesNotMatch(setClauses[0]![1]!, /\bplan\b/, 'sync never writes plan');
    assert.match(syncCore, /SUBSCRIPTION_STATUS_FOR_PROVIDER_STATE/);

    // Billing Step 5.2 added the webhook RECEIVER at exactly one sanctioned
    // place (apps/api/src/billing-webhook.ts + core's billing/webhook.ts).
    // Part 2 permits one post-ledger identity-metadata update only: bind the
    // already-normalized subscription code and bump state_version. Neither the
    // route nor the receiver may change lifecycle, entitlement, or sync state.
    const receiverRoute = read(REPO_ROOT, 'apps', 'api', 'src', 'billing-webhook.ts');
    const receiverCore = read(REPO_ROOT, 'packages', 'core', 'src', 'billing', 'webhook.ts');
    for (const source of [receiverRoute, receiverCore]) {
      assert.doesNotMatch(source, /resolveEntitlements|getEntitlements|FREE_ENTITLEMENTS/);
      assert.doesNotMatch(source, /canAccessAutomation|grantsExecution:\s*true/);
    }
    assert.doesNotMatch(receiverRoute, /UPDATE\s+subscriptions/i, 'the API route never writes subscriptions');

    const receiverCoreCode = codeOnly(receiverCore);
    const subscriptionUpdates = [...receiverCoreCode.matchAll(/UPDATE\s+subscriptions\s+SET([\s\S]*?)WHERE/gi)];
    assert.equal(subscriptionUpdates.length, 1, 'the receiver has exactly one approved subscription metadata update');
    const bindingColumns = [...subscriptionUpdates[0]![1]!.matchAll(/([\w]+)\s*=/g)]
      .map((match) => match[1]!)
      .sort();
    assert.deepEqual(bindingColumns, ['provider_subscription_code', 'state_version'],
      'the receiver may bind only the subscription code and advance its CAS version');
    assert.match(receiverCoreCode,
      /WHERE id = \$1\s+AND user_id = \$2\s+AND provider = \$4\s+AND provider_subscription_code IS NULL\s+AND \(provider_subscription_id IS NULL OR provider_subscription_id = \$3\)/,
      'the metadata write remains guarded by resolved row/user/provider identity and existing-id coherence');
    assert.doesNotMatch(receiverCoreCode, /\b(?:INSERT\s+INTO|DELETE\s+FROM)\s+subscriptions\b/i,
      'the receiver cannot create or delete subscription rows');
    const ledgerRecord = receiverCoreCode.indexOf('await this.safeRecord({');
    const codeBinding = receiverCoreCode.indexOf('subscriptionCodeBinding: await this.bindSubscriptionCode(');
    assert.ok(ledgerRecord >= 0 && codeBinding > ledgerRecord,
      'the code-binding write must remain after durable ledger recording');
    // Code only: prose must not satisfy (or trip) the column-name check.
    const billingState = codeOnly(read(REPO_ROOT, 'packages', 'core', 'src', 'billing', 'subscriptions.ts'));
    assert.match(billingState, /paymentConfirmed/, 'paymentConfirmed is still reported');
    assert.match(billingState, /billing_subscription_activations/, 'derived from the durable activation fact');
    assert.doesNotMatch(billingState, /payment_confirmed/, 'there is no payment_confirmed column');

    // Billing Step 8: the activation service is the ONLY writer of an
    // activation fact, holds no provider, moves no subscription column and
    // grants no execution.
    const activation = codeOnly(read(REPO_ROOT, 'packages', 'core', 'src', 'billing', 'activation.ts'));
    assert.doesNotMatch(activation, /resolveEntitlements|getEntitlements|FREE_ENTITLEMENTS/,
      'activation resolves no entitlement of its own');
    assert.doesNotMatch(activation, /canAccessAutomation|grantsExecution:\s*true/);
    assert.doesNotMatch(activation, /verifySubscription|initializeCheckout|findCustomer|synchronizeSubscription/,
      'activation never calls a provider');
    // The ONLY subscription write is the derived paid-through period, guarded
    // IS NULL (write-once), inside the activation transaction. Nothing else —
    // no status, plan, provider state or cancellation columns.
    const updateStatements = activation.match(/UPDATE\s+subscriptions[^;]*?`/gs) ?? [];
    assert.equal(updateStatements.length, 1, 'activation issues exactly one UPDATE subscriptions statement');
    assert.match(updateStatements[0]!, /current_period_start/);
    assert.match(updateStatements[0]!, /current_period_end/);
    assert.doesNotMatch(updateStatements[0]!, /status|plan|provider_state|cancel_at|cancelled_at|state_version\s*=\s*state_version\s*\+\s*1\s*,\s*$/i);
    assert.match(updateStatements[0]!, /current_period_end IS NULL/, 'the derived-period write is IS NULL guarded');
    assert.doesNotMatch(activation, /INSERT\s+INTO\s+subscriptions|DELETE\s+FROM\s+subscriptions/i);
    assert.doesNotMatch(activation, /UPDATE\s+users|INSERT\s+INTO\s+users/i, 'users.plan is never written');
    assert.match(activation, /billing_subscription_activations/);
    assert.match(activation, /recordAuditEvent/);

    const paystackDir = path.join(REPO_ROOT, 'packages', 'providers', 'paystack', 'src');
    for (const entry of readdirSync(paystackDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
      assert.doesNotMatch(read(paystackDir, entry.name), /resolveEntitlements|getEntitlements/,
        `${entry.name} must not touch entitlements`);
    }
  });
});
