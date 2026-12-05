/**
 * Setup-alert e-mail noise — "positive setup alerts only".
 *
 * Proves the complete user-facing flow for a scanner run:
 *
 *   scan → setup detection → alert generation → notification preferences →
 *   outbox queue → (worker) provider delivery
 *
 * and that NO user-facing event exists for the scan itself. A completed scan
 * is internal telemetry (scanner_runs, dashboard, monitoring); the only thing
 * a user is e-mailed about is a trading setup their own strategy detected.
 *
 * Harness: real ScannerService, AlertService, NotificationOutbox and
 * NotificationPreferenceService against this suite's OWN embedded database.
 * The only stubs are the M4 detector (which inserts REAL `setups` rows) and
 * the M5 scorer (which inserts REAL `setup_scores` rows) — so every gate,
 * de-duplication and preference decision exercised here is production code.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';

import {
  M5_SCORE_ENGINE_VERSION,
  ProviderError,
  SCANNER_ADVISORY_LOCK_KEY,
  TIMEFRAMES,
  userNotificationEventTypeSchema,
  type Candle,
  type MarketDataProvider,
  type NormalizedInstrument,
  type RealtimeCandleStream,
  type RealtimeSubscription,
  type Timeframe,
} from '@veltrixeye/contracts';
import {
  AlertService,
  AuditService,
  CandleStore,
  EvaluationService,
  IngestionService,
  MIGRATIONS_DIR,
  NotificationOutbox,
  NotificationPreferenceService,
  ScannerService,
  StubAlertSender,
  StrategyService,
  UserService,
  createPool,
  checkFreshness,
  createProviderRegistry,
  hashPassword,
  runMigrations,
  type ScoringService,
  type SetupService,
} from '../src/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DB_PORT = 5561; // unique across the suite
const DB_USER = 'test';
const DB_NAME = 'veltrixeye_test_setup_alert_notifications';
const APP_ORIGIN = 'https://app.veltrixeye.test';

const HOUR_MS = 60 * 60_000;
const MIN15_MS = 15 * 60_000;
const HOUR4_MS = 4 * 60 * 60_000;
const PERIOD_MS: Record<string, number> = { '4h': HOUR4_MS, '1h': HOUR_MS, '15m': MIN15_MS };
const ROLE_COUNTS: Record<string, number> = { '4h': 60, '1h': 120, '15m': 120 };

const PASSWORD = 'correct-horse-42';
const uniqueEmail = () => `setupalert_${randomBytes(6).toString('hex')}@example.com`;

function makeCandle(time: number, open = 100, high = 105, low = 95, close = 102, volume: number | null = 1000): Candle {
  return { time, open, high, low, close, volume, state: 'closed' };
}

function makeCandles(count: number, startTime: number, periodMs: number): Candle[] {
  const candles: Candle[] = [];
  for (let i = 0; i < count; i += 1) {
    const time = startTime + i * periodMs;
    candles.push(makeCandle(time, 100 + i * 0.1, 105 + i * 0.1, 95 + i * 0.1, 102 + i * 0.1, 1000));
  }
  return candles;
}

/** A pre-closed, fresh batch ending at the last closed bar before `nowMs`. */
function roleBatch(timeframe: Timeframe, nowMs: number): Candle[] {
  const periodMs = PERIOD_MS[timeframe]!;
  const count = ROLE_COUNTS[timeframe]!;
  const lastClosedOpen = Math.floor(nowMs / periodMs) * periodMs - periodMs;
  return makeCandles(count, lastClosedOpen - (count - 1) * periodMs, periodMs);
}

/** Provider that serves each requested timeframe with an aligned, fresh batch. */
class FixtureProvider implements MarketDataProvider {
  readonly id = 'twelve-data';
  readonly name = 'Fixture Provider';
  readonly capabilities = { historical: true, realtime: false, timeframes: TIMEFRAMES, maxLookbackDays: 2190 };
  public failWith: ProviderError | null = null;

  async getSymbols() {
    return [];
  }

  async getHistoricalCandles(request: { timeframe: Timeframe; to: number }): Promise<Candle[]> {
    if (this.failWith) throw this.failWith;
    return roleBatch(request.timeframe, request.to);
  }

  subscribeRealtime(_sub: RealtimeSubscription): RealtimeCandleStream {
    return {
      [Symbol.asyncIterator]: async function* () {
        /* no realtime stream in tests */
      },
      close: async () => {},
    } as unknown as RealtimeCandleStream;
  }

  async getTradingSessions() {
    return [];
  }

  async getMarketStatus(instrument: NormalizedInstrument) {
    return { instrument, state: 'open' as const };
  }
}

let stopDb: (() => Promise<void>) | undefined;
let pool: ReturnType<typeof createPool>;
let users: UserService;
let strategies: StrategyService;
let candleStore: CandleStore;
let preferences: NotificationPreferenceService;
let outbox: NotificationOutbox;

before(async () => {
  const dataDir = path.join(REPO_ROOT, '.test', 'pg-setup-alert-notifications');
  rmSync(dataDir, { recursive: true, force: true });
  const db = await startEmbeddedPostgres({
    dataDir,
    port: DB_PORT,
    user: DB_USER,
    password: randomBytes(16).toString('hex'),
    database: DB_NAME,
  });
  stopDb = db.stop;
  pool = createPool({ databaseUrl: db.dbUrl });
  await runMigrations(pool, MIGRATIONS_DIR);

  users = new UserService(pool);
  strategies = new StrategyService(pool, new AuditService(pool));
  candleStore = new CandleStore(pool);
  preferences = new NotificationPreferenceService(pool);
  outbox = new NotificationOutbox(pool, { maxAttempts: 5 });
}, { timeout: 180_000 });

after(async () => {
  await pool?.end();
  await stopDb?.();
});

async function makePro(): Promise<{ id: string; email: string }> {
  const user = await users.create({ email: uniqueEmail(), passwordHash: await hashPassword(PASSWORD), name: 'Setup Alerts' });
  await pool.query(
    `INSERT INTO subscriptions (user_id, plan, status) VALUES ($1, 'pro', 'active')
     ON CONFLICT (user_id) DO UPDATE SET plan = EXCLUDED.plan`,
    [user.id],
  );
  return { id: user.id, email: user.email };
}

async function makeStrategy(
  owner: string,
  instruments: Array<{ assetClass: 'forex' | 'commodity' | 'crypto'; symbol: string }>,
): Promise<{ strategyId: string; versionId: string }> {
  const created = await strategies.createStrategy(owner, {
    name: `Setup alerts ${instruments.map((i) => i.symbol).join('+')} ${Date.now()}${Math.random().toString(16).slice(2, 6)}`,
    description: 'Setup-alert notification fixture',
    version: {
      timeframes: { htf_bias: '4h', setup: '1h', entry: '15m' },
      marketScope: { mode: 'instruments', instruments },
      sessionFilters: [],
      risk: {
        minRr: 2,
        stopLossMethod: 'structure',
        stopLossBuffer: 1,
        stopLossBufferUnit: 'pips',
        takeProfitMethod: 'rr',
        tp1Rr: 1,
        tp2Rr: 2,
        tp3Rr: 3,
        minQualityScore: 70,
      },
      filters: [],
      ruleGroups: [
        {
          name: 'Structure',
          logic: 'AND',
          position: 0,
          conditions: [{ conditionType: 'htf_alignment', classification: 'required', timeframeRole: 'htf_bias', params: { direction: 'bullish' }, position: 0 }],
        },
      ],
    },
  });
  const versionId = created.versions[0]!.id;
  await strategies.publishVersion(owner, created.id, versionId);
  await strategies.updateStrategy(owner, created.id, { status: 'active' });
  return { strategyId: created.id, versionId };
}

/** Seed a complete, fresh, closed-only store batch per role timeframe. */
async function seedStore(assetClass: 'forex' | 'commodity' | 'crypto', symbol: string, nowMs: number): Promise<string> {
  const instrument = await candleStore.resolveInstrument(assetClass, symbol);
  assert.ok(instrument, `${assetClass}/${symbol} resolves`);
  for (const timeframe of ['4h', '1h', '15m'] as const) {
    const candles = roleBatch(timeframe, nowMs);
    assert.equal(checkFreshness({ candles, timeframe, nowMs }).fresh, true);
    await candleStore.upsertCandles({ instrumentId: instrument.id, timeframe, providerSlug: 'twelve-data', candles });
  }
  return instrument.id;
}

interface DetectedSetup {
  id: string;
  symbol: string;
  direction: 'long' | 'short';
}

interface HarnessOptions {
  providerFails?: boolean;
  /**
   * Decide, per direction, whether this scan detects a setup. Returning a
   * descriptor inserts a REAL `setups` row at the scan anchor (as the real
   * detector does); returning an existing id replays an unchanged detection.
   */
  detect: (args: { userId: string; direction: 'long' | 'short'; asOf: number; symbol: string }) => Promise<{ setupId: string; created: boolean } | null>;
  appOrigin?: string;
  /** Quality the M5 stub records for a detection (default 85/B, above the gate). */
  score?: { total: number; grade: string };
}

function makeHarness(options: HarnessOptions): ScannerService {
  const provider = new FixtureProvider();
  if (options.providerFails) provider.failWith = new ProviderError('rate_limited', 'fixture: provider rate limited');

  const registry = createProviderRegistry();
  registry.register(provider);

  const ingestion = new IngestionService(pool, registry, candleStore);
  const evaluation = new EvaluationService(pool, strategies, candleStore);
  const alerts = new AlertService(pool, strategies, new StubAlertSender(), outbox, preferences, {
    appOrigin: options.appOrigin ?? APP_ORIGIN,
  });

  // M4 stub: inserts a real setup row (confirmed, with trade levels) for a
  // fresh detection and reports `created: false` for a replay.
  const setups = {
    detect: async (args: { userId: string; versionId: string; asOf: number; direction: 'long' | 'short'; symbol: string }) => {
      const decision = await options.detect({ userId: args.userId, direction: args.direction, asOf: args.asOf, symbol: args.symbol });
      return {
        detections: [
          {
            direction: args.direction,
            qualified: decision !== null,
            setup: decision ? { id: decision.setupId } : null,
            created: decision?.created ?? false,
            failureReasons: decision ? [] : ['fixture: no setup'],
            conditionSummary: { satisfied: decision ? 2 : 0, unsatisfied: decision ? 0 : 1, insufficient_data: 0, unsupported: 0 },
          },
        ],
      };
    },
  } as unknown as SetupService;

  // M5 stub: writes a REAL score row at the detection anchor (quality 85/B —
  // above the version's 70 gate), idempotent per (setup, engine, anchor).
  const scoring = {
    scoreSetup: async (args: { setupId: string; asOf?: number }) => {
      const anchor = args.asOf ?? 0;
      await pool.query(
        `INSERT INTO setup_scores (setup_id, engine_version, total, grade, components, created_at, as_of_ms)
         VALUES ($1, $2, $4, $5, '{}'::jsonb, to_timestamp($3::bigint / 1000.0), $3::bigint)
         ON CONFLICT (setup_id, engine_version, as_of_ms) DO NOTHING`,
        [args.setupId, M5_SCORE_ENGINE_VERSION, String(anchor), String(options.score?.total ?? 85), options.score?.grade ?? 'B'],
      );
      return { created: true };
    },
  } as unknown as ScoringService;

  return new ScannerService(pool, registry, candleStore, ingestion, evaluation, setups, scoring, alerts, {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    maxRetries: 0,
    providerTimeoutMs: 500,
  });
}

async function insertSetup(args: {
  versionId: string;
  instrumentId: string;
  direction: 'long' | 'short';
  asOf: number;
}): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO setups (strategy_version_id, instrument_id, state, direction, detected_at, as_of_ms,
                         entry_price, stop_loss_price, tp1_price, tp2_price, tp3_price)
     VALUES ($1, $2, 'confirmed', $3, to_timestamp($4::bigint / 1000.0), $4::bigint, 2000.5, 1990.25, 2010.75, 2021, 2031.25)
     RETURNING id`,
    [args.versionId, args.instrumentId, args.direction, String(args.asOf)],
  );
  const row = res.rows[0];
  assert.ok(row);
  return row.id;
}

/** Outbox jobs (= what the delivery worker will hand to the e-mail provider). */
async function emailJobs(userId: string): Promise<Array<{ alert_id: string; channel: string; recipient: string; status: string; template: string; payload: Record<string, unknown> }>> {
  const { rows } = await pool.query(
    `SELECT alert_id, channel, recipient, status, template, payload FROM notification_deliveries WHERE user_id = $1 ORDER BY id`,
    [userId],
  );
  return rows as Array<{ alert_id: string; channel: string; recipient: string; status: string; template: string; payload: Record<string, unknown> }>;
}

async function alertsFor(userId: string): Promise<Array<{ id: string; title: string }>> {
  const { rows } = await pool.query(`SELECT id, title FROM alerts WHERE user_id = $1 ORDER BY id`, [userId]);
  return rows as Array<{ id: string; title: string }>;
}

/** The Notification Centre inbox (migration 0041) — must stay empty of scan noise. */
async function inboxRows(userId: string): Promise<Array<{ event_type: string; category: string }>> {
  const { rows } = await pool.query(`SELECT event_type, category FROM notifications WHERE user_id = $1 ORDER BY id`, [userId]);
  return rows as Array<{ event_type: string; category: string }>;
}

async function scannerRunRow(runId: string): Promise<{ status: string; setups_detected: number; alerts_created: number }> {
  const { rows } = await pool.query(
    `SELECT status, setups_detected, alerts_created FROM scanner_runs WHERE id = $1`,
    [runId],
  );
  const row = rows[0];
  assert.ok(row);
  return row as { status: string; setups_detected: number; alerts_created: number };
}

const nowMs = () => Date.now();

describe('Setup-alert e-mail — positive detections only', () => {
  test('the contract has no scan-completion event: it can neither be emitted nor rendered', () => {
    assert.equal(userNotificationEventTypeSchema.safeParse('scan_completed').success, false);
    assert.equal(userNotificationEventTypeSchema.safeParse('strategy_alert').success, true);
  });

  test('(1) a scan that detects zero setups produces no alert, no e-mail job and no inbox row', async () => {
    const owner = await makePro();
    const { strategyId } = await makeStrategy(owner.id, [{ assetClass: 'commodity', symbol: 'XAUUSD' }]);
    const now = nowMs();
    await seedStore('commodity', 'XAUUSD', now);

    const scanner = makeHarness({ detect: async () => null });
    const result = await scanner.triggerScan({ strategyId, force: true, initiatedBy: owner.id, nowMs: now });

    assert.equal(result.run.status, 'completed');
    assert.equal(result.run.setupsDetected, 0);
    assert.equal(result.run.alertsCreated, 0);
    assert.deepEqual(await alertsFor(owner.id), []);
    assert.deepEqual(await emailJobs(owner.id), []);
    assert.deepEqual(await inboxRows(owner.id), []);
  });

  test('(2) one valid setup produces exactly one e-mail job with the setup facts and a view link', async () => {
    const owner = await makePro();
    const { strategyId, versionId } = await makeStrategy(owner.id, [{ assetClass: 'commodity', symbol: 'XAUUSD' }]);
    const now = nowMs();
    const instrumentId = await seedStore('commodity', 'XAUUSD', now);

    const detected: DetectedSetup[] = [];
    const scanner = makeHarness({
      detect: async ({ direction, asOf }) => {
        if (direction !== 'long') return null;
        const setupId = await insertSetup({ versionId, instrumentId, direction: 'long', asOf });
        detected.push({ id: setupId, symbol: 'XAUUSD', direction: 'long' });
        return { setupId, created: true };
      },
    });
    const result = await scanner.triggerScan({ strategyId, force: true, initiatedBy: owner.id, nowMs: now });

    assert.equal(result.run.setupsDetected, 1);
    assert.equal(result.run.alertsCreated, 1);
    assert.equal(detected.length, 1);

    const alerts = await alertsFor(owner.id);
    assert.equal(alerts.length, 1);

    const jobs = await emailJobs(owner.id);
    assert.equal(jobs.length, 1, 'exactly one e-mail job per (setup, trigger state)');
    const job = jobs[0]!;
    assert.equal(job.channel, 'email');
    assert.equal(job.recipient, owner.email, 'the owner’s account e-mail — nobody else’s');
    assert.equal(job.status, 'pending', 'queued for the worker; no provider is contacted inside the scan');
    assert.equal(job.template, 'alert.email.v1');

    const payload = job.payload as { subject: string; text: string; data: Record<string, unknown> };
    assert.ok(payload.subject.includes('XAUUSD (commodity) long setup confirmed'), payload.subject);
    assert.ok(payload.subject.includes('85/100 (B)'), 'quality score and grade');
    const text = payload.text as string;
    assert.match(text, /Timeframe\s+1h/, 'the setup timeframe of the strategy version');
    assert.match(text, /Direction\s+long/);
    assert.match(text, /Entry\s+2000\.50/, 'entry level from the detected setup');
    assert.match(text, /Stop loss\s+1990\.25/);
    assert.match(text, /Take profit 1\s+2010\.75/);
    assert.match(text, /Take profit 2\s+2021\.00/);
    assert.match(text, /Take profit 3\s+2031\.25/);
    assert.match(text, /Quality\s+85\/100 \(grade B\)/);
    assert.ok(text.includes(`View setup: ${APP_ORIGIN}/setups/${detected[0]!.id}`), 'a link to the setup in VeltrixEye');
    assert.ok(!text.includes('scan'), 'nothing about a scan being completed');

    assert.deepEqual(await inboxRows(owner.id), [], 'the scan itself creates no inbox row');
  });

  test('(3) multiple valid setups for one owner produce one e-mail each, with distinct identities', async () => {
    const owner = await makePro();
    const { strategyId, versionId } = await makeStrategy(owner.id, [
      { assetClass: 'commodity', symbol: 'XAUUSD' },
      { assetClass: 'crypto', symbol: 'BTCUSD' },
    ]);
    const now = nowMs();
    const instruments: Record<string, string> = {
      XAUUSD: await seedStore('commodity', 'XAUUSD', now),
      BTCUSD: await seedStore('crypto', 'BTCUSD', now),
    };

    const scanner = makeHarness({
      detect: async ({ direction, asOf, symbol }) => {
        if (direction !== 'long') return null;
        const setupId = await insertSetup({ versionId, instrumentId: instruments[symbol]!, direction: 'long', asOf });
        return { setupId, created: true };
      },
    });
    const result = await scanner.triggerScan({ strategyId, force: true, initiatedBy: owner.id, nowMs: now });

    assert.equal(result.run.setupsDetected, 2);
    assert.equal(result.run.alertsCreated, 2);
    const jobs = await emailJobs(owner.id);
    assert.equal(jobs.length, 2, 'one e-mail per detected setup — not one per scan');
    assert.deepEqual(
      jobs.map((j) => (j.payload as { data: { instrument: { symbol: string } } }).data.instrument.symbol).sort(),
      ['BTCUSD', 'XAUUSD'],
    );
    const keys = new Set(
      (await pool.query<{ k: string }>(`SELECT idempotency_key AS k FROM notification_deliveries WHERE user_id = $1`, [owner.id])).rows.map((r) => r.k),
    );
    assert.equal(keys.size, 2, 'each setup has its own idempotency identity');
  });

  test('(4) a repeated scan of the same unchanged setup never e-mails again', async () => {
    const owner = await makePro();
    const { strategyId, versionId } = await makeStrategy(owner.id, [{ assetClass: 'commodity', symbol: 'XAUUSD' }]);
    const now = nowMs();
    const instrumentId = await seedStore('commodity', 'XAUUSD', now);

    let setupId: string | null = null;
    const scanner = makeHarness({
      detect: async ({ direction, asOf }) => {
        if (direction !== 'long') return null;
        if (setupId) return { setupId, created: false }; // unchanged detection: same setup
        setupId = await insertSetup({ versionId, instrumentId, direction: 'long', asOf });
        return { setupId, created: true };
      },
    });

    const first = await scanner.triggerScan({ strategyId, force: true, initiatedBy: owner.id, nowMs: now });
    assert.equal(first.run.setupsDetected, 1);
    assert.equal(first.run.alertsCreated, 1);
    assert.equal((await emailJobs(owner.id)).length, 1);

    // Second and third scans (forced past the cursor) detect the same setup.
    const second = await scanner.triggerScan({ strategyId, force: true, initiatedBy: owner.id, nowMs: now });
    const third = await scanner.triggerScan({ strategyId, force: true, initiatedBy: owner.id, nowMs: now });
    assert.equal(second.run.setupsDetected, 1, 'the setup is still detected — detection is not suppressed');
    assert.equal(third.run.setupsDetected, 1);
    assert.equal(second.run.alertsCreated, 0, 'no second alert for the same (setup, trigger state)');
    assert.equal(third.run.alertsCreated, 0);

    assert.equal((await alertsFor(owner.id)).length, 1, 'exactly one alert row');
    const jobs = await emailJobs(owner.id);
    assert.equal(jobs.length, 1, 'still exactly one e-mail job after three scans');
    assert.equal(jobs[0]!.status, 'pending');
    assert.deepEqual(await inboxRows(owner.id), []);
  });

  test('(5) a NEW valid setup after an earlier one still triggers its own e-mail', async () => {
    const owner = await makePro();
    const { strategyId, versionId } = await makeStrategy(owner.id, [{ assetClass: 'commodity', symbol: 'XAUUSD' }]);
    const now = nowMs();
    const instrumentId = await seedStore('commodity', 'XAUUSD', now);

    // Real detection semantics (migration 0009): the setup identity is
    // (version, instrument, direction, anchor). The stub keeps one setup per
    // anchor — a new anchor is a NEW setup, the same anchor replays the old one.
    const byAnchor = new Map<number, string>();
    const scanner = makeHarness({
      detect: async ({ direction, asOf }) => {
        if (direction !== 'long') return null;
        const existing = byAnchor.get(asOf);
        if (existing) return { setupId: existing, created: false };
        const setupId = await insertSetup({ versionId, instrumentId, direction: 'long', asOf });
        byAnchor.set(asOf, setupId);
        return { setupId, created: true };
      },
    });

    const first = await scanner.triggerScan({ strategyId, force: true, initiatedBy: owner.id, nowMs: now });
    // Advance the clock by two full setup-timeframe (1h) bars so the second
    // scan is anchored on a different, later bar — deterministic at any
    // wall-clock time the suite happens to start.
    const later = now + 2 * HOUR_MS;
    await seedStore('commodity', 'XAUUSD', later);
    const second = await scanner.triggerScan({ strategyId, force: true, initiatedBy: owner.id, nowMs: later });

    assert.equal(first.run.alertsCreated, 1);
    assert.equal(byAnchor.size, 2, 'the second scan was anchored on a new bar → a new setup');
    assert.equal(second.run.alertsCreated, 1, 'a materially new setup is alerted');
    const jobs = await emailJobs(owner.id);
    assert.equal(jobs.length, 2, 'two distinct setups → two e-mails');
    assert.equal(new Set(jobs.map((j) => j.alert_id)).size, 2, 'each e-mail belongs to its own alert');
    assert.equal((await alertsFor(owner.id)).length, 2);
  });

  test('(6a) one owner’s detection never notifies an unrelated user', async () => {
    const [owner, stranger] = await Promise.all([makePro(), makePro()]);
    const { strategyId, versionId } = await makeStrategy(owner.id, [{ assetClass: 'commodity', symbol: 'XAUUSD' }]);
    const now = nowMs();
    const instrumentId = await seedStore('commodity', 'XAUUSD', now);

    const scanner = makeHarness({
      detect: async ({ direction, asOf }) => {
        if (direction !== 'long') return null;
        const setupId = await insertSetup({ versionId, instrumentId, direction: 'long', asOf });
        return { setupId, created: true };
      },
    });
    await scanner.triggerScan({ strategyId, force: true, initiatedBy: owner.id, nowMs: now });

    assert.equal((await emailJobs(owner.id)).length, 1);
    assert.deepEqual(await emailJobs(stranger.id), [], 'the stranger is not a subscriber to this strategy');
    assert.deepEqual(await alertsFor(stranger.id), []);
    assert.deepEqual(await inboxRows(stranger.id), []);
  });

  test('(6b) per-strategy mute and the M7.3 e-mail opt-out suppress the e-mail; the alert is still recorded', async () => {
    const muted = await makePro();
    const optedOut = await makePro();
    const a = await makeStrategy(muted.id, [{ assetClass: 'commodity', symbol: 'XAUUSD' }]);
    const b = await makeStrategy(optedOut.id, [{ assetClass: 'crypto', symbol: 'BTCUSD' }]);
    const now = nowMs();
    const xau = await seedStore('commodity', 'XAUUSD', now);
    const btc = await seedStore('crypto', 'BTCUSD', now);

    await preferences.upsertStrategy(muted.id, a.strategyId, { muted: true });
    await preferences.upsert(optedOut.id, { channel: 'email', enabled: false });

    const scanner = makeHarness({
      detect: async ({ direction, asOf, symbol }) => {
        if (direction !== 'long') return null;
        const { versionId, instrumentId } = symbol === 'XAUUSD' ? { versionId: a.versionId, instrumentId: xau } : { versionId: b.versionId, instrumentId: btc };
        const setupId = await insertSetup({ versionId, instrumentId, direction: 'long', asOf });
        return { setupId, created: true };
      },
    });
    const runA = await scanner.triggerScan({ strategyId: a.strategyId, force: true, initiatedBy: muted.id, nowMs: now });
    const runB = await scanner.triggerScan({ strategyId: b.strategyId, force: true, initiatedBy: optedOut.id, nowMs: now });

    assert.equal(runA.run.alertsCreated, 1);
    assert.equal(runB.run.alertsCreated, 1);
    assert.equal((await alertsFor(muted.id)).length, 1, 'the alert history is preserved');
    assert.equal((await alertsFor(optedOut.id)).length, 1);
    assert.deepEqual(await emailJobs(muted.id), [], 'strategy muted → no e-mail job');
    assert.deepEqual(await emailJobs(optedOut.id), [], 'e-mail channel opted out → no e-mail job');
  });

  test('(6c) the Notification Centre strategy/e-mail switches (migration 0041) also gate the setup e-mail', async () => {
    const strategyOff = await makePro();
    const emailOff = await makePro();
    const untouched = await makePro();
    const a = await makeStrategy(strategyOff.id, [{ assetClass: 'commodity', symbol: 'XAUUSD' }]);
    const b = await makeStrategy(emailOff.id, [{ assetClass: 'crypto', symbol: 'BTCUSD' }]);
    const c = await makeStrategy(untouched.id, [{ assetClass: 'forex', symbol: 'EURUSD' }]);
    const now = nowMs();
    const xau = await seedStore('commodity', 'XAUUSD', now);
    const btc = await seedStore('crypto', 'BTCUSD', now);
    const xag = await seedStore('forex', 'EURUSD', now);

    await pool.query(`INSERT INTO user_notification_preferences (user_id, strategy_enabled, email_enabled) VALUES ($1, false, true)`, [strategyOff.id]);
    await pool.query(`INSERT INTO user_notification_preferences (user_id, strategy_enabled, email_enabled) VALUES ($1, true, false)`, [emailOff.id]);

    const scanner = makeHarness({
      detect: async ({ direction, asOf, symbol }) => {
        if (direction !== 'long') return null;
        const map: Record<string, { versionId: string; instrumentId: string }> = {
          XAUUSD: { versionId: a.versionId, instrumentId: xau },
          BTCUSD: { versionId: b.versionId, instrumentId: btc },
          EURUSD: { versionId: c.versionId, instrumentId: xag },
        };
        const target = map[symbol]!;
        const setupId = await insertSetup({ versionId: target.versionId, instrumentId: target.instrumentId, direction: 'long', asOf });
        return { setupId, created: true };
      },
    });
    for (const [strategyId, owner] of [
      [a.strategyId, strategyOff.id],
      [b.strategyId, emailOff.id],
      [c.strategyId, untouched.id],
    ] as const) {
      await scanner.triggerScan({ strategyId, force: true, initiatedBy: owner, nowMs: now });
    }

    assert.deepEqual(await emailJobs(strategyOff.id), [], 'strategy category switched off → no setup e-mail');
    assert.deepEqual(await emailJobs(emailOff.id), [], 'e-mail channel switched off → no setup e-mail');
    assert.equal((await emailJobs(untouched.id)).length, 1, 'a user who never touched the settings still gets the e-mail');
    for (const user of [strategyOff, emailOff, untouched]) assert.equal((await alertsFor(user.id)).length, 1, 'alert history is kept regardless of e-mail preference');
  });

  test('(7) a failed scan produces no alert and no e-mail; a lock-skipped tick produces nothing at all', async () => {
    const owner = await makePro();
    // An instrument no other test in this file seeds, so the candle store is
    // empty for it and the scan must ask the provider — which fails for every
    // strategy → the run ends `failed`.
    const { strategyId } = await makeStrategy(owner.id, [{ assetClass: 'forex', symbol: 'GBPUSD' }]);
    const now = nowMs();
    const scanner = makeHarness({ providerFails: true, detect: async () => null });
    const result = await scanner.triggerScan({ strategyId, force: true, initiatedBy: owner.id, nowMs: now });
    assert.equal(result.run.status, 'failed', 'every strategy failed on the provider');
    assert.equal(result.run.setupsDetected, 0);
    assert.equal(result.run.alertsCreated, 0);
    assert.deepEqual(await alertsFor(owner.id), []);
    assert.deepEqual(await emailJobs(owner.id), []);
    assert.deepEqual(await inboxRows(owner.id), []);

    // A tick that finds the scanner advisory lock held (another worker is
    // mid-scan, or a run was abandoned) is skipped before any detection work.
    const holder = await pool.connect();
    try {
      await holder.query('SELECT pg_advisory_lock($1::bigint)', [String(SCANNER_ADVISORY_LOCK_KEY)]);
      const skipped = await scanner.triggerScan({ strategyId, force: true, initiatedBy: owner.id, nowMs: now });
      assert.equal(skipped.skipped, true);
      assert.equal(skipped.reason, 'already_running');
    } finally {
      await holder.query('SELECT pg_advisory_unlock($1::bigint)', [String(SCANNER_ADVISORY_LOCK_KEY)]);
      holder.release();
    }
    assert.deepEqual(await alertsFor(owner.id), []);
    assert.deepEqual(await emailJobs(owner.id), [], 'still no e-mail');
    assert.deepEqual(await inboxRows(owner.id), []);

    // An abandoned run (worker died mid-scan — the closest thing this scanner
    // has to a cancelled scan) is recovered to `failed` by maintenance and
    // likewise produces no alert, no e-mail and no inbox row.
    const stale = await pool.query<{ id: string }>(
      `INSERT INTO scanner_runs (status, provider_slug, started_at) VALUES ('running', 'twelve-data', now() - interval '1 hour') RETURNING id`,
    );
    const maintenance = await scanner.runMaintenance({ leaseMs: 30 * 60_000 });
    assert.equal(maintenance.recovered >= 1, true);
    const recovered = await scannerRunRow(stale.rows[0]!.id);
    assert.equal(recovered.status, 'failed');
    assert.deepEqual(await alertsFor(owner.id), []);
    assert.deepEqual(await emailJobs(owner.id), []);
    assert.deepEqual(await inboxRows(owner.id), []);
  });

  test('(8) internal scan-completion monitoring keeps working: the run row carries status, detections and alerts', async () => {
    const owner = await makePro();
    const { strategyId, versionId } = await makeStrategy(owner.id, [{ assetClass: 'commodity', symbol: 'XAUUSD' }]);
    const now = nowMs();
    const instrumentId = await seedStore('commodity', 'XAUUSD', now);

    const scanner = makeHarness({
      detect: async ({ direction, asOf }) => {
        if (direction !== 'long') return null;
        const setupId = await insertSetup({ versionId, instrumentId, direction: 'long', asOf });
        return { setupId, created: true };
      },
    });
    const result = await scanner.triggerScan({ strategyId, force: true, initiatedBy: owner.id, nowMs: now });

    const row = await scannerRunRow(result.run.id);
    assert.equal(row.status, 'completed');
    assert.equal(row.setups_detected, 1);
    assert.equal(row.alerts_created, 1);
    assert.equal(result.run.setupsDetected, row.setups_detected, 'the API/dashboard view reads the same facts');
    assert.equal(result.run.alertsCreated, row.alerts_created);

    const listed = await scanner.listRuns({ scope: 'mine', limit: 10 }, owner.id);
    assert.ok(listed.runs.some((r) => r.id === result.run.id), 'the run stays visible to its owner');
    assert.equal((await emailJobs(owner.id)).length, 1);
  });

  test('a setup below the quality gate is detected but never alerted or e-mailed', async () => {
    const owner = await makePro();
    const { strategyId, versionId } = await makeStrategy(owner.id, [{ assetClass: 'commodity', symbol: 'XAUUSD' }]);
    const now = nowMs();
    const instrumentId = await seedStore('commodity', 'XAUUSD', now);

    const scanner = makeHarness({
      score: { total: 40, grade: 'D' },
      detect: async ({ direction, asOf }) => {
        if (direction !== 'long') return null;
        const setupId = await insertSetup({ versionId, instrumentId, direction: 'long', asOf });
        return { setupId, created: true };
      },
    });
    const result = await scanner.triggerScan({ strategyId, force: true, initiatedBy: owner.id, nowMs: now });
    assert.equal(result.run.setupsDetected, 1, 'detected — but below the 70 gate');
    assert.equal(result.run.alertsCreated, 0, 'the quality gate silences the alert');
    assert.deepEqual(await alertsFor(owner.id), []);
    assert.deepEqual(await emailJobs(owner.id), [], 'and therefore no e-mail');
    assert.deepEqual(await inboxRows(owner.id), []);
  });
});
