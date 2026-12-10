import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';

import type pg from 'pg';
import {
  TIMEFRAMES,
  type Candle,
  type HistoricalCandlesRequest,
  type MarketDataProvider,
  type NormalizedInstrument, LEGAL_DOCUMENT_VERSIONS } from '@veltrixeye/contracts';
import { buildApp, createAppContext } from '../src/app.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { DEFAULT_TRUSTED_PROXIES } from '../src/trust-proxy.js';
import { createPool, runMigrations, MIGRATIONS_DIR } from '@veltrixeye/core';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DB_PORT = 5435;
const DB_USER = 'test';
const DB_PASSWORD = randomBytes(16).toString('hex');
const DB_NAME = 'veltrixeye_test_api';

let stopDb: () => Promise<void>;
let pool: pg.Pool;
let app: Awaited<ReturnType<typeof buildApp>>;
let ctx: ReturnType<typeof createAppContext>;
/** URL of the embedded Postgres the root `before` starts; tests that build an
 *  extra app need it, because `TEST_ENV` deliberately carries no DATABASE_URL. */
let dbUrl: string;

const PASSWORD = 'correct-horse-42';
const uniqueEmail = () => `api_${randomBytes(6).toString('hex')}@example.com`;

/** Every test uses a unique client IP (via X-Forwarded-For + trustProxy) so
 *  per-IP rate limits never leak between tests.
 *  Still correct with the pinned trust list: `inject` connects from loopback,
 *  which is a trusted hop, so a single X-Forwarded-For value resolves to that
 *  value exactly as it did under `trustProxy: true`. */
const freshIp = () => `10.${Math.floor(Math.random() * 254) + 1}.${Math.floor(Math.random() * 254) + 1}.${Math.floor(Math.random() * 254) + 1}`;

/** Environment every test app in this file is built from. It carries no
 *  DATABASE_URL: the root `before` supplies the embedded Postgres URL, and
 *  tests that build an extra app pass `DATABASE_URL: dbUrl`. */
const TEST_ENV: Record<string, string> = {
  NODE_ENV: 'test',
  PORT: '4999',
  HOST: '127.0.0.1',
  DATABASE_SSL_MODE: 'disable',
  SESSION_COOKIE_NAME: 've_session',
  COOKIE_SECURE: 'never',
  SESSION_TTL_DAYS: '30',
  LOG_LEVEL: 'silent',
};

/** Validated config for a test app, with per-test overrides. */
function makeConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({ ...TEST_ENV, ...overrides } as NodeJS.ProcessEnv);
}

function cookieFrom(res: { headers: Record<string, string | number | string[] | undefined> }): string {
  const setCookie = res.headers['set-cookie'];
  if (!setCookie) return '';
  const arr = Array.isArray(setCookie) ? setCookie : [setCookie];
  // Pick the set-cookie that actually sets a value (skip "ve_session=; expires=..." clears).
  for (const c of arr) {
    const [pair] = String(c ?? '').split(';');
    if (!pair) continue;
    const eq = pair.indexOf('=');
    if (eq > 0 && pair.slice(eq + 1).trim().length > 0) return pair;
  }
  return '';
}

before(async () => {
  const dataDir = path.join(REPO_ROOT, '.test', 'pg-api');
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

  dbUrl = db.dbUrl;
  const config: AppConfig = makeConfig({ DATABASE_URL: dbUrl });
  ctx = createAppContext(pool, config);
  app = await buildApp(config, ctx);
  // Test-only probe: reports how the app resolved the client address for this
  // request. Production code registers no such route (see buildApp) — it exists
  // so the F1 regressions can assert on `req.ip` without a database round-trip.
  app.get('/__test/client-ip', (req) => ({ ip: req.ip, ips: req.ips, protocol: req.protocol }));
  await app.ready();
}, { timeout: 180_000 });

after(async () => {
  await app?.close();
  await pool?.end();
  await stopDb?.();
});

async function registerUser(password = PASSWORD): Promise<{ cookie: string; email: string; user: { id: string; email: string } }> {
  const email = uniqueEmail();
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: { 'x-forwarded-for': freshIp() },
    payload: { acceptedLegalVersions: LEGAL_DOCUMENT_VERSIONS, email, password, name: 'Api Trader' },
  });
  assert.equal(res.statusCode, 201, res.body);
  const body = res.json();
  return { cookie: cookieFrom(res), email, user: body.user };
}

async function loginUser(
  email: string,
  password = PASSWORD,
  ip = freshIp(),
): Promise<{ cookie: string; status: number; body: { error?: { code: string; message: string } } }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'x-forwarded-for': ip },
    payload: { email, password },
  });
  return { cookie: cookieFrom(res), status: res.statusCode, body: res.json() };
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

describe('health', () => {
  test('GET /api/health → 200 ok', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().status, 'ok');
  });

  // An external scheduler's success cannot be observed from outside the
  // platform without this: a green cron run and a running instance are both
  // consistent with a scheduler that is being refused. The liveness block is
  // the only unauthenticated proof that a worker actually executed.
  test('GET /api/health → reports per-worker liveness without a token, and no secret text', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as {
      workers: {
        scanner: { lastSuccessAt: string | null; lastFailureCode: string | null; successes: number; failures: number };
        notifications: { lastSuccessAt: string | null; lastFailureCode: string | null; successes: number; failures: number };
      };
    };

    assert.ok(body.workers, 'health must expose the worker liveness registry');
    for (const worker of [body.workers.scanner, body.workers.notifications]) {
      assert.equal(typeof worker.successes, 'number');
      assert.equal(typeof worker.failures, 'number');
      // Fresh process: no success yet is the truthful answer, not a fake green.
      assert.equal(worker.lastSuccessAt, null);
      assert.equal(worker.lastFailureCode, null);
    }
    // Nothing but timestamps, counts and a machine code — never a message,
    // a credential or a connection string.
    assert.equal(JSON.stringify(body).includes('postgres://'), false);
    assert.equal(JSON.stringify(body).includes('password'), false);
  });

  // F15: the retention sweep used to be observable only through a log line
  // emitted when it deleted something, so on a ledger too young to have
  // eligible rows "ran and found nothing" and "never ran" were identical. The
  // block below is the unauthenticated proof that maintenance executes — and
  // reading it must never itself trigger a sweep.
  test('GET /api/health → reports the scanner-run retention sweep without a token, and no secret text', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as {
      retention: {
        scannerRuns: {
          lastSweepAt: string | null;
          sweepAgeMs: number | null;
          lastSweepDeleted: number | null;
          lastSweepRetentionDays: number | null;
          lastSweepDurationMs: number | null;
          lastSweepBatchCeilingReached: boolean | null;
          sweeps: number;
          totalDeleted: number;
          failures: number;
          lastFailureAt: string | null;
          lastFailureCode: string | null;
        };
      };
    };

    assert.ok(body.retention, 'health must expose the retention liveness block');
    const entry = body.retention.scannerRuns;
    assert.ok(entry, 'health must expose the scanner_runs sweep specifically');

    // Fresh process in this suite: no sweep has run, and the endpoint says so
    // rather than implying success. The effective window is undeclared until a
    // sweep reports the one it applied.
    assert.equal(typeof entry.sweeps, 'number');
    assert.equal(typeof entry.totalDeleted, 'number');
    assert.equal(typeof entry.failures, 'number');
    assert.equal(entry.sweeps, 0);
    assert.equal(entry.lastSweepAt, null);
    assert.equal(entry.sweepAgeMs, null);
    assert.equal(entry.lastSweepDeleted, null);
    assert.equal(entry.lastSweepRetentionDays, null);
    assert.equal(entry.lastSweepBatchCeilingReached, null);
    assert.equal(entry.lastFailureAt, null);
    assert.equal(entry.lastFailureCode, null);

    // Counts, timestamps, a non-secret window and a machine code only.
    const serialized = JSON.stringify(body.retention);
    for (const forbidden of ['postgres://', 'password', 'DELETE FROM', 'scanner_runs WHERE']) {
      assert.equal(serialized.includes(forbidden), false, `retention block must not expose "${forbidden}"`);
    }
  });

  // Restore discipline: every scenario mutates RENDER_GIT_COMMIT inside one
  // try whose finally restores the ORIGINAL value (absent ⇒ deleted again),
  // and a pin afterwards asserts the restore happened — no mutation can leak
  // into any other test, even when an assertion throws mid-scenario.
  const withRenderGitCommit = async (value: string | undefined, fn: () => Promise<void>) => {
    const before = process.env.RENDER_GIT_COMMIT;
    try {
      if (value === undefined) delete process.env.RENDER_GIT_COMMIT;
      else process.env.RENDER_GIT_COMMIT = value;
      await fn();
    } finally {
      if (before === undefined) delete process.env.RENDER_GIT_COMMIT;
      else process.env.RENDER_GIT_COMMIT = before;
    }
    assert.equal(process.env.RENDER_GIT_COMMIT, before, 'environment must be restored to its original value');
  };

  test('GET /api/health → reports the platform-deployed commit SHA (40-char and 7-char, normalized)', async () => {
    await withRenderGitCommit('ABCDEF1234567890ABCDEF1234567890ABCDEF12', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/health' });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().release, 'abcdef1234567890abcdef1234567890abcdef12', 'uppercase 40-char SHA is normalized to lowercase');
      assert.equal(/^[0-9a-f]{40}$/.test(res.json().release), true);
    });

    await withRenderGitCommit('  ABCDEF1  ', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/health' });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().release, 'abcdef1', 'whitespace-padded uppercase 7-char SHA is trimmed and lowercased');
      assert.equal(/^[0-9a-f]{7}$/.test(res.json().release), true);
    });
  });

  test('GET /api/health → malformed RENDER_GIT_COMMIT values render null, never echoed', async () => {
    for (const bad of [
      'not a sha; DROP TABLE users;',
      'ABCDEF',                      // too short (< 7)
      'a'.repeat(41),                // too long (> 40)
      'g'.repeat(40),                // non-hex characters
      'abcdef12; rm -rf /',          // hex plus shell punctuation
      'https://example.com/leak',    // URL, must never be echoed
    ]) {
      await withRenderGitCommit(bad, async () => {
        const res = await app.inject({ method: 'GET', url: '/api/health' });
        assert.equal(res.statusCode, 200);
        assert.equal(res.json().release, null, `malformed value ${JSON.stringify(bad.slice(0, 24))} renders null`);
        assert.equal(res.body.includes(bad), false, 'response never echoes the raw environment value');
      });
    }
  });

  test('GET /api/health → absent RENDER_GIT_COMMIT renders null, and no environment text leaks', async () => {
    await withRenderGitCommit(undefined, async () => {
      const res = await app.inject({ method: 'GET', url: '/api/health' });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().release, null, 'absent platform SHA renders null, never fabricated');
      for (const forbidden of ['postgres://', 'password', 'RENDER_GIT_COMMIT']) {
        assert.equal(res.body.includes(forbidden), false);
      }
    });
  });

  test('GET /api/health/ready → 200 ready (db up)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health/ready' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().database, 'up');
  });

  // The readiness payload is what a platform health check and an operator use
  // to tell "database reachable" from "schema actually migrated".
  test('GET /api/health/ready → reports migration/schema state', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health/ready' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as {
      status: string;
      schema: { applied: number; expected: number; latest: string | null; pending: string[]; checksumsMatch: boolean };
    };
    assert.equal(body.status, 'ready');
    assert.ok(body.schema.applied >= 7, 'all shipped migrations applied');
    assert.equal(body.schema.applied, body.schema.expected);
    assert.deepEqual(body.schema.pending, []);
    assert.equal(body.schema.checksumsMatch, true);
    assert.ok(String(body.schema.latest).endsWith('.sql'));
    // Health endpoints never leak credentials or the connection string.
    assert.ok(!res.body.includes('postgres://'), 'no database URL in the payload');
  });
});

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

describe('auth', () => {
  test('register creates account + session cookie (httpOnly, sameSite=strict)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      headers: { 'x-forwarded-for': freshIp() },
      payload: { acceptedLegalVersions: LEGAL_DOCUMENT_VERSIONS, email: uniqueEmail(), password: PASSWORD, name: 'Cookie Trader' },
    });
    assert.equal(res.statusCode, 201, res.body);
    const setCookie = res.headers['set-cookie'];
    const cookieStr = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    assert.ok(cookieStr, 'a set-cookie header is present');
    assert.ok(cookieStr.includes('ve_session='), 'session cookie set');
    assert.ok(/httponly/i.test(cookieStr), 'cookie must be HttpOnly');
    assert.ok(/samesite=strict/i.test(cookieStr), 'cookie must be SameSite=Strict');
    assert.ok(!/secure/i.test(cookieStr), 'test env uses http (COOKIE_SECURE=never)');
    assert.equal(res.json().user.email.toLowerCase(), res.json().user.email, 'email stored lowercase');
  });

  test('duplicate email → 409 (both exact and case-different)', async () => {
    const email = uniqueEmail();
    const first = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      headers: { 'x-forwarded-for': freshIp() },
      payload: { acceptedLegalVersions: LEGAL_DOCUMENT_VERSIONS, email, password: PASSWORD },
    });
    assert.equal(first.statusCode, 201);
    const dup = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      headers: { 'x-forwarded-for': freshIp() },
      payload: { acceptedLegalVersions: LEGAL_DOCUMENT_VERSIONS, email: email.toUpperCase(), password: PASSWORD },
    });
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.json().error.code, 'conflict');
  });

  test('weak password / malformed input → 400 with field errors', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      headers: { 'x-forwarded-for': freshIp() },
      payload: { acceptedLegalVersions: LEGAL_DOCUMENT_VERSIONS, email: 'nope', password: 'short' },
    });
    assert.equal(res.statusCode, 400);
    const err = res.json().error;
    assert.equal(err.code, 'invalid_input');
    assert.ok(err.fields.email, 'email field error present');
    assert.ok(err.fields.password, 'password field error present');
  });

  test('login: valid → 200 + cookie; wrong password → 401 generic; unknown user → 401 generic', async () => {
    const { email } = await registerUser();

    const ok = await loginUser(email);
    assert.equal(ok.status, 200);
    assert.ok(ok.cookie);

    const wrong = await loginUser(email, 'wrong-password-9');
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error?.message, 'Invalid email or password');

    const unknown = await loginUser(uniqueEmail());
    assert.equal(unknown.status, 401);
    assert.equal(unknown.body.error?.message, 'Invalid email or password'); // same message — no user enumeration
  });

  test('auth-required route without cookie → 401', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/users/me' });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().error.code, 'unauthorized');
  });

  test('GET /api/users/me with valid session → 200 user', async () => {
    const { cookie, email } = await registerUser();
    const res = await app.inject({
      method: 'GET',
      url: '/api/users/me',
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().user.email, email);
    assert.equal(res.json().user.plan, 'free');
  });

  test('logout revokes the session', async () => {
    const { cookie, email } = await registerUser();
    const out = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(out.statusCode, 200);
    const me = await app.inject({
      method: 'GET',
      url: '/api/users/me',
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(me.statusCode, 401);
    void email;
  });

  // Regression: the web client (apps/web/lib/api.ts) sends body-less calls
  // with NO content-type header — the exact shape production requests take.
  // The browser must receive an explicit cookie clear, otherwise a "signed
  // out" user still presents a live session and /login bounces to /dashboard.
  test('logout (web-client shape: body-less, no content-type) revokes + clears the cookie', async () => {
    const { cookie } = await registerUser();
    const out = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(out.statusCode, 200, out.body);
    const setCookieRaw = out.headers['set-cookie'];
    const setCookie = Array.isArray(setCookieRaw) ? setCookieRaw.join('; ') : String(setCookieRaw ?? '');
    assert.ok(/ve_session=;/.test(setCookie), `clearing set-cookie present (got: ${setCookie})`);
    assert.ok(/max-age=0/i.test(setCookie), 'cleared cookie expires immediately');
    const me = await app.inject({
      method: 'GET',
      url: '/api/users/me',
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(me.statusCode, 401);
  });

  // Regression: the Settings "Revoke" button issues a body-less DELETE in the
  // same client shape (this endpoint previously had no test coverage).
  test('revoke a non-current session via DELETE (web-client shape: no content-type)', async () => {
    const first = await registerUser();
    const second = await loginUser(first.email);
    assert.equal(second.status, 200);

    const me = await app.inject({
      method: 'GET',
      url: '/api/users/me',
      headers: { cookie: second.cookie, 'x-forwarded-for': freshIp() },
    });
    const sessions = me.json().sessions as { id: string; current: boolean }[];
    assert.equal(sessions.length, 2);
    const other = sessions.find((s) => !s.current);
    assert.ok(other, 'a non-current session is listed');

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/users/me/sessions/${other.id}`,
      headers: { cookie: second.cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(!res.headers['set-cookie'], 'no set-cookie when a non-current session is revoked');

    const after = await app.inject({
      method: 'GET',
      url: '/api/users/me',
      headers: { cookie: second.cookie, 'x-forwarded-for': freshIp() },
    });
    const remaining = after.json().sessions as { id: string; current: boolean }[];
    assert.equal(remaining.length, 1, 'only the current session remains');
    assert.equal(remaining[0]?.current, true, 'the current session survived');
    void first.cookie;
  });

  test('password change rotates sessions', async () => {
    const { cookie, email } = await registerUser();
    const res = await app.inject({
      method: 'POST',
      url: '/api/users/me/password',
      headers: { cookie, 'x-forwarded-for': freshIp() },
      payload: { currentPassword: PASSWORD, newPassword: 'brand-new-99' },
    });
    assert.equal(res.statusCode, 200, res.body);
    const newCookie = cookieFrom(res);
    assert.ok(newCookie, 'new session cookie issued');

    // old cookie is dead
    const oldMe = await app.inject({
      method: 'GET',
      url: '/api/users/me',
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(oldMe.statusCode, 401);
    // new cookie works
    const newMe = await app.inject({
      method: 'GET',
      url: '/api/users/me',
      headers: { cookie: newCookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(newMe.statusCode, 200);
    void email;
  });

  test('wrong current password on change → 401', async () => {
    const { cookie } = await registerUser();
    const res = await app.inject({
      method: 'POST',
      url: '/api/users/me/password',
      headers: { cookie, 'x-forwarded-for': freshIp() },
      payload: { currentPassword: 'not-the-password', newPassword: 'brand-new-99' },
    });
    assert.equal(res.statusCode, 401);
  });
});

// ---------------------------------------------------------------------------
// Security baseline
// ---------------------------------------------------------------------------

describe('security baseline', () => {
  test('security headers present', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    const h = res.headers;
    assert.ok(h['x-content-type-options'] === 'nosniff');
    assert.ok(h['x-frame-options'] === 'DENY');
    assert.ok(String(h['content-security-policy']).includes("default-src 'none'"));
    assert.ok(h['referrer-policy']);
  });

  test('malformed JSON body → 400 (no stack leak)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': freshIp() },
      payload: '{"email": "broken",',
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error.code, 'invalid_input');
    assert.ok(!res.body.includes('at '));
  });

  test('unknown route → 404 JSON (no HTML error page)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/nope' });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().error.code, 'not_found');
  });

  test('login is rate-limited per IP (10/min)', async () => {
    const ip = freshIp();
    const email = uniqueEmail();
    let last = 0;
    for (let i = 0; i < 12; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': ip },
        payload: { email, password: 'whatever-1' },
      });
      last = res.statusCode;
      if (res.statusCode === 429) break;
    }
    assert.equal(last, 429, 'expected a 429 after 10 rapid logins');
  });

  test('register is rate-limited per IP (5/hour)', async () => {
    const ip = freshIp();
    let created = 0;
    let last = 0;
    for (let i = 0; i < 7; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        headers: { 'x-forwarded-for': ip },
        payload: { acceptedLegalVersions: LEGAL_DOCUMENT_VERSIONS, email: uniqueEmail(), password: PASSWORD, name: 'Api Trader' },
      });
      last = res.statusCode;
      if (res.statusCode === 429) break;
      if (res.statusCode === 201) created += 1;
    }
    // Pins the documented control in docs/security.md (5/hour per IP) so the
    // documentation and the route config cannot drift apart again.
    assert.equal(created, 5, 'exactly 5 registrations should succeed from one IP');
    assert.equal(last, 429, 'expected a 429 after 5 registrations from one IP');
  });

  test('audit log records auth events', async () => {
    const { email } = await registerUser();
    await loginUser(email);
    const res = await pool.query(
      'SELECT action FROM audit_events WHERE user_id = (SELECT id FROM users WHERE email = $1) ORDER BY created_at DESC LIMIT 5',
      [email],
    );
    const actions = res.rows.map((r) => r.action);
    assert.ok(actions.includes('auth.registered'), `registered recorded: ${actions}`);
    assert.ok(actions.includes('auth.login'), `login recorded: ${actions}`);
  });
});

// ---------------------------------------------------------------------------
// Strategy API (ownership, versioning, immutability over HTTP)
// ---------------------------------------------------------------------------

const VERSION_CONFIG = {
  timeframes: { htf_bias: '1d', setup: '1h', entry: '15m' },
  marketScope: { mode: 'all' },
  risk: { minRr: 2 },
  ruleGroups: [
    {
      name: 'Structure',
      logic: 'AND',
      conditions: [
        { conditionType: 'liquidity_sweep', classification: 'required', timeframeRole: 'setup', params: { side: 'below' } },
        { conditionType: 'news_filter', classification: 'disqualifying', timeframeRole: 'any', params: { maxImportance: 'high' } },
      ],
    },
  ],
};

describe('strategies api', () => {
  test('full lifecycle: create → get → update draft → publish → frozen → new version → publish', async () => {
    const { cookie } = await registerUser();
    const H = { cookie, 'x-forwarded-for': freshIp() };

    // create
    const created = await app.inject({
      method: 'POST',
      url: '/api/strategies',
      headers: H,
      payload: { name: 'API Strategy', description: 'http lifecycle', version: VERSION_CONFIG },
    });
    assert.equal(created.statusCode, 201, created.body);
    const strategy = created.json().strategy;
    assert.equal(strategy.versions.length, 1);
    const v1 = strategy.versions[0].id;

    // list
    const list = await app.inject({ method: 'GET', url: '/api/strategies', headers: H });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().strategies.length, 1);

    // get
    const got = await app.inject({ method: 'GET', url: `/api/strategies/${strategy.id}`, headers: H });
    assert.equal(got.statusCode, 200);
    assert.equal(got.json().strategy.currentVersion, null); // not published yet

    // update draft
    const updated = await app.inject({
      method: 'PATCH',
      url: `/api/strategies/${strategy.id}/versions/${v1}`,
      headers: H,
      payload: {
        config: {
          ...VERSION_CONFIG,
          timeframes: { htf_bias: '4h', setup: '1h', entry: '5m' },
        },
      },
    });
    assert.equal(updated.statusCode, 200, updated.body);
    assert.deepEqual(updated.json().version.config.timeframes, { htf_bias: '4h', setup: '1h', entry: '5m' });

    // publish
    const published = await app.inject({
      method: 'POST',
      url: `/api/strategies/${strategy.id}/versions/${v1}/publish`,
      headers: H,
    });
    assert.equal(published.statusCode, 200, published.body);
    assert.equal(published.json().version.status, 'published');

    // now frozen
    const frozen = await app.inject({
      method: 'PATCH',
      url: `/api/strategies/${strategy.id}/versions/${v1}`,
      headers: H,
      payload: { config: VERSION_CONFIG },
    });
    assert.equal(frozen.statusCode, 409);
    assert.equal(frozen.json().error.code, 'immutable');

    // new version (clone of v1)
    const v2 = await app.inject({
      method: 'POST',
      url: `/api/strategies/${strategy.id}/versions`,
      headers: H,
      payload: { fromVersionId: v1, changelog: 'v2 via http' },
    });
    assert.equal(v2.statusCode, 201, v2.body);
    const v2Id = v2.json().version.id;
    assert.equal(v2.json().version.versionNumber, 2);
    assert.equal(v2.json().version.status, 'draft');

    // publish v2 → becomes current
    await app.inject({ method: 'POST', url: `/api/strategies/${strategy.id}/versions/${v2Id}/publish`, headers: H });
    const final = await app.inject({ method: 'GET', url: `/api/strategies/${strategy.id}`, headers: H });
    assert.equal(final.json().strategy.currentVersion.versionNumber, 2);
  });

  test('publish gate over HTTP: incomplete draft → 400 with explanation', async () => {
    const { cookie } = await registerUser();
    const H = { cookie, 'x-forwarded-for': freshIp() };
    const created = await app.inject({
      method: 'POST',
      url: '/api/strategies',
      headers: H,
      payload: { name: 'Incomplete HTTP' },
    });
    assert.equal(created.statusCode, 201);
    const s = created.json().strategy;
    const res = await app.inject({
      method: 'POST',
      url: `/api/strategies/${s.id}/versions/${s.versions[0].id}/publish`,
      headers: H,
    });
    assert.equal(res.statusCode, 400);
    assert.ok(res.json().error.message.length > 20);
  });

  test('user isolation over HTTP: user B gets 404 on user A resources', async () => {
    const a = await registerUser();
    const b = await registerUser();
    const created = await app.inject({
      method: 'POST',
      url: '/api/strategies',
      headers: { cookie: a.cookie, 'x-forwarded-for': freshIp() },
      payload: { name: 'Owned By A' },
    });
    const s = created.json().strategy;

    const get = await app.inject({
      method: 'GET',
      url: `/api/strategies/${s.id}`,
      headers: { cookie: b.cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(get.statusCode, 404); // not 403 — no existence leakage

    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/strategies/${s.id}`,
      headers: { cookie: b.cookie, 'x-forwarded-for': freshIp() },
      payload: { name: 'Hijacked' },
    });
    assert.equal(patch.statusCode, 404);

    const del = await app.inject({
      method: 'DELETE',
      url: `/api/strategies/${s.id}`,
      headers: { cookie: b.cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(del.statusCode, 404);

    const list = await app.inject({
      method: 'GET',
      url: '/api/strategies',
      headers: { cookie: b.cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(list.json().strategies.length, 0);
  });

  test('invalid id shapes → 404 (not 500)', async () => {
    const { cookie } = await registerUser();
    const res = await app.inject({
      method: 'GET',
      url: '/api/strategies/not-a-uuid',
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(res.statusCode, 404);
  });

  test('delete draft-only strategy → 204; delete with published history → 409', async () => {
    const { cookie } = await registerUser();
    const H = { cookie, 'x-forwarded-for': freshIp() };

    const a = (await app.inject({ method: 'POST', url: '/api/strategies', headers: H, payload: { name: 'Draft Only' } })).json().strategy;
    const delA = await app.inject({ method: 'DELETE', url: `/api/strategies/${a.id}`, headers: H });
    assert.equal(delA.statusCode, 204);

    const b = (await app.inject({ method: 'POST', url: '/api/strategies', headers: H, payload: { name: 'Has History', version: VERSION_CONFIG } })).json().strategy;
    await app.inject({ method: 'POST', url: `/api/strategies/${b.id}/versions/${b.versions[0].id}/publish`, headers: H });
    const delB = await app.inject({ method: 'DELETE', url: `/api/strategies/${b.id}`, headers: H });
    assert.equal(delB.statusCode, 409);
    assert.match(delB.json().error.message, /traceab/i);
  });
});

// ---------------------------------------------------------------------------
// Market data & meta endpoints
// ---------------------------------------------------------------------------

describe('market data & meta', () => {
  test('providers endpoint: empty registry at M1', async () => {
    const { cookie } = await registerUser();
    const res = await app.inject({
      method: 'GET',
      url: '/api/market-data/providers',
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json().providers, []);
  });

  test('instruments endpoint: normalized canonical instruments', async () => {
    const { cookie } = await registerUser();
    const res = await app.inject({
      method: 'GET',
      url: '/api/markets/instruments',
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(res.statusCode, 200);
    const symbols = res.json().instruments.map((i: { symbol: string }) => i.symbol);
    for (const s of ['EURUSD', 'XAUUSD', 'BTCUSD', 'SPX500']) {
      assert.ok(symbols.includes(s), `seeded ${s} present`);
    }
  });

  test('meta endpoint: full vocabulary for the editor', async () => {
    const { cookie } = await registerUser();
    const res = await app.inject({
      method: 'GET',
      url: '/api/strategies/meta',
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(res.statusCode, 200);
    const meta = res.json();
    assert.ok(meta.timeframes.includes('1h'));
    assert.ok(meta.conditionTypes.length >= 19);
    assert.deepEqual(meta.conditionClassifications.sort(), ['confirmation', 'disqualifying', 'optional', 'required']);
    assert.equal(meta.risk.defaultMinRr, 2);
    assert.ok(meta.qualityGrades.some((g: { grade: string; min: number }) => g.grade === 'A+' && g.min === 90));
  });

  test('meta requires auth', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/strategies/meta' });
    assert.equal(res.statusCode, 401);
  });
});

// ---------------------------------------------------------------------------
// M2 market data: ingestion over HTTP
// ---------------------------------------------------------------------------

const M2_DAY = 86_400_000;

/** Deterministic provider stub served over HTTP (no network). */
class ApiFakeProvider implements MarketDataProvider {
  readonly id = 'twelve-data';
  readonly name = 'Fake Twelve Data';
  readonly capabilities = { historical: true, realtime: false, timeframes: TIMEFRAMES, maxLookbackDays: 2190 };

  async getSymbols(): Promise<NormalizedInstrument[]> {
    return [];
  }

  async getHistoricalCandles(req: HistoricalCandlesRequest): Promise<Candle[]> {
    const out: Candle[] = [];
    const start = req.from - (req.from % M2_DAY);
    for (let t = start; t < req.to; t += M2_DAY) {
      out.push({ time: t, open: 1, high: 1.1, low: 0.9, close: 1.05, volume: 100, state: 'closed' });
    }
    return out;
  }

  subscribeRealtime(): never {
    throw new Error('no realtime');
  }

  async getTradingSessions(): Promise<[]> {
    return [];
  }

  async getMarketStatus(instrument: NormalizedInstrument) {
    return { instrument, state: 'unknown' as const };
  }
}

/** Recent aligned 3-day window (well inside every M2 retention window). */
function recentWindow(days = 3): { from: number; to: number } {
  const to = Math.floor(Date.now() / M2_DAY) * M2_DAY;
  return { from: to - days * M2_DAY, to };
}

describe('m2 market data', () => {
  test('all market routes require auth', async () => {
    const { from, to } = recentWindow();
    const gets = [
      '/api/market-data/providers',
      '/api/markets/instruments',
      `/api/market-data/candles?assetClass=forex&symbol=EURUSD&timeframe=1d&from=${from}&to=${to}`,
      '/api/market-data/coverage',
    ];
    for (const url of gets) {
      const res = await app.inject({ method: 'GET', url, headers: { 'x-forwarded-for': freshIp() } });
      assert.equal(res.statusCode, 401, url);
      assert.equal(res.json().error.code, 'unauthorized', url);
    }
    const post = await app.inject({
      method: 'POST',
      url: '/api/market-data/backfill',
      headers: { 'x-forwarded-for': freshIp() },
      payload: { instruments: [], timeframes: ['1d'], from, to },
    });
    assert.equal(post.statusCode, 401);
  });

  test('providers endpoint: unkeyed registry reports the actionable note', async () => {
    const { cookie } = await registerUser();
    const res = await app.inject({
      method: 'GET',
      url: '/api/market-data/providers',
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json().providers, []);
    assert.match(res.json().note, /TWELVE_DATA_API_KEY/);
  });

  test('unkeyed reads answer 502 provider_unavailable (nothing else breaks)', async () => {
    const { cookie } = await registerUser();
    const { from, to } = recentWindow();
    const res = await app.inject({
      method: 'GET',
      url: `/api/market-data/candles?assetClass=forex&symbol=GBPUSD&timeframe=1d&from=${from}&to=${to}`,
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().error.code, 'provider_unavailable');
    // providers + instruments + coverage still work unkeyed
    const cov = await app.inject({
      method: 'GET',
      url: '/api/market-data/coverage',
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(cov.statusCode, 200);
    assert.ok(Array.isArray(cov.json().coverage));
  });

  test('unkeyed backfill answers 502 and writes no audit row', async () => {
    const { cookie, user } = await registerUser();
    const { from, to } = recentWindow(2);
    const res = await app.inject({
      method: 'POST',
      url: '/api/market-data/backfill',
      headers: { cookie, 'x-forwarded-for': freshIp() },
      payload: { instruments: [{ assetClass: 'forex', symbol: 'GBPUSD' }], timeframes: ['1d'], from, to },
    });
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().error.code, 'provider_unavailable');
    const audit = await pool.query('SELECT count(*)::text AS n FROM audit_events WHERE user_id = $1 AND action = $2', [
      user.id,
      'market_data.backfill',
    ]);
    assert.equal(audit.rows[0]?.n, '0');
  });

  test('candle query validation: range, timeframe, limit, strictness', async () => {
    const { cookie } = await registerUser();
    const { from, to } = recentWindow();
    const base = { assetClass: 'forex', symbol: 'EURUSD', timeframe: '1d', from, to };
    const cases: Array<[string, Record<string, unknown>]> = [
      ['from >= to', { ...base, from: to, to: from }],
      ['unknown timeframe', { ...base, timeframe: '2d' }],
      ['limit 0', { ...base, limit: 0 }],
      ['limit over max', { ...base, limit: 6000 }],
      ['missing symbol', { assetClass: 'forex', timeframe: '1d', from, to }],
      ['unknown key', { ...base, bogus: 1 }],
    ];
    for (const [name, q] of cases) {
      const qs = new URLSearchParams(Object.entries(q).map(([k, v]): [string, string] => [k, String(v)])).toString();
      const res = await app.inject({
        method: 'GET',
        url: `/api/market-data/candles?${qs}`,
        headers: { cookie, 'x-forwarded-for': freshIp() },
      });
      assert.equal(res.statusCode, 400, name);
      assert.equal(res.json().error.code, 'invalid_input', name);
    }
  });

  test('unknown instrument answers 404 (before any provider is needed)', async () => {
    const { cookie } = await registerUser();
    const { from, to } = recentWindow();
    const res = await app.inject({
      method: 'GET',
      url: `/api/market-data/candles?assetClass=forex&symbol=NOPE&timeframe=1d&from=${from}&to=${to}`,
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().error.code, 'not_found');
  });

  test('registering a provider surfaces it with honest capabilities', async () => {
    ctx.providerRegistry.register(new ApiFakeProvider());
    const { cookie } = await registerUser();
    const res = await app.inject({
      method: 'GET',
      url: '/api/market-data/providers',
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(res.statusCode, 200);
    const providers = res.json().providers;
    assert.equal(providers.length, 1);
    assert.equal(providers[0].id, 'twelve-data');
    assert.equal(providers[0].capabilities.historical, true);
    assert.equal(providers[0].capabilities.realtime, false);
    assert.equal(providers[0].capabilities.timeframes.length, 14);
  });

  test('fetch-through over HTTP: fill once, then cache-hit', async () => {
    const { cookie } = await registerUser();
    const { from, to } = recentWindow();
    const first = await app.inject({
      method: 'GET',
      url: `/api/market-data/candles?assetClass=crypto&symbol=ETHUSD&timeframe=1d&from=${from}&to=${to}`,
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(first.statusCode, 200);
    const body = first.json();
    assert.equal(body.fetchedFromProvider, true);
    assert.equal(body.candles.length, 3);
    assert.equal(body.instrument.symbol, 'ETHUSD');
    assert.deepEqual(
      body.candles.map((c: { time: number }) => c.time),
      [from, from + M2_DAY, from + 2 * M2_DAY],
    );

    const bar = body.candles[1].time;
    const second = await app.inject({
      method: 'GET',
      url: `/api/market-data/candles?assetClass=crypto&symbol=ETHUSD&timeframe=1d&from=${bar}&to=${bar + 1}`,
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().fetchedFromProvider, false);
    assert.equal(second.json().candles.length, 1);
  });

  test('over-limit ranges answer 400 (never truncated)', async () => {
    const { cookie } = await registerUser();
    const { from, to } = recentWindow();
    const res = await app.inject({
      method: 'GET',
      url: `/api/market-data/candles?assetClass=crypto&symbol=ETHUSD&timeframe=1d&from=${from}&to=${to}&limit=1`,
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error.code, 'invalid_input');
  });

  test('backfill validation: bounds, dedupe, strictness', async () => {
    const { cookie } = await registerUser();
    const { from, to } = recentWindow(2);
    const inst = { assetClass: 'forex', symbol: 'EURUSD' };
    const cases: Array<[string, Record<string, unknown>]> = [
      ['empty instruments', { instruments: [], timeframes: ['1d'], from, to }],
      ['duplicate instruments', { instruments: [inst, inst], timeframes: ['1d'], from, to }],
      ['duplicate timeframes', { instruments: [inst], timeframes: ['1d', '1d'], from, to }],
      ['from >= to', { instruments: [inst], timeframes: ['1d'], from: to, to: from }],
      ['unknown key', { instruments: [inst], timeframes: ['1d'], from, to, bogus: 1 }],
    ];
    for (const [name, payload] of cases) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/market-data/backfill',
        headers: { cookie, 'x-forwarded-for': freshIp() },
        payload,
      });
      assert.equal(res.statusCode, 400, name);
      assert.equal(res.json().error.code, 'invalid_input', name);
    }
  });

  test('backfill unknown instrument answers 404', async () => {
    const { cookie } = await registerUser();
    const { from, to } = recentWindow(2);
    const res = await app.inject({
      method: 'POST',
      url: '/api/market-data/backfill',
      headers: { cookie, 'x-forwarded-for': freshIp() },
      payload: { instruments: [{ assetClass: 'forex', symbol: 'NOPE' }], timeframes: ['1d'], from, to },
    });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().error.code, 'not_found');
  });

  test('backfill succeeds and writes an audit row', async () => {
    const { cookie, user } = await registerUser();
    const { from, to } = recentWindow(2);
    const res = await app.inject({
      method: 'POST',
      url: '/api/market-data/backfill',
      headers: { cookie, 'x-forwarded-for': freshIp(), 'user-agent': 'm2-test' },
      payload: { instruments: [{ assetClass: 'crypto', symbol: 'BTCUSD' }], timeframes: ['1d'], from, to },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.status, 'completed');
    assert.equal(body.provider, 'twelve-data');
    assert.equal(body.candlesUpserted, 2);
    assert.ok(body.runId.length > 0);

    const audit = await pool.query<{ action: string; entity_id: string; metadata: Record<string, unknown> }>(
      'SELECT action, entity_id, metadata FROM audit_events WHERE user_id = $1 AND action = $2',
      [user.id, 'market_data.backfill'],
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0]!.entity_id, body.runId);
    assert.equal(audit.rows[0]!.metadata['status'], 'completed');
    assert.equal(audit.rows[0]!.metadata['candlesUpserted'], 2);
  });

  test('coverage reflects ingested candles', async () => {
    const { cookie } = await registerUser();
    const res = await app.inject({
      method: 'GET',
      url: '/api/market-data/coverage',
      headers: { cookie, 'x-forwarded-for': freshIp() },
    });
    assert.equal(res.statusCode, 200);
    const rows = res.json().coverage as Array<{ symbol: string; timeframe: string; candleCount: number }>;
    const btc = rows.find((r) => r.symbol === 'BTCUSD' && r.timeframe === '1d');
    assert.ok(btc, 'BTCUSD/1d coverage present');
    assert.equal(btc.candleCount, 2);
  });

  test('backfill is rate-limited per IP (5/minute)', async () => {
    const { cookie } = await registerUser();
    const { from, to } = recentWindow(1);
    const ip = freshIp();
    let succeeded = 0;
    let last = 0;
    for (let i = 0; i < 6; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/market-data/backfill',
        headers: { cookie, 'x-forwarded-for': ip },
        payload: { instruments: [{ assetClass: 'etf', symbol: 'SPY' }], timeframes: ['1d'], from, to },
      });
      last = res.statusCode;
      if (last === 429) break;
      if (last === 200) succeeded += 1;
    }
    assert.equal(succeeded, 5, 'exactly 5 backfills should succeed from one IP');
    assert.equal(last, 429, 'expected a 429 on the 6th backfill from one IP');
  });
});

// ---------------------------------------------------------------------------
// F1: client-IP resolution + rate-limit keying behind the real proxy chain
// ---------------------------------------------------------------------------

/**
 * Production topology on Render: client → Cloudflare → Render LB → this
 * process. The socket peer is a private Render address, Cloudflare appends the
 * address it saw, and Render's LB appends the Cloudflare edge — so everything
 * to the LEFT of the Cloudflare-appended value came from the caller and must
 * never become `req.ip` (the rate-limit key, the audit IP, the session IP).
 */
const RENDER_LB = '10.128.0.7';
const CF_EDGE = '173.245.48.7'; // inside Cloudflare's published 173.245.48.0/20
const VERCEL_EGRESS = '76.76.21.21'; // Vercel publishes no egress range ⇒ unpinned by default

/** Attacker-chosen values (RFC 2544 benchmark range — never a real client). */
const spoofed = (n: number) => `198.18.${Math.floor(n / 250)}.${(n % 250) + 1}`;

/** A distinct real client per test (RFC 5737 documentation range) so
 *  rate-limit buckets never leak between tests. */
let clientSeq = 0;
const aClient = () => `203.0.113.${(clientSeq++ % 200) + 1}`;

/** Inject a request shaped like production traffic arriving through Render. */
async function throughRender(
  xff: string[],
  opts: {
    peer?: string;
    url?: string;
    method?: 'GET' | 'POST';
    payload?: Record<string, unknown>;
    cookie?: string;
    headers?: Record<string, string>;
  } = {},
) {
  return app.inject({
    method: opts.method ?? 'GET',
    url: opts.url ?? '/__test/client-ip',
    remoteAddress: opts.peer ?? RENDER_LB,
    headers: {
      'x-forwarded-for': xff.join(', '),
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
      ...opts.headers,
    },
    ...(opts.payload ? { payload: opts.payload } : {}),
  });
}

describe('client IP resolution (F1: X-Forwarded-For is not caller-controlled)', () => {
  test('resolves the real client through Cloudflare + the Render LB', async () => {
    const client = aClient();
    const res = await throughRender([client, CF_EDGE]);
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.ip, client);
    assert.deepEqual(body.ips, [RENDER_LB, CF_EDGE, client], 'only the trusted hops and the client survive the walk');
  });

  test('ignores a single spoofed X-Forwarded-For value', async () => {
    const client = aClient();
    const res = await throughRender([spoofed(1), client, CF_EDGE]);
    assert.equal(res.json().ip, client, 'the spoofed leftmost value must never become req.ip');
  });

  test('ignores a long spoofed X-Forwarded-For prefix', async () => {
    const client = aClient();
    const res = await throughRender([spoofed(1), spoofed(2), spoofed(3), spoofed(4), client, CF_EDGE]);
    assert.equal(res.json().ip, client);
  });

  test('ignores spoofed values that mimic infrastructure (private and Cloudflare ranges)', async () => {
    const client = aClient();
    const res = await throughRender(['10.0.0.9', '192.168.1.1', CF_EDGE, '173.245.48.99', client, CF_EDGE]);
    assert.equal(res.json().ip, client, 'the walk stops at the first non-infrastructure address from the right');
  });

  test('ignores X-Forwarded-For and X-Forwarded-Proto from a peer that is not a trusted proxy', async () => {
    const direct = '198.51.100.44';
    const res = await throughRender([spoofed(1), aClient()], {
      peer: direct,
      headers: { 'x-forwarded-proto': 'https' },
    });
    assert.equal(res.json().ip, direct, 'a direct (non-proxied) caller cannot claim an address');
    assert.equal(res.json().protocol, 'http', 'and cannot claim the protocol either');
  });

  test('honours X-Forwarded-Proto from a trusted hop (Render terminates TLS upstream)', async () => {
    const res = await throughRender([aClient(), CF_EDGE], { headers: { 'x-forwarded-proto': 'https' } });
    assert.equal(res.json().protocol, 'https');
  });

  test('falls back to the socket peer when there is no X-Forwarded-For', async () => {
    const res = await app.inject({ method: 'GET', url: '/__test/client-ip', remoteAddress: RENDER_LB });
    assert.equal(res.json().ip, RENDER_LB);
  });
});

describe('rate limits cannot be bypassed by rotating X-Forwarded-For (F1)', () => {
  test('global 300/min: a rotating spoofed prefix does not mint new buckets', async () => {
    const client = aClient();
    const codes: number[] = [];
    for (let i = 0; i < 301; i++) {
      const res = await throughRender([spoofed(i), client, CF_EDGE], { url: '/api/health' });
      codes.push(res.statusCode);
      if (res.statusCode === 429) break;
    }
    assert.equal(codes.filter((c) => c === 200).length, 300, 'exactly the 300/min budget from one real client');
    assert.equal(codes[codes.length - 1], 429, 'request 301 is limited despite 301 distinct spoofed values');
    assert.equal(
      codes.filter((c) => c === 429).length,
      1,
      'the limit fired once, on the shared bucket — not once per spoofed value',
    );
  });

  test('login 10/min: credential stuffing cannot rotate its way past the limit', async () => {
    const client = aClient();
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await throughRender([spoofed(100 + i), client, CF_EDGE], {
        url: '/api/auth/login',
        method: 'POST',
        payload: { email: `nobody_${i}@example.com`, password: 'wrong-password-42' },
      });
      codes.push(res.statusCode);
    }
    assert.deepEqual(codes.slice(0, 10), Array(10).fill(401), 'ten real attempts, ten generic 401s');
    assert.equal(codes[10], 429, 'the eleventh is limited even though every request claimed a new IP');
  });

  test('different real clients keep different buckets (limits were not collapsed onto one IP)', async () => {
    const { from, to } = recentWindow(1);
    const url = `/api/market-data/candles?assetClass=forex&symbol=EURUSD&timeframe=1d&from=${from}&to=${to}`;
    const busy = aClient();
    const other = aClient();

    let last = 0;
    for (let i = 0; i < 61; i++) {
      // Unauthenticated on purpose: the limiter runs before the auth guard, so
      // this exercises the 60/min candles bucket without touching market data.
      last = (await throughRender([busy, CF_EDGE], { url })).statusCode;
      if (last === 429) break;
    }
    assert.equal(last, 429, 'the 60/min candles budget is exhausted for that client');

    const fresh = await throughRender([other, CF_EDGE], { url });
    assert.equal(fresh.statusCode, 401, 'a different client still gets through to the auth guard (401, not 429)');
  });

  test('web-proxied traffic: coarse bucket today, per-browser once the Vercel hop is pinned', async () => {
    // Vercel OVERWRITES X-Forwarded-For with the browser address, Cloudflare
    // appends Vercel's egress, Render's LB appends the Cloudflare edge.
    const browser = aClient();
    const chain = [browser, VERCEL_EGRESS, CF_EDGE];

    const today = await throughRender(chain);
    assert.equal(
      today.json().ip,
      VERCEL_EGRESS,
      'fails closed to the Vercel hop: a shared bucket, never a caller-chosen one',
    );

    // The remedy is configuration, not code: pin the hop (Vercel Static IPs).
    const pinnedConfig = makeConfig({
      DATABASE_URL: dbUrl,
      // Same knob an operator would turn in production — the remedy is
      // configuration (Vercel Static IPs), not another code change.
      TRUSTED_PROXY_CIDRS: [...DEFAULT_TRUSTED_PROXIES, VERCEL_EGRESS].join(','),
    });
    const pinned = await buildApp(pinnedConfig, ctx);
    pinned.get('/__test/client-ip', (req) => ({ ip: req.ip }));
    await pinned.ready();
    const after = await pinned.inject({
      method: 'GET',
      url: '/__test/client-ip',
      remoteAddress: RENDER_LB,
      headers: { 'x-forwarded-for': chain.join(', ') },
    });
    assert.equal(after.json().ip, browser, 'per-browser attribution once the hop is trusted');
    await pinned.close();
  });
});
