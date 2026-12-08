/**
 * Batch B — derived-expiry enforcement at the atomic authorization layer.
 *
 * The trusted paid-through end (`subscriptions.current_period_end`, derived at
 * activation from the server-verified Paystack `paid_at` plus the purchased
 * calendar-month interval) is enforced AT EVERY atomic gate — the M7.4
 * enforcement sites and (via the API) the scanner gates — by the shared
 * `lapseEffectiveStatus` predicate. A live stored status whose trusted end is
 * at or before now is `expired` for entitlement purposes, whatever the row
 * says, and no prior portal read or best-effort write-back is relied on.
 *
 * Every lapsed fixture here keeps `status = 'active'` in the database:
 * activation never rewrites it, the write-back is a separate (failable)
 * convenience, and these gates must not need it. Every lapsed case therefore
 * also asserts the stored row was never coerced by the gate under test.
 *
 * M1 coverage lives in billing-sync-db.test.ts (provider scheduling records
 * 'provider' provenance exactly once, with a single audit row, and replays are
 * fixed points).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';

import type pg from 'pg';
import {
  M5_SCORE_ENGINE_VERSION,
  type StrategyVersionConfig,
} from '@veltrixeye/contracts';
import {
  AuditService,
  AlertService,
  BacktestService,
  CandleStore,
  EvaluationService,
  MIGRATIONS_DIR,
  StrategyService,
  SetupService,
  createPool,
  isDomainError,
  isPaidLifecycleLapsed,
  runMigrations,
  getBillingState,
  readBillingPortalFacts,
  FREE_ENTITLEMENTS,
} from '../src/index.js';
import {
  insertUser,
  seedActivatedSubscription,
} from './helpers/billing-checkout.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DB_PORT = 5500;
const DB_USER = 'test';
const DB_PASSWORD = randomBytes(16).toString('hex');
const DB_NAME = 'veltrixeye_test_lapse_enforcement';

const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Historical grid well before any test wall clock. */
const T0 = 1_700_000_000_000;
/** Detection grid anchor (well after the fixture grid, comfortably in the past). */
const AS_OF = 1_800_000_000_000;
const LAPSED_PAID_AT = () => new Date(Date.now() - 400 * DAY);

/** 16 flat candles + a bearish candle + a bullish engulfing close (long passes). */
type Shape = [number, number, number, number];
const FLAT_16: Shape[] = Array.from({ length: 16 }, () => [100, 100.5, 99.5, 100] as Shape);
const BULLISH_SHAPES: Shape[] = [
  ...FLAT_16,
  [101, 101.2, 100, 100.2],
  [100, 101.5, 99.9, 101.3],
];

const ALWAYS_PASS: StrategyVersionConfig = {
  timeframes: { htf_bias: '1h', setup: '1h', entry: '1h' },
  marketScope: { mode: 'all' },
  sessionFilters: [],
  risk: {
    minRr: 2,
    stopLossMethod: 'fixed',
    stopLossBuffer: 1,
    stopLossBufferUnit: 'pips',
    takeProfitMethod: 'rr',
    tp1Rr: 1,
    tp2Rr: 2,
    tp3Rr: 3,
    minQualityScore: 65,
  },
  filters: [],
  ruleGroups: [
    {
      name: 'Pass',
      logic: 'AND',
      position: 0,
      conditions: [
        {
          conditionType: 'volatility_filter',
          classification: 'required',
          timeframeRole: 'setup',
          params: { metric: 'body_range', period: 2, min: 0 },
          position: 0,
        },
      ],
    },
  ],
} as StrategyVersionConfig;

/** Bullish-engulfing config over a fixed instrument (detection must pass). */
const ENGULF_LONG = {
  timeframes: { htf_bias: '1h', setup: '1h', entry: '1h' },
  marketScope: { mode: 'instruments', instruments: [{ assetClass: 'forex', symbol: 'EURUSD' }] },
  sessionFilters: [],
  risk: {
    minRr: 2,
    stopLossMethod: 'fixed',
    stopLossBuffer: 1,
    stopLossBufferUnit: 'pips',
    takeProfitMethod: 'rr',
    tp1Rr: 1,
    tp2Rr: 2,
    tp3Rr: 3,
    minQualityScore: 65,
  },
  filters: [],
  ruleGroups: [
    {
      name: 'entry',
      logic: 'AND',
      position: 0,
      conditions: [
        {
          conditionType: 'engulfing_candle',
          classification: 'required',
          timeframeRole: 'setup',
          params: { direction: 'bullish' },
          position: 0,
        },
      ],
    },
  ],
} as unknown as StrategyVersionConfig;

let stopDb: () => Promise<void>;
let pool: pg.Pool;
let strategies: StrategyService;
let backtests: BacktestService;
let alerts: AlertService;
let setups: SetupService;
let evaluation: EvaluationService;
let candles: CandleStore;

before(async () => {
  const dataDir = path.join(REPO_ROOT, '.test', 'pg-lapse-enforcement');
  rmSync(dataDir, { recursive: true, force: true });
  const db = await startEmbeddedPostgres({
    dataDir,
    port: DB_PORT,
    user: DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME,
  });
  stopDb = db.stop;
  pool = createPool({ databaseUrl: db.dbUrl });
  await runMigrations(pool, MIGRATIONS_DIR);

  const audit = new AuditService(pool);
  strategies = new StrategyService(pool, audit);
  candles = new CandleStore(pool);
  evaluation = new EvaluationService(pool, strategies, candles);
  setups = new SetupService(pool, evaluation, candles);
  backtests = new BacktestService(pool, strategies, candles);
  alerts = new AlertService(pool, strategies);
}, { timeout: 180_000 });

after(async () => {
  await pool?.end();
  await stopDb?.();
});

const storedRow = async (subscriptionId: string) =>
  (await pool.query(
    'SELECT status, current_period_end, cancel_at_period_end FROM subscriptions WHERE id = $1',
    [subscriptionId],
  )).rows[0]! as { status: string; current_period_end: Date | null; cancel_at_period_end: boolean };

/** A pro row activated long enough ago that the derived paid-through end is in the past. */
async function freshLapsedPro(): Promise<{ userId: string; subscriptionId: string }> {
  const user = await insertUser(pool, true);
  const seeded = await seedActivatedSubscription(pool, user.id, {
    cataloguePlan: 'pro',
    paidAt: LAPSED_PAID_AT(),
  });
  return { userId: user.id, subscriptionId: seeded.subscriptionId };
}

/** A pro row whose derived paid-through end is in the future (default paid_at = now). */
async function freshLivePro(): Promise<{ userId: string; subscriptionId: string }> {
  const user = await insertUser(pool, true);
  const seeded = await seedActivatedSubscription(pool, user.id, { cataloguePlan: 'pro' });
  return { userId: user.id, subscriptionId: seeded.subscriptionId };
}

async function publishedStrategy(
  owner: string,
  config: StrategyVersionConfig = ALWAYS_PASS,
): Promise<{ strategyId: string; versionId: string; instrumentId: string }> {
  const detail = await strategies.createStrategy(owner, {
    name: `Lapse fixture ${randomBytes(4).toString('hex')}`,
    version: config,
  });
  const draft = detail.versions[0]!;
  const published = await strategies.publishVersion(owner, detail.id, draft.id);
  const instrument = await candles.resolveInstrument('forex', 'EURUSD');
  assert.ok(instrument, 'EURUSD resolves');
  return { strategyId: detail.id, versionId: published.id, instrumentId: instrument.id };
}

async function seedCandles(instrumentId: string, shape: Shape[] = BULLISH_SHAPES, anchor: number = AS_OF): Promise<void> {
  const candleRows = shape.map(([open, high, low, close], idx) => ({
    time: anchor - (shape.length - idx) * HOUR,
    open,
    high,
    low,
    close,
    volume: null,
  }));
  const upserted = await candles.upsertCandles({
    instrumentId,
    timeframe: '1h',
    providerSlug: 'test-fixture',
    candles: candleRows,
  });
  assert.equal(upserted, shape.length);
}

const backtestArgs = (
  owner: { userId: string; strategyId: string; versionId: string },
  index: number,
) => ({
  userId: owner.userId,
  strategyId: owner.strategyId,
  versionId: owner.versionId,
  instrument: { assetClass: 'forex', symbol: 'EURUSD' },
  direction: 'both' as const,
  from: T0 + (2 + index) * HOUR,
  to: T0 + (10 + index) * HOUR,
});

async function seedMonthBacktests(args: {
  userId: string; strategyId: string; versionId: string; instrumentId: string; count: number;
}): Promise<void> {
  await pool.query(
    `INSERT INTO backtest_runs (
       user_id, strategy_id, strategy_version_id, instrument_id, direction,
       engine_version, from_ms, to_ms, exit_policy, cost_policy, config_hash, status
     )
     SELECT $1, $2, $3, $4, 'long', 'fixture-engine', 1000 + i, 2000 + i,
            '{}', '{}', md5('lapse' || i::text) || md5('fix' || i::text), 'completed'
     FROM generate_series(1, $5::int) AS i`,
    [args.userId, args.strategyId, args.versionId, args.instrumentId, args.count],
  );
}

/**
 * `count` confirmed setups owned (through the strategy) by `userId`, each with
 * one `confirmed` alert — a fixture that saturates the monthly alert cap.
 * Distinct `as_of_ms` values keep the setups unique.
 */
async function seedConfirmedSetupsWithAlerts(args: {
  userId: string; strategyId: string; versionId: string; instrumentId: string; count: number;
}): Promise<void> {
  await pool.query(
    `WITH seeded AS (
       INSERT INTO setups (strategy_version_id, instrument_id, state, direction, detected_at, as_of_ms,
                          entry_price, stop_loss_price, metadata)
       SELECT $1, $2, 'confirmed', 'long', now() - (i || ' seconds')::interval, $3::bigint + i,
              100, 98, '{}'::jsonb
         FROM generate_series(1, $4::int) AS i
        WHERE NOT EXISTS (
          SELECT 1 FROM setups WHERE strategy_version_id = $1 AND as_of_ms = $3::bigint + i
        )
       RETURNING id
     )
     INSERT INTO alerts (user_id, setup_id, strategy_id, strategy_version_id, instrument_id, direction,
                         trigger_state, quality_score, min_quality_score, title, body)
     SELECT $5, seeded.id, $6, $1, $2, 'long', 'confirmed', 85, 65, 'fixture alert', '{}'::jsonb
       FROM seeded`,
    [args.versionId, args.instrumentId, T0, args.count, args.userId, args.strategyId],
  );
}

/** One confirmed setup + its M5 score row at the detection anchor (85/B — above the 65 gate). */
async function seedTargetSetup(args: {
  strategyId: string; versionId: string; instrumentId: string; asOfMs: number;
}): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO setups (strategy_version_id, instrument_id, state, direction, detected_at, as_of_ms,
                        entry_price, stop_loss_price, metadata)
     VALUES ($1, $2, 'confirmed', 'long', now(), $3, 100, 98, '{}'::jsonb)
     RETURNING id`,
    [args.versionId, args.instrumentId, args.asOfMs],
  );
  const setupId = rows[0]!.id;
  await pool.query(
    `INSERT INTO setup_scores (setup_id, engine_version, total, grade, components, as_of_ms)
     VALUES ($1, $2, 85, 'B', '{}'::jsonb, $3)`,
    [setupId, M5_SCORE_ENGINE_VERSION, args.asOfMs],
  );
  return setupId;
}

describe('Batch B — strategies gate enforces the derived lapse', () => {
  it('a lapsed paid row enforces FREE limits even though the stored status remains active', async () => {
    const { userId, subscriptionId } = await freshLapsedPro();
    const before = await storedRow(subscriptionId);
    assert.equal(before.status, 'active', 'the fixture row stays stored-active');

    await strategies.createStrategy(userId, { name: 'Lapsed pro strategy one' });
    await assert.rejects(
      strategies.createStrategy(userId, { name: 'Lapsed pro strategy two' }),
      /up to 1 strategies/,
    );
    const after = await storedRow(subscriptionId);
    assert.equal(after.status, 'active', 'the gate derived the lapse; it did not coerce the stored row');
  });

  it('a live paid row keeps the pro limit', async () => {
    const { userId } = await freshLivePro();
    for (let i = 1; i <= 5; i += 1) {
      await strategies.createStrategy(userId, { name: `Live pro strategy ${i}` });
    }
    await assert.rejects(
      strategies.createStrategy(userId, { name: 'Live pro strategy six' }),
      /up to 5 strategies/,
    );
  });

  it('boundary: an end at exactly now() is spent; an end one hour ahead is not', async () => {
    const live = await freshLivePro();
    await strategies.createStrategy(live.userId, { name: 'Boundary strategy one' });
    await pool.query(
      'UPDATE subscriptions SET current_period_end = now() WHERE id = $1',
      [live.subscriptionId],
    );
    await assert.rejects(
      strategies.createStrategy(live.userId, { name: 'Boundary strategy two' }),
      /up to 1 strategies/,
      'an end at exactly now() is spent',
    );
    const afterBoundary = await storedRow(live.subscriptionId);
    assert.equal(afterBoundary.status, 'active', 'the boundary rejection derived the lapse in-gate');
    await pool.query(
      `UPDATE subscriptions SET current_period_end = now() + interval '1 hour' WHERE id = $1`,
      [live.subscriptionId],
    );
    await strategies.createStrategy(live.userId, { name: 'Boundary strategy two (still paid)' });
  });

  it('concurrent creates at the free boundary with a lapsed row admit at most the free cap', async () => {
    const { userId } = await freshLapsedPro();
    const settled = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        strategies.createStrategy(userId, { name: `Concurrent lapse ${i}` }),
      ),
    );
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'the free cap is 1 and the lapsed row grants no pro slot');
    assert.equal(rejected.length, 7);
    for (const r of rejected) {
      assert.equal(r.status, 'rejected');
      assert.ok(
        isDomainError((r as PromiseRejectedResult).reason)
          && ((r as PromiseRejectedResult).reason as { code: string }).code === 'forbidden',
        String((r as PromiseRejectedResult).reason),
      );
    }
    const { rows } = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM strategies WHERE user_id = $1',
      [userId],
    );
    assert.equal(rows[0]!.n, 1);
  });
});

describe('Batch B — backtests gate enforces the derived lapse', () => {
  it('a lapsed paid row is held to the FREE monthly cap at the atomic gate', async () => {
    const owner = await freshLapsedPro();
    const fixture = await publishedStrategy(owner.userId);
    await seedCandles(fixture.instrumentId);
    await seedMonthBacktests({ ...owner, ...fixture, count: 100 });
    await assert.rejects(
      backtests.createBacktest(backtestArgs({ ...owner, ...fixture }, 0)),
      (error: unknown) => {
        assert.ok(isDomainError(error) && error.code === 'forbidden', String(error));
        assert.match(error.message, /up to 100 backtests per month/);
        return true;
      },
    );
    const after = await storedRow(owner.subscriptionId);
    assert.equal(after.status, 'active', 'the gate derived the lapse; it did not coerce the stored row');
  });

  it('a live paid row is not held to the free cap', async () => {
    const owner = await freshLivePro();
    const fixture = await publishedStrategy(owner.userId);
    await seedCandles(fixture.instrumentId);
    await seedMonthBacktests({ ...owner, ...fixture, count: 100 });
    const created = await backtests.createBacktest(backtestArgs({ ...owner, ...fixture }, 0));
    assert.equal(created.created, true);
  });

  it('concurrent creates at the FREE boundary with a lapsed row consume exactly one slot', async () => {
    const owner = await freshLapsedPro();
    const fixture = await publishedStrategy(owner.userId);
    await seedCandles(fixture.instrumentId);
    await seedMonthBacktests({ ...owner, ...fixture, count: 99 });
    const settled = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        backtests.createBacktest(backtestArgs({ ...owner, ...fixture }, i)),
      ),
    );
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'only one of the remaining free slots may be consumed');
    for (const r of rejected) {
      assert.equal(r.status, 'rejected');
      assert.ok(isDomainError((r as PromiseRejectedResult).reason));
    }
    assert.equal(await backtests.countBacktestsThisMonth(owner.userId), 100);
  });

  it('boundary: an end at exactly now() is spent at the backtest gate', async () => {
    const owner = await freshLivePro();
    const fixture = await publishedStrategy(owner.userId);
    await seedCandles(fixture.instrumentId);
    await seedMonthBacktests({ ...owner, ...fixture, count: 100 });
    await pool.query(
      'UPDATE subscriptions SET current_period_end = now() WHERE id = $1',
      [owner.subscriptionId],
    );
    await assert.rejects(
      backtests.createBacktest(backtestArgs({ ...owner, ...fixture }, 0)),
      /up to 100 backtests per month/,
    );
  });
});

describe('Batch B — alerts gate enforces the derived lapse', () => {
  it('a lapsed paid row is held to the FREE monthly cap at the atomic gate', async () => {
    const owner = await freshLapsedPro();
    const fixture = await publishedStrategy(owner.userId);
    await seedConfirmedSetupsWithAlerts({ ...owner, ...fixture, count: 1000 });
    const target = await seedTargetSetup({ ...fixture, asOfMs: T0 + 10_000 });
    await assert.rejects(
      alerts.generateAlert({ userId: owner.userId, setupId: target }),
      (error: unknown) => {
        assert.ok(isDomainError(error) && error.code === 'forbidden', String(error));
        assert.match(error.message, /up to 1000 alerts per month/);
        return true;
      },
    );
  });

  it('a live paid row is not held to the free cap', async () => {
    const owner = await freshLivePro();
    const fixture = await publishedStrategy(owner.userId);
    await seedConfirmedSetupsWithAlerts({ ...owner, ...fixture, count: 1000 });
    const target = await seedTargetSetup({ ...fixture, asOfMs: T0 + 20_000 });
    const created = await alerts.generateAlert({ userId: owner.userId, setupId: target });
    assert.equal(created.created, true);
  });

  it('boundary: an end at exactly now() is spent at the alerts gate', async () => {
    const owner = await freshLivePro();
    const fixture = await publishedStrategy(owner.userId);
    await seedConfirmedSetupsWithAlerts({ ...owner, ...fixture, count: 1000 });
    const target = await seedTargetSetup({ ...fixture, asOfMs: T0 + 30_000 });
    await pool.query(
      'UPDATE subscriptions SET current_period_end = now() WHERE id = $1',
      [owner.subscriptionId],
    );
    await assert.rejects(
      alerts.generateAlert({ userId: owner.userId, setupId: target }),
      /up to 1000 alerts per month/,
    );
  });

  it('concurrent generations at the FREE boundary with a lapsed row admit at most the free cap', async () => {
    const owner = await freshLapsedPro();
    const fixture = await publishedStrategy(owner.userId);
    await seedConfirmedSetupsWithAlerts({ ...owner, ...fixture, count: 999 });
    const targets = await Promise.all(
      [11, 12, 13, 14].map((i) => seedTargetSetup({ ...fixture, asOfMs: T0 + 40_000 + i })),
    );
    const settled = await Promise.allSettled(
      targets.map((setupId) => alerts.generateAlert({ userId: owner.userId, setupId })),
    );
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'the last free alert slot is consumed exactly once');
    assert.equal(rejected.length, 3);
    const { rows } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM alerts WHERE user_id = $1 AND created_at >= date_trunc('month', now())`,
      [owner.userId],
    );
    assert.equal(rows[0]!.n, 1000);
  });
});

describe('Batch B — setups gate enforces the derived lapse', () => {
  /** 1000 owned confirmed fixtures saturating the FREE saved-setups cap. */
  const seedOwnedFixtures = (versionId: string, instrumentId: string) =>
    pool.query(
      `INSERT INTO setups (strategy_version_id, instrument_id, state, direction, detected_at, as_of_ms,
                          entry_price, stop_loss_price, metadata)
       SELECT $1, $2, 'confirmed', 'long', now() - (i || ' seconds')::interval, $3::bigint + i,
              100, 98, '{}'::jsonb
         FROM generate_series(1, 1000) AS i
       ON CONFLICT (strategy_version_id, instrument_id, direction, as_of_ms) DO NOTHING`,
      [versionId, instrumentId, T0],
    );

  const detectLong = (owner: { userId: string; strategyId: string; versionId: string }) =>
    setups.detect({
      userId: owner.userId,
      strategyId: owner.strategyId,
      versionId: owner.versionId,
      assetClass: 'forex',
      symbol: 'EURUSD',
      direction: 'long',
      asOf: AS_OF,
    });

  it('a lapsed paid row is held to the FREE saved-setups cap at the atomic gate', async () => {
    const owner = await freshLapsedPro();
    const fixture = await publishedStrategy(owner.userId, ENGULF_LONG);
    await seedCandles(fixture.instrumentId);
    await seedOwnedFixtures(fixture.versionId, fixture.instrumentId);
    await assert.rejects(
      detectLong({ ...owner, ...fixture }),
      (error: unknown) => {
        assert.ok(isDomainError(error) && error.code === 'forbidden', String(error));
        assert.match(error.message, /up to 1000 saved setups/);
        return true;
      },
    );
  });

  it('a live paid row is not held to the free cap', async () => {
    const owner = await freshLivePro();
    const fixture = await publishedStrategy(owner.userId, ENGULF_LONG);
    await seedCandles(fixture.instrumentId);
    await seedOwnedFixtures(fixture.versionId, fixture.instrumentId);
    const result = await detectLong({ ...owner, ...fixture });
    assert.equal(result.detections[0]!.qualified, true);
  });

  it('boundary: an end at exactly now() is spent at the setups gate', async () => {
    const owner = await freshLivePro();
    const fixture = await publishedStrategy(owner.userId, ENGULF_LONG);
    await seedCandles(fixture.instrumentId);
    await seedOwnedFixtures(fixture.versionId, fixture.instrumentId);
    await pool.query(
      'UPDATE subscriptions SET current_period_end = now() WHERE id = $1',
      [owner.subscriptionId],
    );
    await assert.rejects(
      detectLong({ ...owner, ...fixture }),
      /up to 1000 saved setups/,
    );
  });
});

describe('Batch B — the shared predicate and the write-back failure path', () => {
  it('a failed lapse write-back widens nothing, and reads derive the lapse', async () => {
    // Reject the exact statement the best-effort write-back performs
    // (live lifecycle -> 'expired'); every other statement succeeds.
    await pool.query(`
      CREATE OR REPLACE FUNCTION test_reject_lapse() RETURNS trigger AS $$
      BEGIN
        IF NEW.status = 'expired' AND OLD.status IS DISTINCT FROM 'expired' THEN
          RAISE EXCEPTION 'simulated lapse write-back failure';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await pool.query(
      `CREATE TRIGGER test_reject_lapse BEFORE UPDATE ON subscriptions
         FOR EACH ROW EXECUTE FUNCTION test_reject_lapse()`,
    );
    try {
      const owner = await freshLapsedPro();

      // The read derives the lapse even though the write-back fails.
      const state = await getBillingState(pool, owner.userId);
      assert.equal(state.subscription.status, 'expired');
      assert.deepEqual(state.entitlements, FREE_ENTITLEMENTS);

      // The atomic gate enforces it with no write-back at all: the stored row
      // is still 'active', and the strategy gate still refuses the paid slot.
      const stored = await storedRow(owner.subscriptionId);
      assert.equal(stored.status, 'active', 'the write-back was rejected by the trigger');
      await strategies.createStrategy(owner.userId, { name: 'Failed write-back strategy one' });
      await assert.rejects(
        strategies.createStrategy(owner.userId, { name: 'Failed write-back strategy two' }),
        /up to 1 strategies/,
      );

      // The portal read derives the same lapse without writing anything back.
      const facts = await readBillingPortalFacts(pool, owner.userId);
      assert.equal(facts.lifecycleLive, false);
    } finally {
      await pool.query('DROP TRIGGER IF EXISTS test_reject_lapse ON subscriptions');
      await pool.query('DROP FUNCTION IF EXISTS test_reject_lapse()');
    }
  });

  it('isPaidLifecycleLapsed holds at the exact boundary and on ISO strings', () => {
    const now = new Date('2026-12-07T12:00:00.000Z');
    assert.equal(isPaidLifecycleLapsed('active', '2026-12-07T12:00:00.000Z', now), true);
    assert.equal(isPaidLifecycleLapsed('active', '2026-12-07T12:00:00.001Z', now), false);
    assert.equal(isPaidLifecycleLapsed('trialing', '2026-12-07T11:00:00.000Z', now), true);
    assert.equal(isPaidLifecycleLapsed('past_due', '2026-12-07T11:00:00.000Z', now), true);
    assert.equal(isPaidLifecycleLapsed('active', null, now), false);
    assert.equal(isPaidLifecycleLapsed('expired', '2020-01-01T00:00:00.000Z', now), false);
  });
});
