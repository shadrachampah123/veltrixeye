/**
 * Batch 2 — password recovery + e-mail verification, end-to-end through the
 * real Fastify app, the real migration set and the REAL Resend adapter —
 * pointed at a local HTTP stub by `RESEND_BASE_URL` (never the network, never
 * a real address, never a real key).
 *
 * A fresh app instance is built for every test so the per-IP route limits
 * (which are production values) do not bleed between tests; the per-IP
 * limits themselves are exercised explicitly.
 *
 * Covers the acceptance list:
 *  recovery — valid request, unknown e-mail (no enumeration: identical body),
 *             throttled resend, weak password, invalid / unknown / expired /
 *             superseded / reused token, successful reset, session
 *             invalidation, concurrent resets, per-IP rate limit;
 *  verification — success, replay (already verified), invalid / expired /
 *             superseded / cross-purpose token, resend (cooldown, success,
 *             hourly cap, per-IP limit), concurrent verification,
 *             registration-time link, unauthenticated access;
 *  delivery — provider success, provider failure (one retry), permanent
 *             rejection (no retry), connection error, missing configuration
 *             (honest answers), and no token / address / secret in any
 *             response body.
 */
import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { startEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';
import { createPool, MIGRATIONS_DIR, runMigrations, migrationStatus, hashAccountToken, hashPassword } from '@veltrixeye/core';
import { LEGAL_DOCUMENT_VERSIONS } from '@veltrixeye/contracts';
import { buildApp, createAppContext, type AppContext } from '../src/app.js';
import { loadConfig, type AppConfig } from '../src/config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DB_PORT = 5621;
const STUB_PORT = 4102;
const APP_ORIGIN = 'https://app.example.test';
const STUB_KEY = 're_test_stub_key_never_real';
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

type StubMode = 'ok' | 'reject' | 'permanent' | 'error' | 'slow';
interface StubRequest {
  url: string;
  method: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

/** Local stand-in for api.resend.com. Records every request; answers per `mode`. */
const stub = {
  mode: 'ok' as StubMode,
  requests: [] as StubRequest[],
  server: null as http.Server | null,
};

const mailTo = (r: StubRequest): string => String((r.body.to as string[] | undefined)?.[0] ?? '');
const isResetMail = (r: StubRequest): boolean => String(r.body.subject).startsWith('Reset');
const isVerificationMail = (r: StubRequest): boolean => String(r.body.subject).startsWith('Verify');

function tokenFromLink(text: string): string {
  const match = /#token=([A-Za-z0-9_-]{43})/.exec(text);
  assert.ok(match, `no token link in: ${text.slice(0, 200)}`);
  return match[1]!;
}

/** Wait until `count` requests matching `pred` exist at or after index `from`. */
async function waitForMailCount(pred: (r: StubRequest) => boolean, from: number, count: number, timeoutMs = 5_000): Promise<StubRequest[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = stub.requests.slice(from).filter(pred);
    if (found.length >= count) return found;
    if (Date.now() > deadline) throw new Error(`expected ${count} matching stub request(s), saw ${found.length}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Wait until a request matching `pred` exists at or after index `from`. */
async function waitForMail(pred: (r: StubRequest) => boolean, from = 0, timeoutMs = 5_000): Promise<StubRequest> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = stub.requests.slice(from).find(pred);
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`no matching stub request (saw ${stub.requests.length} total)`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const settle = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));

const baseEnv = {
  NODE_ENV: 'test',
  PORT: '4997',
  HOST: '127.0.0.1',
  DATABASE_SSL_MODE: 'disable',
  SESSION_COOKIE_NAME: 've_session',
  COOKIE_SECURE: 'never',
  LOG_LEVEL: 'silent',
  PUBLIC_APPLICATION_ORIGIN: APP_ORIGIN,
} as const;

const withResend = {
  ...baseEnv,
  RESEND_API_KEY: STUB_KEY,
  NOTIFICATION_FROM: 'VeltrixEye <no-reply@example.test>',
  RESEND_BASE_URL: `http://127.0.0.1:${STUB_PORT}`,
} as const;

let stopDb: () => Promise<void>;
let pool: pg.Pool;
let databaseUrl = '';
let app: Awaited<ReturnType<typeof buildApp>>;
let ctx: AppContext;
let config: AppConfig;

function cookieOf(res: { headers: Record<string, string | number | string[] | undefined> }): string {
  const value = res.headers['set-cookie'];
  const first = Array.isArray(value) ? value[0] : value;
  assert.ok(typeof first === 'string' && first.length > 0, 'expected a session cookie');
  return first.split(';')[0]!;
}

const seq = () => randomBytes(5).toString('hex');

/** Register through the API and wait for the registration-time verification mail. */
async function register(): Promise<{ cookie: string; id: string; email: string }> {
  const email = `user-${seq()}@example.test`;
  const from = stub.requests.length;
  const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { acceptedLegalVersions: LEGAL_DOCUMENT_VERSIONS, email, name: 'Batch Two', password: 'correct-horse-1' } });
  assert.equal(res.statusCode, 201, res.body);
  await waitForMail((r) => mailTo(r) === email && isVerificationMail(r), from);
  return { cookie: cookieOf(res), id: res.json().user.id, email };
}

/** A user + session created directly through the services (no HTTP, no mail). */
async function makeUser(): Promise<{ cookie: string; id: string; email: string }> {
  const email = `direct-${seq()}@example.test`;
  const passwordHash = await hashPassword('correct-horse-1');
  const user = await ctx.users.create({ email, passwordHash, name: 'Direct' });
  const { token } = await ctx.sessions.create(user.id, { ip: '127.0.0.1', userAgent: 'test' });
  return { cookie: `ve_session=${token}`, id: user.id, email };
}

const login = (email: string, pwd: string) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: pwd } });
const forgot = (email: string) => app.inject({ method: 'POST', url: '/api/auth/forgot-password', payload: { email } });
const reset = (token: string, pwd: string) => app.inject({ method: 'POST', url: '/api/auth/reset-password', payload: { token, password: pwd } });
const verify = (token: string) => app.inject({ method: 'POST', url: '/api/auth/verify-email', payload: { token } });
const resend = (cookie: string) => app.inject({ method: 'POST', url: '/api/auth/verify-email/resend', headers: { cookie } });
const verificationStatus = (cookie: string) => app.inject({ method: 'GET', url: '/api/auth/email-verification', headers: { cookie } });

/** Request a reset link for `email`, wait for the background work's mail, return the token that was mailed. */
async function requestReset(email: string): Promise<string> {
  const from = stub.requests.length;
  assert.equal((await forgot(email)).statusCode, 200);
  const mail = await waitForMail((r) => mailTo(r) === email && isResetMail(r), from);
  const token = tokenFromLink(String(mail.body.text));
  rawTokens.add(token);
  return token;
}

/** The verification link that registration mailed to `user`. */
async function registrationToken(email: string, from: number): Promise<string> {
  const mail = await waitForMail((r) => mailTo(r) === email && isVerificationMail(r), from);
  const token = tokenFromLink(String(mail.body.text));
  rawTokens.add(token);
  return token;
}

/** Every response body the tests have seen — scanned for leaked tokens at the end. */
const seenBodies: string[] = [];
const rawTokens = new Set<string>();
function track<T extends { body: string }>(res: T): T {
  seenBodies.push(res.body);
  return res;
}

before(async () => {
  stub.server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      stub.requests.push({ url: req.url ?? '', method: req.method ?? '', headers: req.headers, body: JSON.parse(raw || '{}') as Record<string, unknown> });
      if (stub.mode === 'error') {
        req.socket.destroy();
        return;
      }
      if (stub.mode === 'reject') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'internal error' }));
        return;
      }
      if (stub.mode === 'permanent') {
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: 'validation_error', message: 'recipient rejected' }));
        return;
      }
      if (stub.mode === 'slow') {
        // A slow provider: the HTTP answer must not wait for it.
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: `re_stub_${stub.requests.length}` }));
        }, 1_500);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: `re_stub_${stub.requests.length}` }));
    });
  });
  await new Promise<void>((resolve) => stub.server!.listen(STUB_PORT, '127.0.0.1', resolve));

  const testDir = path.join(root, '.test');
  mkdirSync(testDir, { recursive: true });
  const dataDir = mkdtempSync(path.join(testDir, 'account-recovery-'));
  const db = await startEmbeddedPostgres({ dataDir, port: DB_PORT, user: 'test', password: randomBytes(16).toString('hex'), database: 'veltrixeye_account_recovery' });
  databaseUrl = db.dbUrl;
  pool = createPool({ databaseUrl });
  await runMigrations(pool, MIGRATIONS_DIR);
  config = loadConfig({ ...withResend, DATABASE_URL: databaseUrl } as NodeJS.ProcessEnv);
  ctx = createAppContext(pool, config);
  stopDb = async () => {
    await pool.end();
    await db.stop();
    rmSync(dataDir, { recursive: true, force: true });
  };
});

beforeEach(async () => {
  // Fresh in-memory rate limiter per test (production thresholds are kept).
  if (app) await app.close();
  app = await buildApp(config, ctx);
  await app.ready();
  stub.mode = 'ok';
});

after(async () => {
  await app?.close();
  await new Promise<void>((resolve) => {
    stub.server?.closeAllConnections?.();
    stub.server?.close(() => resolve());
    resolve();
  });
  await stopDb();
});

describe('migration + composition', () => {
  test('the app boots with the account services wired and e-mail configured', async () => {
    const status = await migrationStatus(pool, MIGRATIONS_DIR);
    assert.equal(status.latestApplied, '0047_operator_reconciliation_receipt_binding.sql');
    assert.equal(ctx.accountEmails.configured, true);
    assert.equal(config.notification.resend.baseUrl, `http://127.0.0.1:${STUB_PORT}`);
    for (const [method, url] of [
      ['POST', '/api/auth/forgot-password'],
      ['POST', '/api/auth/reset-password'],
      ['POST', '/api/auth/verify-email'],
      ['POST', '/api/auth/verify-email/resend'],
      ['GET', '/api/auth/email-verification'],
    ] as const) {
      assert.ok(app.hasRoute({ method, url }), `route registered: ${method} ${url}`);
    }
  });

  test('production boot refuses a non-default Resend base URL; a base URL with a path is refused everywhere', () => {
    assert.throws(
      () => loadConfig({ ...withResend, NODE_ENV: 'production', DATABASE_URL: databaseUrl } as NodeJS.ProcessEnv),
      /must be empty in production/,
    );
    assert.throws(
      () => loadConfig({ ...withResend, RESEND_BASE_URL: 'http://127.0.0.1:4102/emails', DATABASE_URL: databaseUrl } as NodeJS.ProcessEnv),
      /without a path/,
    );
    const plain = loadConfig({ ...baseEnv, DATABASE_URL: databaseUrl } as NodeJS.ProcessEnv);
    assert.equal(plain.notification.resend.baseUrl, '');
  });

  test('existing (unverified) users are never locked out: login and /me work with emailVerified=false', async () => {
    const user = await makeUser();
    const me = track(await app.inject({ method: 'GET', url: '/api/users/me', headers: { cookie: user.cookie } }));
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().user.emailVerified, false);
    assert.equal(me.json().user.emailVerifiedAt, null);
    assert.equal((await login(user.email, 'correct-horse-1')).statusCode, 200);
  });
});

describe('POST /api/auth/forgot-password', () => {
  test('unknown e-mail: generic 200, no mail, no token row, no enumeration', async () => {
    const ghost = `nobody-${seq()}@example.test`;
    const before = stub.requests.length;
    const res = track(await forgot(ghost));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().ok, true);
    assert.match(res.json().message, /If an account exists/);
    await ctx.background.waitForInFlight();
    await settle();
    assert.equal(stub.requests.length, before, 'nothing is sent for an unknown address');
    const rows = await pool.query('SELECT count(*)::int AS n FROM account_tokens WHERE recipient = $1', [ghost]);
    assert.equal(rows.rows[0]!.n, 0);
    const audit = await pool.query<{ user_id: string | null; metadata: Record<string, unknown> }>(
      `SELECT user_id, metadata FROM audit_events WHERE action = 'auth.password_reset_requested' AND user_id IS NULL ORDER BY created_at DESC LIMIT 1`,
    );
    assert.equal(audit.rows.length, 1);
    assert.deepEqual(audit.rows[0]!.metadata, { account: 'unknown' });
    assert.ok(!JSON.stringify(audit.rows[0]).includes('@'), 'no address in the audit row');
  });

  test('known e-mail: identical generic 200, one mail with the link, only the digest stored', async () => {
    const user = await register();
    const registrationLink = await registrationToken(user.email, 0);
    const res = track(await forgot(user.email));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().ok, true);
    const mail = await waitForMail((r) => mailTo(r) === user.email && isResetMail(r), 0);
    assert.equal(mail.method, 'POST');
    assert.equal(mail.url, '/emails');
    assert.equal(mail.headers.authorization, `Bearer ${STUB_KEY}`);
    assert.ok(mail.headers['idempotency-key'], 'idempotency key forwarded');
    assert.deepEqual(mail.body.to, [user.email]);
    assert.equal(mail.body.subject, 'Reset your VeltrixEye password');
    assert.equal(mail.body.from, 'VeltrixEye <no-reply@example.test>');
    const text = String(mail.body.text);
    const html = String(mail.body.html);
    const token = tokenFromLink(text);
    rawTokens.add(token);
    assert.ok(text.includes(`${APP_ORIGIN}/reset-password#token=${token}`), 'the link carries the token in the URL fragment');
    assert.ok(html.includes(`${APP_ORIGIN}/reset-password#token=${token}`), 'HTML alternative carries the same link');
    assert.ok(!text.includes('?token=') && !html.includes('?token='), 'no query-string variant of the link anywhere in the mail');
    assert.ok(text.includes('30 minutes'));
    assert.ok(!text.includes('correct-horse'), 'no password in mail');
    assert.notEqual(token, registrationLink, 'a different token from the verification link');

    const stored = await pool.query<{ token_hash: string; purpose: string; recipient: string }>(
      'SELECT token_hash, purpose, recipient FROM account_tokens WHERE user_id = $1 AND purpose = $2',
      [user.id, 'password_reset'],
    );
    assert.equal(stored.rows.length, 1);
    assert.equal(stored.rows[0]!.token_hash, hashAccountToken(token), 'only the digest is stored');
    assert.equal(stored.rows[0]!.recipient, user.email);
    assert.ok(!JSON.stringify(stored.rows).includes(token), 'raw token never persisted');

    const audit = await pool.query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM audit_events WHERE user_id = $1 AND action = 'auth.password_reset_requested' ORDER BY created_at DESC LIMIT 1`,
      [user.id],
    );
    assert.deepEqual(audit.rows[0]!.metadata, { link: 'issued' });
    assert.ok(!JSON.stringify(audit.rows[0]).includes(token));
    assert.ok(!JSON.stringify(audit.rows[0]).includes(user.email));
  });

  test('the response body is byte-identical for known and unknown addresses', async () => {
    const user = await makeUser();
    const known = track(await forgot(user.email));
    const unknown = track(await forgot(`ghost-${seq()}@example.test`));
    assert.equal(known.statusCode, unknown.statusCode);
    assert.equal(known.body, unknown.body);
    await ctx.background.waitForInFlight();
  });

  test('a second request inside the 60 s cooldown answers the same generic body and mints nothing', async () => {
    const user = await makeUser();
    const first = track(await forgot(user.email));
    const second = track(await forgot(user.email));
    assert.equal(second.body, first.body);
    await waitForMailCount((r) => mailTo(r) === user.email && isResetMail(r), 0, 1);
    await ctx.background.waitForInFlight();
    const mails = stub.requests.filter((r) => mailTo(r) === user.email && isResetMail(r));
    assert.equal(mails.length, 1, 'no second reset mail inside the cooldown');
    const rows = await pool.query('SELECT count(*)::int AS n FROM account_tokens WHERE user_id = $1 AND purpose = $2', [user.id, 'password_reset']);
    assert.equal(rows.rows[0]!.n, 1, 'exactly one link minted');
    const audit = await pool.query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM audit_events WHERE user_id = $1 AND action = 'auth.password_reset_requested'`,
      [user.id],
    );
    assert.deepEqual(
      audit.rows.map((r) => r.metadata.link).sort(),
      ['issued', 'throttled'],
      'one request minted the link, the concurrent one was throttled (order-independent)',
    );
  });

  test('malformed bodies are rejected before any lookup', async () => {
    const before = stub.requests.length;
    for (const payload of [{}, { email: 'not-an-email' }, { email: 'a@b.co', extra: 1 }, { email: `${'x'.repeat(250)}@b.co` }]) {
      const res = track(await app.inject({ method: 'POST', url: '/api/auth/forgot-password', payload }));
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
      assert.equal(res.json().error.code, 'invalid_input');
      assert.ok(res.json().error.fields);
    }
    await settle();
    assert.equal(stub.requests.length, before);
  });

  test('structural timing parity: the answer goes out before any lookup, mint or provider call (a 1.5 s slow provider is not felt)', async () => {
    const user = await makeUser();
    const ghost = `ghost-${seq()}@example.test`;
    stub.mode = 'slow';
    try {
      const from = stub.requests.length;
      const t0 = process.hrtime.bigint();
      const known = track(await forgot(user.email));
      const knownMs = Number(process.hrtime.bigint() - t0) / 1e6;
      const t1 = process.hrtime.bigint();
      const unknown = track(await forgot(ghost));
      const unknownMs = Number(process.hrtime.bigint() - t1) / 1e6;
      assert.equal(known.statusCode, 200);
      assert.equal(unknown.statusCode, 200);
      assert.equal(known.body, unknown.body);
      assert.equal(stub.requests.length, from, 'no provider call has even started when the answers are out');
      assert.ok(knownMs < 1_000, `known address answered in ${knownMs.toFixed(0)} ms — without waiting for the 1.5 s provider`);
      assert.ok(unknownMs < 1_000, `unknown address answered in ${unknownMs.toFixed(0)} ms`);
      const mail = await waitForMail((r) => mailTo(r) === user.email && isResetMail(r), from);
      rawTokens.add(tokenFromLink(String(mail.body.text)));
      await ctx.background.waitForInFlight();
      assert.ok(ctx.background.total >= 2, 'both requests were tracked as background work');
      assert.equal(ctx.background.pending, 0, 'nothing is left in flight');
    } finally {
      stub.mode = 'ok';
    }
  });

  test('per-IP limit: the sixth request in 15 minutes is refused', async () => {
    for (let i = 0; i < 5; i += 1) {
      const res = await forgot(`rl-${seq()}@example.test`);
      assert.equal(res.statusCode, 200, `request ${i + 1}`);
    }
    const sixth = track(await forgot(`rl-${seq()}@example.test`));
    assert.equal(sixth.statusCode, 429);
    assert.equal(sixth.json().error.code, 'rate_limited');
  });
});

describe('POST /api/auth/reset-password', () => {
  test('malformed token / weak password → 400 with field errors, token untouched', async () => {
    const user = await makeUser();
    const token = await requestReset(user.email);
    const badShape = track(await reset('too-short', 'Str0ng-pass-1'));
    assert.equal(badShape.statusCode, 400);
    assert.ok(badShape.json().error.fields.token);
    for (const weak of ['short1', 'alllettersOnly', '123456789012', 'a1']) {
      const res = track(await reset(token, weak));
      assert.equal(res.statusCode, 400, weak);
      assert.ok(res.json().error.fields.password, `field error for ${weak}`);
    }
    const ok = track(await reset(token, 'New-str0ng-pass'));
    assert.equal(ok.statusCode, 200, 'the token is still usable after refused attempts');
  });

  test('unknown token → generic 400, nothing changes', async () => {
    const res = track(await reset(randomBytes(32).toString('base64url'), 'New-str0ng-pass'));
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json(), { error: { code: 'invalid_input', message: 'Invalid or expired link' } });
    const audit = await pool.query<{ user_id: string | null; metadata: Record<string, unknown> }>(
      `SELECT user_id, metadata FROM audit_events WHERE action = 'auth.password_reset_failed' ORDER BY created_at DESC LIMIT 1`,
    );
    assert.equal(audit.rows[0]!.user_id, null, 'no account is named in the failure audit');
    assert.deepEqual(audit.rows[0]!.metadata, { reason: 'invalid_token' });
  });

  test('successful reset: new password works, old does not, every session is revoked, requester is signed in', async () => {
    const user = await makeUser();
    const secondDevice = track(await login(user.email, 'correct-horse-1'));
    assert.equal(secondDevice.statusCode, 200);
    const secondCookie = cookieOf(secondDevice);
    const token = await requestReset(user.email);

    const res = track(await reset(token, 'Brand-new-pass-9'));
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { ok: true });
    const newCookie = cookieOf(res);

    assert.equal((await app.inject({ method: 'GET', url: '/api/users/me', headers: { cookie: user.cookie } })).statusCode, 401, 'the first session is revoked');
    assert.equal((await app.inject({ method: 'GET', url: '/api/users/me', headers: { cookie: secondCookie } })).statusCode, 401, 'the other device is revoked');
    const thisDevice = track(await app.inject({ method: 'GET', url: '/api/users/me', headers: { cookie: newCookie } }));
    assert.equal(thisDevice.statusCode, 200, 'the requester is signed in with a fresh session');

    assert.equal((await login(user.email, 'correct-horse-1')).statusCode, 401, 'old password rejected');
    assert.equal((await login(user.email, 'Brand-new-pass-9')).statusCode, 200, 'new password accepted');

    const rows = await pool.query('SELECT count(*)::int AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL', [user.id]);
    assert.equal(rows.rows[0]!.n, 2, 'only sessions created AFTER the reset are live (reset + login)');

    const audit = await pool.query<{ metadata: Record<string, unknown> }>(
      'SELECT metadata FROM audit_events WHERE user_id = $1 AND action = $2',
      [user.id, 'auth.password_reset'],
    );
    assert.equal(audit.rows.length, 1);
    assert.deepEqual(audit.rows[0]!.metadata, { sessionsRevoked: true });
    const notified = await pool.query(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND event_type = 'password_changed'`, [user.id]);
    assert.equal(notified.rows[0]!.n, 1, 'the essential security notification is queued once');
  });

  test('a used link cannot be reused and does not change the (already reset) password', async () => {
    const user = await makeUser();
    const token = await requestReset(user.email);
    assert.equal((await reset(token, 'First-winner-1')).statusCode, 200);
    const replay = track(await reset(token, 'Second-try-22'));
    assert.equal(replay.statusCode, 400);
    assert.equal(replay.json().error.message, 'Invalid or expired link');
    assert.equal((await login(user.email, 'Second-try-22')).statusCode, 401);
    assert.equal((await login(user.email, 'First-winner-1')).statusCode, 200);
  });

  test('a superseded link (a newer request was made) is dead', async () => {
    const user = await makeUser();
    const first = await requestReset(user.email);
    await pool.query(`UPDATE account_tokens SET created_at = created_at - interval '2 minutes' WHERE user_id = $1`, [user.id]);
    const second = await requestReset(user.email);
    assert.notEqual(first, second);
    assert.equal((await reset(first, 'Stale-link-1')).statusCode, 400);
    assert.equal((await reset(second, 'Fresh-link-1')).statusCode, 200);
  });

  test('an expired link is refused even though its digest exists', async () => {
    const user = await makeUser();
    const token = randomBytes(32).toString('base64url');
    rawTokens.add(token);
    await pool.query(
      `INSERT INTO account_tokens (user_id, purpose, token_hash, recipient, created_at, expires_at)
       VALUES ($1, 'password_reset', $2, $3, now() - interval '31 minutes', now() - interval '1 minute')`,
      [user.id, hashAccountToken(token), user.email],
    );
    const res = track(await reset(token, 'Should-not-work-1'));
    assert.equal(res.statusCode, 400);
    assert.equal((await login(user.email, 'Should-not-work-1')).statusCode, 401);
    assert.equal((await login(user.email, 'correct-horse-1')).statusCode, 200, 'the password is untouched');
  });

  test('concurrent resets with the same link: exactly one wins, one password survives', async () => {
    const user = await makeUser();
    const token = await requestReset(user.email);
    const attempts = await Promise.all(Array.from({ length: 8 }, (_, i) => reset(token, `Race-pass-${i}`)));
    const winners = attempts.filter((r) => r.statusCode === 200);
    assert.equal(winners.length, 1, attempts.map((r) => r.statusCode).join(','));
    for (const loser of attempts.filter((r) => r.statusCode !== 200)) {
      assert.equal(loser.statusCode, 400);
      assert.equal(loser.json().error.message, 'Invalid or expired link');
    }
    const live = await pool.query('SELECT count(*)::int AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL', [user.id]);
    assert.equal(live.rows[0]!.n, 1, 'only the winner’s fresh session is live (the registering session was revoked)');
    let working = 0;
    for (let i = 0; i < 8; i += 1) {
      if ((await login(user.email, `Race-pass-${i}`)).statusCode === 200) working += 1;
    }
    assert.equal(working, 1, 'exactly one of the eight passwords is valid');
  });

  test('per-IP limit: the eleventh attempt in 15 minutes is refused', async () => {
    const user = await makeUser();
    const token = await requestReset(user.email);
    for (let i = 0; i < 10; i += 1) {
      const res = await reset(token, `Attempt-${i}-pass`);
      assert.ok([200, 400].includes(res.statusCode), `attempt ${i + 1}: ${res.statusCode}`);
    }
    const eleventh = track(await reset(token, 'Attempt-11-pass'));
    assert.equal(eleventh.statusCode, 429);
    assert.equal(eleventh.json().error.code, 'rate_limited');
  });
});

describe('e-mail verification', () => {
  test('registration mails a verification link; the owner sees pending state; success → verified; replay is idempotent', async () => {
    const user = await register();
    const token = await registrationToken(user.email, 0);
    const mail = stub.requests.find((r) => mailTo(r) === user.email && isVerificationMail(r))!;
    assert.equal(mail.body.subject, 'Verify your email');
    assert.ok(String(mail.body.text).includes(`${APP_ORIGIN}/verify-email#token=${token}`));
    assert.ok(String(mail.body.html).includes('/verify-email#token='));
    assert.ok(!String(mail.body.text).includes('?token='), 'the token never travels in a query string');
    assert.ok(String(mail.body.text).includes('24 hours'));
    const stored = await pool.query<{ token_hash: string }>('SELECT token_hash FROM account_tokens WHERE user_id = $1', [user.id]);
    assert.deepEqual(stored.rows.map((r) => r.token_hash), [hashAccountToken(token)], 'only the digest of the registration link is stored');

    const pending = track(await verificationStatus(user.cookie));
    assert.equal(pending.statusCode, 200);
    assert.equal(pending.json().verified, false);
    assert.equal(pending.json().pending, true);
    assert.equal(pending.json().emailConfigured, true);
    assert.ok(pending.json().resendAfterMs > 0);
    assert.ok(!pending.body.includes(token), 'the status never echoes a token');

    const verified = track(await verify(token));
    assert.equal(verified.statusCode, 200);
    assert.deepEqual(verified.json(), { verified: true, status: 'verified' });
    const me = track(await app.inject({ method: 'GET', url: '/api/users/me', headers: { cookie: user.cookie } }));
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().user.emailVerified, true);
    assert.ok(me.json().user.emailVerifiedAt);

    const replay = track(await verify(token));
    assert.equal(replay.statusCode, 200);
    assert.deepEqual(replay.json(), { verified: true, status: 'already_verified' });

    const done = track(await verificationStatus(user.cookie));
    assert.equal(done.json().verified, true);
    assert.equal(done.json().pending, false);

    const notified = await pool.query(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND event_type = 'account_verified'`, [user.id]);
    assert.equal(notified.rows[0]!.n, 1, 'the account_verified notification is queued exactly once');
    const audit = await pool.query<{ action: string }>('SELECT action FROM audit_events WHERE user_id = $1 AND action LIKE $2 ORDER BY created_at', [user.id, 'auth.email_verif%']);
    assert.deepEqual(audit.rows.map((r) => r.action), ['auth.email_verified', 'auth.email_verification_replayed']);
  });

  test('unknown / malformed / expired / cross-purpose tokens are invalid and change nothing', async () => {
    const user = await makeUser();
    const unknown = track(await verify(randomBytes(32).toString('base64url')));
    assert.equal(unknown.statusCode, 400);
    assert.equal(unknown.json().error.message, 'This verification link is invalid, has expired or has already been used.');
    const malformed = track(await app.inject({ method: 'POST', url: '/api/auth/verify-email', payload: { token: 'nope' } }));
    assert.equal(malformed.statusCode, 400);
    assert.equal(malformed.json().error.code, 'invalid_input');
    const extra = track(await app.inject({ method: 'POST', url: '/api/auth/verify-email', payload: { token: randomBytes(32).toString('base64url'), email: user.email } }));
    assert.equal(extra.statusCode, 400, 'strict body');

    const expired = randomBytes(32).toString('base64url');
    rawTokens.add(expired);
    await pool.query(
      `INSERT INTO account_tokens (user_id, purpose, token_hash, recipient, created_at, expires_at)
       VALUES ($1, 'email_verification', $2, $3, now() - interval '25 hours', now() - interval '1 hour')`,
      [user.id, hashAccountToken(expired), user.email],
    );
    assert.equal((track(await verify(expired))).statusCode, 400);
    const me = track(await app.inject({ method: 'GET', url: '/api/users/me', headers: { cookie: user.cookie } }));
    assert.equal(me.json().user.emailVerified, false, 'nothing changed');

    // A reset link is not a verification link.
    const resetToken = randomBytes(32).toString('base64url');
    rawTokens.add(resetToken);
    await pool.query(
      `INSERT INTO account_tokens (user_id, purpose, token_hash, recipient, expires_at) VALUES ($1, 'password_reset', $2, $3, now() + interval '30 minutes')`,
      [user.id, hashAccountToken(resetToken), user.email],
    );
    assert.equal((track(await verify(resetToken))).statusCode, 400);
  });

  test('a superseded verification link (after resend) cannot verify; the newest one does', async () => {
    const user = await register();
    const first = await registrationToken(user.email, 0);
    const from = stub.requests.length;
    await pool.query(`UPDATE account_tokens SET created_at = created_at - interval '2 minutes' WHERE user_id = $1`, [user.id]);
    const resent = track(await resend(user.cookie));
    assert.equal(resent.statusCode, 200, resent.body);
    assert.deepEqual(resent.json(), { status: 'sent', resendAfterMs: 60_000 });
    const mail = await waitForMail((r) => mailTo(r) === user.email && isVerificationMail(r), from);
    assert.equal(mail.body.subject, 'Verify your email — new link');
    assert.ok(String(mail.body.text).includes('previous link no longer works'));
    const second = tokenFromLink(String(mail.body.text));
    rawTokens.add(second);
    assert.notEqual(first, second);

    assert.equal((track(await verify(first))).statusCode, 400, 'the old link is dead');
    const ok = track(await verify(second));
    assert.deepEqual(ok.json(), { verified: true, status: 'verified' });
    const live = await pool.query(`SELECT count(*)::int AS n FROM account_tokens WHERE user_id = $1 AND purpose = 'email_verification' AND consumed_at IS NULL AND revoked_at IS NULL`, [user.id]);
    assert.equal(live.rows[0]!.n, 0, 'no live verification link remains');
  });

  test('resend: cooldown → 429 with retryAfterMs (owner only); already verified → nothing to do, no mail', async () => {
    const user = await register();
    const before = stub.requests.length;
    const throttled = track(await resend(user.cookie));
    assert.equal(throttled.statusCode, 429);
    assert.equal(throttled.json().error.code, 'rate_limited');
    assert.ok(throttled.json().error.retryAfterMs > 0 && throttled.json().error.retryAfterMs <= 60_000);
    await settle();
    assert.equal(stub.requests.length, before, 'no mail inside the cooldown');

    const token = await registrationToken(user.email, 0);
    assert.equal((await verify(token)).statusCode, 200);
    const done = track(await resend(user.cookie));
    assert.equal(done.statusCode, 200);
    assert.deepEqual(done.json(), { status: 'already_verified', resendAfterMs: 0 });
    await settle();
    assert.equal(stub.requests.length, before, 'no mail once verified');
  });

  test('resend per-account cap: at most 5 links per rolling hour', async () => {
    const user = await register();
    const codes: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      await pool.query(`UPDATE account_tokens SET created_at = created_at - interval '2 minutes' WHERE user_id = $1`, [user.id]);
      const res = track(await resend(user.cookie));
      codes.push(res.statusCode);
      if (res.statusCode === 429) {
        assert.equal(res.json().error.code, 'rate_limited');
        if (i === 4) {
          // 5th request: the route limiter still admits it, so this is the
          // per-account cap answering — with the wait time for the owner.
          assert.ok(res.json().error.retryAfterMs > 0, 'the owner learns how long to wait');
        }
      }
    }
    assert.deepEqual(codes.slice(0, 4), [200, 200, 200, 200], 'registration link + 4 resends');
    assert.deepEqual(codes.slice(4), [429, 429, 429, 429], 'the hourly cap holds (later ones may also hit the per-IP route limit)');
    const rows = await pool.query('SELECT count(*)::int AS n FROM account_tokens WHERE user_id = $1 AND purpose = $2', [user.id, 'email_verification']);
    assert.equal(rows.rows[0]!.n, 5, 'exactly five links exist');
  });

  test('resend per-IP limit: the sixth resend in 15 minutes is refused by the route limiter', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const user = await makeUser();
      const res = track(await resend(user.cookie));
      codes.push(res.statusCode);
      if (res.statusCode === 429) assert.equal(res.json().error.code, 'rate_limited');
    }
    assert.deepEqual(codes, [200, 200, 200, 200, 200, 429]);
  });

  test('concurrent verification with the same link: exactly one "verified", the rest idempotent', async () => {
    const user = await register();
    const token = await registrationToken(user.email, 0);
    const results = await Promise.all(Array.from({ length: 6 }, () => verify(token)));
    assert.ok(results.every((r) => r.statusCode === 200));
    assert.equal(results.filter((r) => r.json().status === 'verified').length, 1);
    assert.equal(results.filter((r) => r.json().status === 'already_verified').length, 5);
    const notified = await pool.query(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND event_type = 'account_verified'`, [user.id]);
    assert.equal(notified.rows[0]!.n, 1);
  });

  test('verification endpoints require a session where they should', async () => {
    assert.equal((track(await app.inject({ method: 'GET', url: '/api/auth/email-verification' }))).statusCode, 401);
    assert.equal((track(await app.inject({ method: 'POST', url: '/api/auth/verify-email/resend', payload: {} }))).statusCode, 401);
    const anonVerify = track(await verify(randomBytes(32).toString('base64url')));
    assert.equal(anonVerify.statusCode, 400, 'anonymous verification is allowed (the link is the credential) and answers generically');
  });
});

describe('delivery honesty', () => {
  test('provider 500: the request still answers generically, one retry is made, the token stays valid', async () => {
    const user = await makeUser();
    stub.mode = 'reject';
    try {
      const from = stub.requests.length;
      const res = track(await forgot(user.email));
      assert.equal(res.statusCode, 200);
      assert.match(res.json().message, /If an account exists/);
      const resetMails = await waitForMailCount((r) => mailTo(r) === user.email && isResetMail(r), from, 2);
      await ctx.background.waitForInFlight();
      assert.equal(stub.requests.slice(from).filter((r) => mailTo(r) === user.email && isResetMail(r)).length, 2, 'one attempt + one retry for a retryable provider failure');
      const first = resetMails[0]!;
      const retry = resetMails[1]!;
      assert.equal(retry.body.text, first.body.text, 'the retry is the same message');
      assert.ok(first.headers['idempotency-key']);
      assert.equal(retry.headers['idempotency-key'], first.headers['idempotency-key'], 'same idempotency key on retry (the provider can collapse a duplicate)');
      const rows = await pool.query<{ token_hash: string }>('SELECT token_hash FROM account_tokens WHERE user_id = $1 AND purpose = $2', [user.id, 'password_reset']);
      assert.equal(rows.rows.length, 1, 'the account state is consistent: exactly one live link');
      const token = tokenFromLink(String(first.body.text));
      rawTokens.add(token);
      assert.equal(rows.rows[0]!.token_hash, hashAccountToken(token));
      stub.mode = 'ok';
      assert.equal((await reset(token, 'After-outage-1')).statusCode, 200, 'the link that failed to send is the link that was stored');
    } finally {
      stub.mode = 'ok';
    }
  });

  test('provider 422 (permanent): no retry, generic response, nothing claimed', async () => {
    const user = await makeUser();
    stub.mode = 'permanent';
    try {
      const from = stub.requests.length;
      const res = track(await forgot(user.email));
      assert.equal(res.statusCode, 200);
      await waitForMail((r) => mailTo(r) === user.email && isResetMail(r), from);
      await ctx.background.waitForInFlight();
      await settle(400);
      const resetMails = stub.requests.slice(from).filter((r) => mailTo(r) === user.email && isResetMail(r));
      assert.equal(resetMails.length, 1, 'a permanent rejection is not retried');
      const rows = await pool.query('SELECT count(*)::int AS n FROM account_tokens WHERE user_id = $1 AND purpose = $2', [user.id, 'password_reset']);
      assert.equal(rows.rows[0]!.n, 1, 'the link still exists: the user may request another after the cooldown');
    } finally {
      stub.mode = 'ok';
    }
  });

  test('provider connection error: generic response, retry attempted, account consistent', async () => {
    const user = await makeUser();
    stub.mode = 'error';
    try {
      const from = stub.requests.length;
      const res = track(await forgot(user.email));
      assert.equal(res.statusCode, 200);
      await waitForMailCount((r) => mailTo(r) === user.email && isResetMail(r), from, 2);
      await ctx.background.waitForInFlight();
      await settle(400);
      const resetMails = stub.requests.slice(from).filter((r) => mailTo(r) === user.email && isResetMail(r));
      assert.equal(resetMails.length, 2, 'a connection error is retried once');
      const rows = await pool.query('SELECT count(*)::int AS n FROM account_tokens WHERE user_id = $1', [user.id]);
      assert.equal(rows.rows[0]!.n, 1);
    } finally {
      stub.mode = 'ok';
    }
  });

  test('missing configuration: anonymous flows stay generic and consistent; the owner is told honestly (503 / emailConfigured=false)', async () => {
    await settle();
    const bare = loadConfig({ ...baseEnv, DATABASE_URL: databaseUrl } as NodeJS.ProcessEnv);
    assert.equal(bare.notification.resend.apiKey, '');
    const bareCtx = createAppContext(pool, bare);
    assert.equal(bareCtx.accountEmails.configured, false);
    const bareApp = await buildApp(bare, bareCtx);
    await bareApp.ready();
    try {
      const before = stub.requests.length;
      const res = track(await bareApp.inject({ method: 'POST', url: '/api/auth/forgot-password', payload: { email: `bare-${seq()}@example.test` } }));
      assert.equal(res.statusCode, 200);
      assert.match(res.json().message, /If an account exists/);
      await bareCtx.background.waitForInFlight();
      await settle();
      assert.equal(stub.requests.length, before, 'nothing can be sent — and nothing pretends to');

      const email = `bare-user-${seq()}@example.test`;
      const from = stub.requests.length;
      const reg = await bareApp.inject({ method: 'POST', url: '/api/auth/register', payload: { acceptedLegalVersions: LEGAL_DOCUMENT_VERSIONS, email, name: 'Bare', password: 'correct-horse-1' } });
      assert.equal(reg.statusCode, 201, 'registration never depends on mail');
      const cookie = cookieOf(reg);
      await settle();
      assert.equal(stub.requests.length, from, 'no verification mail without configuration');
      const status = track(await bareApp.inject({ method: 'GET', url: '/api/auth/email-verification', headers: { cookie } }));
      assert.equal(status.json().emailConfigured, false);
      assert.equal(status.json().pending, true, 'the registration link was minted and is waiting for a resend once mail is configured');
      await pool.query(`UPDATE account_tokens SET created_at = created_at - interval '2 minutes' WHERE user_id = $1`, [reg.json().user.id]);
      const honest = track(await bareApp.inject({ method: 'POST', url: '/api/auth/verify-email/resend', headers: { cookie } }));
      assert.equal(honest.statusCode, 503, 'no adapter can send: the owner is told, not promised a mail');
      assert.equal(honest.json().error.code, 'provider_unavailable');
      const rows = await pool.query('SELECT count(*)::int AS n FROM account_tokens WHERE user_id = $1', [reg.json().user.id]);
      assert.equal(rows.rows[0]!.n, 1, 'a refused resend mints nothing');
      assert.equal(stub.requests.length, from);
    } finally {
      await bareApp.close();
    }
  });

  test('no token, address or secret ever appears in a response body', () => {
    for (const body of seenBodies) {
      for (const token of rawTokens) {
        assert.ok(!body.includes(token), `response leaked a token: ${body.slice(0, 120)}`);
      }
      assert.ok(!body.includes(STUB_KEY), 'response leaked the provider key');
      assert.equal(/[?&]token=[A-Za-z0-9_-]{43}/.test(body), false, `response carried a link: ${body.slice(0, 120)}`);
    }
    for (const token of rawTokens) assert.match(token, TOKEN_RE);
    assert.ok(rawTokens.size >= 8, `tokens observed: ${rawTokens.size}`);
    // Every stub request was a POST to /emails with the test key and one recipient.
    for (const r of stub.requests) {
      assert.equal(r.url, '/emails');
      assert.equal(r.headers.authorization, `Bearer ${STUB_KEY}`);
      assert.equal((r.body.to as string[]).length, 1);
      assert.ok(String((r.body.to as string[])[0]).endsWith('@example.test'), 'only synthetic addresses are ever mailed');
    }
  });
});
