/**
 * Central notification system — HTTP integration (migration 0041).
 *
 * Exercises routes/user-notifications.ts through the real Fastify app:
 * session auth, owner isolation, read/unread, settings locks, the WhatsApp
 * verification + consent flow, and the worker-token internal routes
 * (monitoring report → admin alert state, broadcast, outbox run/maintenance).
 *
 * Order matters: the outbox drain (`messages/run`) runs BEFORE any WhatsApp
 * job exists. The WhatsApp adapter is "configured" with a fake token here, and
 * a drain afterwards would attempt real network sends from the test.
 *
 * Phone routes are limited to 5 requests / 15 min per IP (all `inject` calls
 * share 127.0.0.1): this file uses exactly four.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { startEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';
import { createPool, MIGRATIONS_DIR, runMigrations } from '@veltrixeye/core';
import { LEGAL_DOCUMENT_VERSIONS } from '@veltrixeye/contracts';
import { buildApp, createAppContext } from '../src/app.js';
import { loadConfig, type AppConfig } from '../src/config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const port = 5483;
const WORKER_TOKEN = `test-worker-${randomBytes(8).toString('hex')}`;
const OPERATOR_EMAIL = 'operator@example.test';
const OPERATOR_WHATSAPP = '+15555550123';
let stop: () => Promise<void>;
let pool: pg.Pool;
let app: Awaited<ReturnType<typeof buildApp>>;
/** Same database, but no WhatsApp credentials and no worker token registered. */
let appBare: Awaited<ReturnType<typeof buildApp>>;
/** Registered once in `before`: /api/auth/register is limited to 5/hour per IP. */
let alice: { cookie: string; id: string };
let bob: { cookie: string; id: string };
let mallory: { cookie: string; id: string };
let bareUser: { cookie: string; id: string };

const baseEnv = {
  NODE_ENV: 'test', PORT: '4998', HOST: '127.0.0.1', DATABASE_SSL_MODE: 'disable',
  SESSION_COOKIE_NAME: 've_session', COOKIE_SECURE: 'never', LOG_LEVEL: 'silent',
  PHONE_VERIFICATION_PEPPER: 'test-pepper-not-a-secret',
  ADMIN_ALERT_EMAIL: OPERATOR_EMAIL, ADMIN_ALERT_WHATSAPP: OPERATOR_WHATSAPP, ADMIN_ALERT_REMINDER_MINUTES: '5',
} as const;
const config = (url: string, extra: Record<string, string> = {}): AppConfig =>
  loadConfig({ ...baseEnv, DATABASE_URL: url, ...extra } as NodeJS.ProcessEnv);

const email = () => `m93_${randomBytes(5).toString('hex')}@example.com`;
function cookie(res: { headers: Record<string, string | number | string[] | undefined> }): string {
  const value = res.headers['set-cookie'];
  return String(Array.isArray(value) ? value[0] : value ?? '').split(';')[0] ?? '';
}
async function register(target: typeof app = app): Promise<{ cookie: string; id: string }> {
  const res = await target.inject({ method: 'POST', url: '/api/auth/register', payload: { acceptedLegalVersions: LEGAL_DOCUMENT_VERSIONS, email: email(), name: 'M93', password: 'correct-horse-42' } });
  assert.equal(res.statusCode, 201, res.body);
  return { cookie: cookie(res), id: res.json().user.id };
}
const worker = { 'x-veltrixeye-worker-token': WORKER_TOKEN };

function report(overrides: Array<Partial<{ key: string; status: string; severity: string; title: string; detail: string }>> = []) {
  const check = (key: string, service: string) => ({ key, service, status: 'ok', severity: 'info', title: `${service} is up`, detail: 'HTTP 200', link: null, latencyMs: 10, evidence: null });
  const checks = [
    check('website', 'Website'),
    check('api_ready', 'API'),
    check('backup_schedule', 'GitHub Actions: neon-r2-backup.yml'),
    check('backup_workflow', 'GitHub Actions: neon-r2-backup.yml'),
    check('backup_r2_upload', 'GitHub Actions: neon-r2-backup.yml'),
    check('backup_rehearsal', 'GitHub Actions: neon-r2-backup.yml'),
  ];
  for (const over of overrides) Object.assign(checks.find((c) => c.key === over.key)!, over);
  return { source: 'github-actions', checkedAt: new Date().toISOString(), runUrl: 'https://github.com/example/example/actions/runs/1', checks };
}

describe('Central notification system — HTTP surface', () => {
  before(async () => {
    const dataDir = path.join(root, '.test', 'pg-m93-user-notifications');
    rmSync(dataDir, { recursive: true, force: true });
    const db = await startEmbeddedPostgres({ dataDir, port, user: 'test', password: randomBytes(16).toString('hex'), database: 'veltrixeye_m93_api' });
    stop = db.stop;
    pool = createPool({ databaseUrl: db.dbUrl });
    await runMigrations(pool, MIGRATIONS_DIR);
    const full = config(db.dbUrl, {
      NOTIFICATION_WORKER_TOKEN: WORKER_TOKEN,
      WHATSAPP_TOKEN: 'EAAG-fake-token-for-tests-only', WHATSAPP_PHONE_NUMBER_ID: '107700000000000',
      // User-facing WhatsApp also needs the opt-out webhook secret (see app.ts).
      WHATSAPP_APP_SECRET: 'test-app-secret-not-a-real-one',
    });
    app = await buildApp(full, createAppContext(pool, full));
    await app.ready();
    const bare = config(db.dbUrl);
    appBare = await buildApp(bare, createAppContext(pool, bare));
    await appBare.ready();
    alice = await register();
    bob = await register();
    mallory = await register();
    bareUser = await register(appBare);
  }, { timeout: 180_000 });
  after(async () => { await app?.close(); await appBare?.close(); await pool?.end(); await stop?.(); });

  test('every user route requires a session; internal routes need the worker token (401 / 404 when unconfigured)', async () => {
    for (const url of ['/api/notifications', '/api/notifications/unread-count', '/api/notifications/settings']) {
      const res = await app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 401, `${url} → ${res.statusCode}`);
    }
    for (const [method, url] of [['POST', '/api/notifications/read-all'], ['POST', '/api/notifications/phone'], ['POST', '/api/notifications/whatsapp/opt-in'], ['DELETE', '/api/notifications/phone']] as const) {
      const res = await app.inject({ method, url, payload: method === 'POST' && url.endsWith('/phone') ? { phone: '+233205550101' } : {} });
      assert.equal(res.statusCode, 401, `${method} ${url} → ${res.statusCode}`);
    }
    // Internal: registered only when a worker token is configured.
    for (const [method, url] of [['POST', '/api/internal/monitoring/report'], ['GET', '/api/internal/monitoring/status'], ['POST', '/api/internal/notifications/messages/run'], ['POST', '/api/internal/notifications/broadcast']] as const) {
      const bare = await appBare.inject({ method, url, headers: { 'x-veltrixeye-worker-token': 'anything' }, payload: {} });
      assert.equal(bare.statusCode, 404, `${url} without NOTIFICATION_WORKER_TOKEN → ${bare.statusCode}`);
      const missing = await app.inject({ method, url, payload: {} });
      assert.equal(missing.statusCode, 401, `${url} without a token → ${missing.statusCode}`);
      const wrong = await app.inject({ method, url, headers: { 'x-veltrixeye-worker-token': `not-${WORKER_TOKEN}` }, payload: {} });
      assert.equal(wrong.statusCode, 401, `${url} with a wrong token → ${wrong.statusCode}`);
      // A session cookie is NOT a worker token.
      const sessionOnly = await app.inject({ method, url, headers: { cookie: bob.cookie }, payload: {} });
      assert.equal(sessionOnly.statusCode, 401, `${url} with a user session only → ${sessionOnly.statusCode}`);
    }
  });

  test('inbox: registration welcome item, own-list isolation, foreign ids masked as 404, read / read-all, unread filter', async () => {
    const aliceList = await app.inject({ method: 'GET', url: '/api/notifications', headers: { cookie: alice.cookie } });
    assert.equal(aliceList.statusCode, 200, aliceList.body);
    const list = aliceList.json();
    assert.equal(list.notifications.length, 1);
    const welcome = list.notifications[0];
    assert.equal(welcome.eventType, 'welcome');
    assert.equal(welcome.category, 'account');
    assert.equal(welcome.readAt, null);
    assert.equal(list.unreadCount, 1);
    assert.equal(list.nextBefore, null);
    assert.equal(aliceList.body.includes('@example.com'), false, 'inbox never echoes the e-mail address');
    assert.ok(Array.isArray(welcome.deliveries) && welcome.deliveries.length === 1 && welcome.deliveries[0].channel === 'email', 'the e-mail copy is visible with its delivery status');
    assert.ok(['pending', 'unavailable', 'processing'].includes(welcome.deliveries[0].status), `no Resend key in tests → not delivered: ${welcome.deliveries[0].status}`);

    // Bob sees only his own items; Alice's id is a 404 for him.
    const bobList = await app.inject({ method: 'GET', url: '/api/notifications', headers: { cookie: bob.cookie } });
    assert.equal(bobList.json().notifications.some((n: { id: string }) => n.id === welcome.id), false);
    const foreign = await app.inject({ method: 'POST', url: `/api/notifications/${welcome.id}/read`, headers: { cookie: bob.cookie } });
    assert.equal(foreign.statusCode, 404);
    const stillUnread = await app.inject({ method: 'GET', url: '/api/notifications/unread-count', headers: { cookie: alice.cookie } });
    assert.equal(stillUnread.json().unreadCount, 1);

    const read = await app.inject({ method: 'POST', url: `/api/notifications/${welcome.id}/read`, headers: { cookie: alice.cookie } });
    assert.equal(read.statusCode, 200, read.body);
    assert.equal(read.json().updated, true);
    const after = await app.inject({ method: 'GET', url: '/api/notifications?unread=true', headers: { cookie: alice.cookie } });
    assert.equal(after.json().notifications.length, 0);
    assert.equal(after.json().unreadCount, 0);
    const all = await app.inject({ method: 'GET', url: '/api/notifications?unread=false', headers: { cookie: alice.cookie } });
    assert.notEqual(all.json().notifications[0].readAt, null);
    const readAll = await app.inject({ method: 'POST', url: '/api/notifications/read-all', headers: { cookie: alice.cookie } });
    assert.equal(readAll.json().updated, 0, 'nothing left to mark');
    assert.equal((await app.inject({ method: 'POST', url: '/api/notifications/not-a-uuid/read', headers: { cookie: alice.cookie } })).statusCode, 404);
    assert.equal((await app.inject({ method: 'GET', url: '/api/notifications?limit=500', headers: { cookie: alice.cookie } })).statusCode, 400, 'limit is bounded');
  });

  test('a password change raises an essential security notification (in-app, unread, e-mail copy queued) without leaking secrets or request metadata', async () => {
    const changed = await app.inject({ method: 'POST', url: '/api/users/me/password', headers: { cookie: bob.cookie }, payload: { currentPassword: 'correct-horse-42', newPassword: 'battery-staple-99' } });
    assert.equal(changed.statusCode, 200, changed.body);
    assert.notEqual(cookie(changed), bob.cookie, 'the session is rotated');
    bob.cookie = cookie(changed); // every other session was revoked; later tests reuse Bob
    const list = await app.inject({ method: 'GET', url: '/api/notifications', headers: { cookie: bob.cookie } });
    assert.equal(list.statusCode, 200, list.body);
    const item = list.json().notifications.find((n: { eventType: string }) => n.eventType === 'password_changed');
    assert.ok(item, 'password_changed item present');
    assert.equal(item.category, 'security');
    assert.equal(item.readAt, null);
    assert.ok(item.deliveries.some((d: { channel: string }) => d.channel === 'email'), 'e-mail copy queued even though the user never touched preferences');
    assert.equal(item.body.includes('battery-staple-99'), false);
    assert.equal(item.body.includes('correct-horse-42'), false);
    assert.equal(item.body.includes('127.0.0.1'), false, 'no client IP in the message');
    assert.equal(list.body.includes('Mozilla'), false, 'no user agent in the message');
    assert.equal(list.json().unreadCount, 2);
  });

  test('outbox run + maintenance via the worker token: honest `unavailable` without an e-mail provider, expiry reminders, depth', async () => {
    // Runs before any WhatsApp job exists (see file header). Only e-mail copies
    // of welcome items are pending, and no Resend key is configured.
    const run = await app.inject({ method: 'POST', url: '/api/internal/notifications/messages/run', headers: worker, payload: { batchSize: 100 } });
    assert.equal(run.statusCode, 200, run.body);
    const result = run.json();
    assert.ok(result.claimed >= 1);
    assert.equal(result.unavailable, result.claimed, 'every pending job is an e-mail copy with no provider → unavailable, nothing faked as delivered');
    assert.equal(result.delivered, 0);
    const row = await pool.query<{ status: string; failure_category: string }>(`SELECT status, failure_category FROM message_deliveries WHERE channel = 'email' LIMIT 1`);
    assert.deepEqual({ ...row.rows[0] }, { status: 'unavailable', failure_category: 'configuration' });

    const maintenance = await app.inject({ method: 'POST', url: '/api/internal/notifications/messages/maintenance', headers: worker, payload: {} });
    assert.equal(maintenance.statusCode, 200, maintenance.body);
    const m = maintenance.json();
    assert.equal(typeof m.deleted, 'number');
    assert.equal(typeof m.historyCapped, 'number');
    assert.deepEqual(Object.keys(m.reminders).sort(), ['notified', 'scanned']);
    assert.equal(m.requeued, 0, 'still no e-mail provider → nothing re-queued');
    assert.ok(m.depth && typeof m.depth.pending === 'number');
    assert.equal((await app.inject({ method: 'POST', url: '/api/internal/notifications/messages/run', headers: worker, payload: { batchSize: 100000 } })).statusCode, 400);

    // Operator replay: only recoverable failures, bounded, worker-token only.
    const insertFailed = (userId: string, category: string, channel: 'email' | 'whatsapp') =>
      pool.query(
        `INSERT INTO message_deliveries (scope, user_id, alert_key, channel, template, idempotency_key, payload, recipient, status, attempts, max_attempts, failure_category)
         VALUES ('user', $1, 'replay-test', $2, 'user.announcement.v1', $3, '{"template":"t","subject":"s","text":"b","data":{}}'::jsonb, $4, 'failed', 5, 5, $5)`,
        [userId, channel, randomBytes(32).toString('hex'), `${randomBytes(4).toString('hex')}@example.test`, category],
      );
    await insertFailed(alice.id, 'timeout', 'email');
    await insertFailed(alice.id, 'configuration', 'email');
    await insertFailed(alice.id, 'permanent', 'email');
    await insertFailed(bob.id, 'timeout', 'whatsapp');
    const replayUrl = '/api/internal/notifications/messages/replay';
    assert.equal((await appBare.inject({ method: 'POST', url: replayUrl, headers: { 'x-veltrixeye-worker-token': 'anything' }, payload: {} })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: replayUrl, payload: {} })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: replayUrl, headers: worker, payload: { limit: 5000 } })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: replayUrl, headers: worker, payload: { id: 'x' } })).statusCode, 400, 'rows can never be named');
    const replayed = await app.inject({ method: 'POST', url: replayUrl, headers: worker, payload: { scope: 'user', channel: 'email', limit: 1 } });
    assert.equal(replayed.statusCode, 200, replayed.body);
    assert.deepEqual(replayed.json(), { replayed: 1 });
    const statuses = await pool.query<{ failure_category: string; status: string; attempts: number }>(`SELECT failure_category, status, attempts FROM message_deliveries WHERE user_id = $1 AND alert_key = 'replay-test' ORDER BY created_at`, [alice.id]);
    // Oldest recoverable first (timeout), then the configuration failure, never the permanent one.
    assert.deepEqual(statuses.rows.map((r) => `${r.failure_category}:${r.status}:${r.attempts}`), ['none:pending:0', 'configuration:failed:5', 'permanent:failed:5']);
    const rest = await app.inject({ method: 'POST', url: replayUrl, headers: worker, payload: {} });
    assert.deepEqual(rest.json(), { replayed: 2 }, 'the remaining configuration failure + bob\'s WhatsApp timeout');
    const audit = await pool.query<{ metadata: { replayed: number; channel: string | null } }>(`SELECT metadata FROM audit_events WHERE action = 'notification.replay' ORDER BY id DESC LIMIT 1`);
    assert.deepEqual(audit.rows[0]!.metadata, { scope: null, channel: null, limit: null, replayed: 2 });
  });

  test('settings: defaults, strict schema, essential categories immutable, no user id can be supplied, WhatsApp channel needs consent', async () => {
    const initial = await app.inject({ method: 'GET', url: '/api/notifications/settings', headers: { cookie: alice.cookie } });
    assert.equal(initial.statusCode, 200, initial.body);
    const s = initial.json();
    assert.deepEqual(s.channels, { inApp: true, email: true, whatsapp: false });
    assert.deepEqual(s.categories, { account: true, security: true, strategy: true, billing: true, platform: true });
    assert.deepEqual(s.lockedCategories, ['account', 'security']);
    assert.equal(s.whatsapp.verified, false);
    assert.equal(s.whatsapp.optedIn, false);
    assert.equal(s.whatsapp.marketingOptedIn, false);
    assert.equal(s.whatsapp.maskedPhone, null);
    assert.equal(s.whatsappAvailable, true, 'a WhatsApp provider is configured on this app');
    assert.equal(s.emailAvailable, false, 'no e-mail provider is configured here — the UI can say so');

    const essential = await app.inject({ method: 'PUT', url: '/api/notifications/settings', headers: { cookie: alice.cookie }, payload: { categories: { security: false } } });
    assert.equal(essential.statusCode, 400, 'security cannot be switched off — rejected by the schema, not silently dropped');
    const forgedUser = await app.inject({ method: 'PUT', url: '/api/notifications/settings', headers: { cookie: alice.cookie }, payload: { categories: { strategy: false }, userId: bob.id } });
    assert.equal(forgedUser.statusCode, 400, 'body is strict: there is no user parameter to forge');
    const whatsappEarly = await app.inject({ method: 'PUT', url: '/api/notifications/settings', headers: { cookie: alice.cookie }, payload: { channels: { whatsapp: true } } });
    assert.equal(whatsappEarly.statusCode, 409);
    assert.equal(whatsappEarly.json().error.code, 'not_verified');

    const updated = await app.inject({ method: 'PUT', url: '/api/notifications/settings', headers: { cookie: alice.cookie }, payload: { channels: { inApp: false }, categories: { strategy: false, platform: false } } });
    assert.equal(updated.statusCode, 200, updated.body);
    assert.equal(updated.json().channels.inApp, false);
    assert.equal(updated.json().categories.strategy, false);
    assert.equal(updated.json().categories.security, true);
    const reread = await app.inject({ method: 'GET', url: '/api/notifications/settings', headers: { cookie: alice.cookie } });
    assert.equal(reread.json().channels.inApp, false);
    // Another account's settings are untouched.
    assert.equal((await app.inject({ method: 'GET', url: '/api/notifications/settings', headers: { cookie: bob.cookie } })).json().categories.strategy, true);
  });

  test('WhatsApp: code request (masked, never returned), verify, explicit opt-in / marketing / opt-out, number ownership, removal; 503 without a provider', async () => {
    // Phone request #1 (of 3 on this app; DELETE shares the bucket)
    const requested = await app.inject({ method: 'POST', url: '/api/notifications/phone', headers: { cookie: alice.cookie }, payload: { phone: '(020) 555-0101' } });
    assert.equal(requested.statusCode, 200, requested.body);
    const r = requested.json();
    assert.equal(r.verificationPending, true);
    assert.equal(r.maskedPhone, '+233••••••101');
    assert.equal('debugCode' in r, false, 'the code is never part of the response');
    assert.equal(requested.body.includes('5550101'), false, 'the full number never appears in the response');
    assert.equal(requested.body.includes('0205550101'), false);
    // The test acts as the WhatsApp provider: the code is only in the outbox job.
    const code = await pool.query<{ code: string }>(`SELECT payload->'whatsapp'->'parameters'->>0 AS code FROM message_deliveries WHERE user_id = $1 AND template = 'phone.verification.whatsapp.v1'`, [alice.id]);
    assert.match(code.rows[0]!.code, /^\d{6}$/);
    const stored = await pool.query(`SELECT verification_code_hash, verified_at FROM user_phone_contacts WHERE user_id = $1`, [alice.id]);
    assert.equal(stored.rows[0].verified_at, null);
    assert.equal(String(stored.rows[0].verification_code_hash).includes(code.rows[0]!.code), false, 'only a digest is stored');

    // Consent is refused before verification (registration ≠ consent)
    const earlyOptIn = await app.inject({ method: 'POST', url: '/api/notifications/whatsapp/opt-in', headers: { cookie: alice.cookie } });
    assert.equal(earlyOptIn.statusCode, 400);
    assert.equal(earlyOptIn.json().error.code, 'not_verified');

    const wrong = await app.inject({ method: 'POST', url: '/api/notifications/phone/verify', headers: { cookie: alice.cookie }, payload: { code: '000000' === code.rows[0]!.code ? '111111' : '000000' } });
    assert.equal(wrong.statusCode, 400);
    assert.equal(wrong.json().error.code, 'wrong_code');
    const verified = await app.inject({ method: 'POST', url: '/api/notifications/phone/verify', headers: { cookie: alice.cookie }, payload: { code: code.rows[0]!.code } });
    assert.equal(verified.statusCode, 200, verified.body);
    assert.deepEqual({ verified: verified.json().verified, optedIn: verified.json().whatsappOptedIn, masked: verified.json().maskedPhone }, { verified: true, optedIn: false, masked: '+233••••••101' });

    // Marketing before WhatsApp opt-in is refused
    const marketingEarly = await app.inject({ method: 'POST', url: '/api/notifications/whatsapp/marketing/opt-in', headers: { cookie: alice.cookie } });
    assert.equal(marketingEarly.statusCode, 400);
    const optedIn = await app.inject({ method: 'POST', url: '/api/notifications/whatsapp/opt-in', headers: { cookie: alice.cookie } });
    assert.equal(optedIn.statusCode, 200, optedIn.body);
    assert.deepEqual({ optedIn: optedIn.json().optedIn, marketingOptedIn: optedIn.json().marketingOptedIn, verified: optedIn.json().verified }, { optedIn: true, marketingOptedIn: false, verified: true });
    const marketing = await app.inject({ method: 'POST', url: '/api/notifications/whatsapp/marketing/opt-in', headers: { cookie: alice.cookie } });
    assert.equal(marketing.json().marketingOptedIn, true);
    const settingsNow = await app.inject({ method: 'GET', url: '/api/notifications/settings', headers: { cookie: alice.cookie } });
    assert.equal(settingsNow.json().whatsapp.optedIn, true);
    assert.equal(settingsNow.json().whatsapp.marketingOptedIn, true);
    assert.notEqual(settingsNow.json().whatsapp.optedInAt, null);
    const channelOn = await app.inject({ method: 'PUT', url: '/api/notifications/settings', headers: { cookie: alice.cookie }, payload: { channels: { whatsapp: true } } });
    assert.equal(channelOn.statusCode, 200, channelOn.body);
    assert.equal(channelOn.json().channels.whatsapp, true);

    // Opt-out is immediate and withdraws marketing consent as well
    const optedOut = await app.inject({ method: 'POST', url: '/api/notifications/whatsapp/opt-out', headers: { cookie: alice.cookie } });
    assert.deepEqual({ optedIn: optedOut.json().optedIn, marketingOptedIn: optedOut.json().marketingOptedIn }, { optedIn: false, marketingOptedIn: false });
    const afterOut = await app.inject({ method: 'GET', url: '/api/notifications/settings', headers: { cookie: alice.cookie } });
    assert.equal(afterOut.json().channels.whatsapp, false, 'the channel switch falls back when consent is withdrawn');
    assert.equal(afterOut.json().whatsapp.verified, true, 'the number itself stays verified');

    // Another account cannot claim Alice's number (phone request #2) — 409, the
    // same answer a concurrent claim gets (never a 500, never a 200).
    const stolen = await app.inject({ method: 'POST', url: '/api/notifications/phone', headers: { cookie: mallory.cookie }, payload: { phone: '+233 20 555 0101' } });
    assert.equal(stolen.statusCode, 409);
    assert.equal(stolen.json().error.code, 'phone_unavailable');
    const malloryJobs = await pool.query(`SELECT count(*)::int AS n FROM message_deliveries WHERE user_id = $1 AND template = 'phone.verification.whatsapp.v1'`, [mallory.id]);
    assert.equal(malloryJobs.rows[0]!.n, 0, 'no code was sent anywhere on the attacker\'s request');
    const malloryVerify = await app.inject({ method: 'POST', url: '/api/notifications/phone/verify', headers: { cookie: mallory.cookie }, payload: { code: code.rows[0]!.code } });
    assert.equal(malloryVerify.statusCode, 400, 'a code issued to Alice does not verify Mallory');

    // Removal (phone request #3: DELETE shares the bucket)
    const removed = await app.inject({ method: 'DELETE', url: '/api/notifications/phone', headers: { cookie: alice.cookie } });
    assert.equal(removed.statusCode, 200, removed.body);
    assert.equal(removed.json().removed, true);
    const afterRemove = await app.inject({ method: 'GET', url: '/api/notifications/settings', headers: { cookie: alice.cookie } });
    assert.equal(afterRemove.json().whatsapp.verified, false);
    assert.equal(afterRemove.json().whatsapp.maskedPhone, null);
    const optInAfterRemove = await app.inject({ method: 'POST', url: '/api/notifications/whatsapp/opt-in', headers: { cookie: alice.cookie } });
    assert.equal(optInAfterRemove.statusCode, 400);

    // Validation and unavailability
    assert.equal((await app.inject({ method: 'POST', url: '/api/notifications/phone', headers: { cookie: mallory.cookie }, payload: { phone: 'call me' } })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/api/notifications/phone/verify', headers: { cookie: mallory.cookie }, payload: { code: 'abc' } })).statusCode, 400);
    const noProvider = await appBare.inject({ method: 'POST', url: '/api/notifications/phone', headers: { cookie: bareUser.cookie }, payload: { phone: '+233205550202' } });
    assert.equal(noProvider.statusCode, 503, noProvider.body);
    assert.equal(noProvider.json().error.code, 'unavailable');
    const bareSettings = await appBare.inject({ method: 'GET', url: '/api/notifications/settings', headers: { cookie: bareUser.cookie } });
    assert.equal(bareSettings.json().whatsappAvailable, false, 'the UI can show that WhatsApp is not configured on this deployment');
  });

  test('monitoring report → admin alert fires once, is suppressed while firing, resolves once; operator recipients only from config; status leaks nothing', async () => {
    const first = await app.inject({ method: 'POST', url: '/api/internal/monitoring/report', headers: worker, payload: report([{ key: 'website', status: 'fail', severity: 'critical', title: 'www.veltrixeye.com is unreachable', detail: 'connection failed' }]) });
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual({ recorded: first.json().recorded, fired: first.json().fired, resolved: first.json().resolved, suppressed: first.json().suppressed }, { recorded: 6, fired: [{ key: 'website', severity: 'critical', deliveries: 1 }], resolved: [], suppressed: [] });
    const again = await app.inject({ method: 'POST', url: '/api/internal/monitoring/report', headers: worker, payload: report([{ key: 'website', status: 'fail', severity: 'critical', title: 'www.veltrixeye.com is unreachable', detail: 'connection failed' }]) });
    assert.deepEqual(again.json().fired, [], 'cooldown: no second page');
    assert.deepEqual(again.json().suppressed, ['website']);
    // Keep the website failing so only the backup checks vary: pending/unknown
    // must neither fire nor resolve anything of their own.
    const pending = await app.inject({ method: 'POST', url: '/api/internal/monitoring/report', headers: worker, payload: report([
      { key: 'website', status: 'fail', severity: 'critical', title: 'www.veltrixeye.com is unreachable', detail: 'connection failed' },
      { key: 'backup_schedule', status: 'pending', severity: 'info', title: 'Backup not yet due', detail: '' },
      { key: 'backup_workflow', status: 'unknown', severity: 'warning', title: 'unknown', detail: '' },
      { key: 'backup_rehearsal', status: 'unknown', severity: 'warning', title: 'unknown', detail: '' },
    ]) });
    assert.deepEqual([pending.json().fired, pending.json().resolved, pending.json().suppressed], [[], [], ['website']], 'pending/unknown never change incident state (website stays suppressed by the cooldown)');

    const adminRows = await pool.query<{ scope: string; user_id: string | null; channel: string; recipient: string; alert_key: string; payload: { subject: string; text: string } }>(
      `SELECT scope, user_id, channel, recipient, alert_key, payload FROM message_deliveries WHERE scope = 'admin' ORDER BY channel`,
    );
    assert.equal(adminRows.rows.length, 1, 'one firing alert → one job per CONFIGURED channel');
    assert.ok(adminRows.rows.every((r) => r.user_id === null && r.alert_key === 'website'));
    assert.deepEqual(adminRows.rows.map((r) => [r.channel, r.recipient]), [['whatsapp', OPERATOR_WHATSAPP]], 'recipients come from configuration only');
    assert.equal(adminRows.rows.filter((r) => r.channel === 'email').length, 0, 'no e-mail provider configured here → no e-mail job is faked (the two-channel case is covered in the core suite)');
    const text = adminRows.rows[0]!.payload.text;
    for (const needle of ['Service: Website', 'Severity: critical', 'Guidance:', 'Monitoring run: https://github.com/example/example/actions/runs/1']) assert.ok(text.includes(needle), `alert text includes ${needle}`);
    assert.equal(adminRows.rows[0]!.payload.subject.includes('[CRITICAL][DOWN] Website'), true);

    const status = await app.inject({ method: 'GET', url: '/api/internal/monitoring/status', headers: worker });
    assert.equal(status.statusCode, 200, status.body);
    const website = status.json().states.find((s: { key: string }) => s.key === 'website');
    assert.equal(website.status, 'firing');
    assert.equal(website.consecutiveFailures, 3, 'three failing reports so far');
    assert.equal(status.body.includes(OPERATOR_EMAIL), false, 'status never exposes the operator address');
    assert.equal(status.body.includes(OPERATOR_WHATSAPP), false, 'status never exposes the operator number');

    const resolved = await app.inject({ method: 'POST', url: '/api/internal/monitoring/report', headers: worker, payload: report() });
    assert.deepEqual(resolved.json().resolved, ['website']);
    const steady = await app.inject({ method: 'POST', url: '/api/internal/monitoring/report', headers: worker, payload: report() });
    assert.deepEqual([steady.json().resolved, steady.json().fired, steady.json().suppressed], [[], [], []], 'steady ok is silent');
    const afterOk = await app.inject({ method: 'GET', url: '/api/internal/monitoring/status', headers: worker });
    assert.equal(afterOk.json().states.find((s: { key: string }) => s.key === 'website').status, 'ok');
    assert.ok(Array.isArray(afterOk.json().recentChecks) && afterOk.json().recentChecks.length >= 6);
    // Schema is strict and bounded
    assert.equal((await app.inject({ method: 'POST', url: '/api/internal/monitoring/report', headers: worker, payload: { ...report(), extra: 1 } })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/api/internal/monitoring/report', headers: worker, payload: { ...report(), checks: [] } })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/api/internal/monitoring/report', headers: worker, payload: { ...report(), checks: [{ ...report().checks[0], key: 'not_a_check' }] } })).statusCode, 400);
  });

  test('broadcast: dry-run counts, real run fans out to platform-opted-in users once per dedupe key, never to essential categories', async () => {
    const before = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM users WHERE deleted_at IS NULL`);
    const dry = await app.inject({ method: 'POST', url: '/api/internal/notifications/broadcast', headers: worker, payload: { eventType: 'announcement', title: 'Scheduled maintenance', body: 'The scanner will be paused for 20 minutes tonight.', dedupeKey: 'maintenance-2026-12-05', dryRun: true } });
    assert.equal(dry.statusCode, 200, dry.body);
    assert.equal(dry.json().dryRun, true);
    assert.equal(dry.json().created, 0);
    const optedIn = Number(before.rows[0]!.n) - 1; // alice switched platform off in the settings test
    assert.equal(dry.json().recipients, optedIn, 'dry run counts only platform-opted-in accounts');
    const real = await app.inject({ method: 'POST', url: '/api/internal/notifications/broadcast', headers: worker, payload: { eventType: 'announcement', title: 'Scheduled maintenance', body: 'The scanner will be paused for 20 minutes tonight.', dedupeKey: 'maintenance-2026-12-05' } });
    assert.equal(real.statusCode, 200, real.body);
    assert.equal(real.json().created, optedIn, 'every account except the one that switched platform off');
    assert.equal(real.json().recipients, real.json().created);
    const replay = await app.inject({ method: 'POST', url: '/api/internal/notifications/broadcast', headers: worker, payload: { eventType: 'announcement', title: 'Scheduled maintenance', body: 'The scanner will be paused for 20 minutes tonight.', dedupeKey: 'maintenance-2026-12-05' } });
    assert.equal(replay.json().created, 0, 'same dedupe key → nothing');
    assert.equal((await app.inject({ method: 'POST', url: '/api/internal/notifications/broadcast', headers: worker, payload: { eventType: 'security_alert', title: 'x'.repeat(10), body: 'y'.repeat(10), dedupeKey: 'nope-nope' } })).statusCode, 400, 'only platform categories are broadcastable');
    const audit = await pool.query(`SELECT action, metadata FROM audit_events WHERE action = 'notification.broadcast' ORDER BY created_at DESC LIMIT 1`);
    assert.equal(audit.rows[0].action, 'notification.broadcast');
    assert.equal(JSON.stringify(audit.rows[0].metadata).includes('maintenance-2026-12-05'), true);
  });
});
