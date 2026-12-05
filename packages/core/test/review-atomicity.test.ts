/**
 * Review follow-up for PR #168 — atomicity of the inbox/outbox write, admin
 * alert state transitions, microsecond pagination and settings semantics.
 * Deterministic: failures are injected with a database trigger (no sleeps, no
 * timing), concurrency is driven with Promise.all on real connections.
 *
 * M1  `notify()` writes the inbox row AND its outbound jobs in ONE
 *     transaction: a failure after the inbox insert leaves no partial state,
 *     and a retry with the same dedupe key delivers normally (it is not
 *     "already created" with the outbound copy lost).
 * M2  `applyCheck()` commits the alert-state transition and the alert jobs
 *     together, for BOTH firing and recovery: a failed enqueue leaves
 *     `last_notified_at`/`status` untouched; the retry then fires.
 * L2  `incident_count` counts incidents inside the flap window only; an
 *     incident resolved before the window is forgotten.
 * M3  Pagination cursor is a composite `(created_at µs, id)` keyset: adjacent
 *     microsecond records are neither skipped nor repeated, and the cursor
 *     matches the published contract.
 * L5  Two accounts claiming the same number concurrently: exactly one wins,
 *     the other gets `phone_unavailable` (409) — never a 500.
 * L6  (dispatcher side covered in message-dispatcher-concurrency.test.ts)
 * L7  Links use the configured application origin (https only; anything else
 *     falls back to the production origin), never a hard-coded host.
 * L8  Channel configuration (enabled/configured) gates which copies are
 *     queued; the inbox copy is always created.
 * L9  Changing an essential category is refused with `invalid_request`.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { startEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';
import { USER_NOTIFICATION_CURSOR_RE, type MonitoringCheck } from '@veltrixeye/contracts';
import {
  AdminAlertService,
  DEFAULT_APP_ORIGIN,
  PhoneVerificationError,
  PhoneVerificationService,
  UserNotificationService,
  UserNotificationSettingsService,
  createPool,
  runMigrations,
  MIGRATIONS_DIR,
} from '../src/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const port = 5488;
let stop: () => Promise<void>;
let pool: pg.Pool;

async function makeUser(email?: string): Promise<{ id: string; email: string }> {
  const address = email ?? `${randomBytes(6).toString('hex')}@example.test`;
  const { rows } = await pool.query<{ id: string }>(`INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', 'Atomic') RETURNING id`, [address]);
  return { id: rows[0]!.id, email: address };
}

const check = (over: Partial<MonitoringCheck> & { key: MonitoringCheck['key'] }): MonitoringCheck => ({
  service: 'Website',
  status: 'fail',
  severity: 'critical',
  title: 'www.veltrixeye.com is unreachable',
  detail: 'connection failed',
  link: 'https://www.veltrixeye.com',
  latencyMs: null,
  evidence: null,
  ...over,
});

async function stateRow(key: string) {
  const { rows } = await pool.query<{ status: 'ok' | 'firing'; incident_count: number; consecutive_failures: number; last_notified_at: Date | null; last_resolved_at: Date | null }>(
    `SELECT status, incident_count, consecutive_failures, last_notified_at, last_resolved_at FROM admin_alert_states WHERE key = $1`,
    [key],
  );
  return rows[0] ?? null;
}

async function deliveriesWhere(clause: string, params: unknown[] = []) {
  const { rows } = await pool.query<{ id: string; channel: string; status: string; template: string; alert_key: string | null }>(
    `SELECT id, channel, status, template, alert_key FROM message_deliveries WHERE ${clause}`,
    params,
  );
  return rows;
}

describe('review follow-up — atomicity, alert state, pagination, settings', () => {
  let notifications: UserNotificationService;
  let clock: { now: Date };

  before(async () => {
    const dataDir = path.join(REPO_ROOT, '.test', 'pg-review-atomicity');
    rmSync(dataDir, { recursive: true, force: true });
    const db = await startEmbeddedPostgres({ dataDir, port, user: 'test', password: randomBytes(16).toString('hex'), database: 'veltrixeye_atomicity' });
    stop = db.stop;
    pool = createPool({ databaseUrl: db.dbUrl });
    await runMigrations(pool, MIGRATIONS_DIR);
    clock = { now: new Date('2026-12-04T12:00:00Z') };
    notifications = new UserNotificationService(pool, { channels: { email: { enabled: true, configured: true }, whatsapp: { enabled: true, configured: true } } });
  }, { timeout: 180_000 });

  after(async () => {
    await pool?.end();
    await stop?.();
  });

  test('M1: inbox row and outbound copies commit together; a retry after a mid-write failure delivers normally', async () => {
    const user = await makeUser(`${randomBytes(6).toString('hex')}@boom.test`);
    // Inject a failure at the SECOND write of notify() (the outbound job), i.e.
    // after the inbox row has been inserted on this connection.
    await pool.query(`
      CREATE OR REPLACE FUNCTION test_reject_boom() RETURNS trigger AS $$
      BEGIN
        IF NEW.recipient LIKE '%@boom.test' THEN RAISE EXCEPTION 'simulated crash before COMMIT'; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await pool.query(`CREATE TRIGGER test_reject_boom BEFORE INSERT ON message_deliveries FOR EACH ROW EXECUTE FUNCTION test_reject_boom()`);

    await assert.rejects(
      notifications.notify({ userId: user.id, eventType: 'password_changed', dedupeKey: `boom:${user.id}` }),
      /simulated crash/,
    );
    assert.equal((await pool.query(`SELECT count(*)::text AS n FROM notifications WHERE user_id = $1`, [user.id])).rows[0].n, '0', 'the inbox insert was rolled back with the failed enqueue');
    assert.equal((await deliveriesWhere('user_id = $1', [user.id])).length, 0);

    await pool.query(`DROP TRIGGER test_reject_boom ON message_deliveries`);
    const retry = await notifications.notify({ userId: user.id, eventType: 'password_changed', dedupeKey: `boom:${user.id}` });
    assert.equal(retry.created, true, 'nothing was half-committed: the retry creates the notification');
    assert.deepEqual(retry.channels, ['email'], 'and its outbound copy is queued — not permanently skipped by the earlier attempt');
    const jobs = await deliveriesWhere('user_id = $1', [user.id]);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]!.channel, 'email');
    assert.equal(jobs[0]!.status, 'pending');
    assert.equal((await notifications.unreadCount(user.id)), 1);
    // The same dedupe key after success is a no-op (unchanged semantics).
    const again = await notifications.notify({ userId: user.id, eventType: 'password_changed', dedupeKey: `boom:${user.id}` });
    assert.equal(again.created, false);
    assert.deepEqual(again.channels, []);
    assert.equal((await deliveriesWhere('user_id = $1', [user.id])).length, 1);
  });

  test('M2: firing — state transition and alert jobs commit together; recovery — same', async () => {
    let now = new Date('2026-12-04T12:00:00Z');
    const alerts = new AdminAlertService(pool, {
      notifications,
      recipients: { email: 'operator@example.test', whatsapp: '+15555550123' },
      availability: { email: true, whatsapp: true },
      now: () => now,
    });
    const key = 'website';
    await pool.query(`
      CREATE OR REPLACE FUNCTION test_reject_alert() RETURNS trigger AS $$
      BEGIN
        IF NEW.alert_key = 'website' THEN RAISE EXCEPTION 'simulated enqueue failure'; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await pool.query(`CREATE TRIGGER test_reject_alert BEFORE INSERT ON message_deliveries FOR EACH ROW EXECUTE FUNCTION test_reject_alert()`);

    // Firing path: enqueue fails → nothing about the incident is committed.
    await assert.rejects(alerts.applyCheck(check({ key })), /simulated enqueue failure/);
    let state = await stateRow(key);
    assert.equal(state, null, 'no state row survives a failed firing transition');
    assert.equal((await deliveriesWhere("alert_key = $1", [key])).length, 0);

    await pool.query(`DROP TRIGGER test_reject_alert ON message_deliveries`);
    const fired = await alerts.applyCheck(check({ key }));
    assert.equal(fired.action, 'fired');
    assert.equal(fired.deliveries, 2, 'email + WhatsApp');
    state = await stateRow(key);
    assert.equal(state!.status, 'firing');
    assert.ok(state!.last_notified_at, 'last_notified_at is committed only together with the jobs');
    assert.equal((await deliveriesWhere("alert_key = $1 AND status = 'pending'", [key])).length, 2);

    // Recovery path: the resolve enqueue fails → the state stays `firing` and
    // the recovery is retried on the next ok probe.
    await pool.query(`CREATE TRIGGER test_reject_alert BEFORE INSERT ON message_deliveries FOR EACH ROW EXECUTE FUNCTION test_reject_alert()`);
    now = new Date(now.getTime() + 60_000);
    await assert.rejects(alerts.applyCheck(check({ key, status: 'ok', severity: 'info', title: 'up', detail: '', link: null })), /simulated enqueue failure/);
    state = await stateRow(key);
    assert.equal(state!.status, 'firing', 'recovery is not committed without its jobs');
    assert.equal(state!.consecutive_failures, 1);
    assert.equal(state!.last_resolved_at, null);
    const before = (await deliveriesWhere("alert_key = $1", [key])).length;

    await pool.query(`DROP TRIGGER test_reject_alert ON message_deliveries`);
    const resolved = await alerts.applyCheck(check({ key, status: 'ok', severity: 'info', title: 'up', detail: '', link: null }));
    assert.equal(resolved.action, 'resolved');
    assert.equal(resolved.deliveries, 2);
    state = await stateRow(key);
    assert.equal(state!.status, 'ok');
    assert.ok(state!.last_resolved_at);
    assert.equal((await deliveriesWhere("alert_key = $1", [key])).length, before + 2);
    // A second ok probe is a no-op (resolved once).
    now = new Date(now.getTime() + 60_000);
    assert.equal((await alerts.applyCheck(check({ key, status: 'ok', severity: 'info', title: 'up', detail: '', link: null }))).action, 'unchanged');
    assert.equal((await deliveriesWhere("alert_key = $1", [key])).length, before + 2);
  });

  test('L2: incident_count counts incidents inside the flap window and forgets older ones', async () => {
    let now = new Date('2026-12-04T12:00:00Z');
    const alerts = new AdminAlertService(pool, {
      notifications,
      recipients: { email: null, whatsapp: null },
      availability: { email: false, whatsapp: false },
      policy: { reminderMs: 6 * 3_600_000, escalationThreshold: 3, flapWindowMs: 24 * 3_600_000 },
      now: () => now,
    });
    const key = 'api_ready';
    const down = check({ key, severity: 'warning' });
    const up = check({ key, status: 'ok', severity: 'info', title: 'up', detail: '', link: null });

    assert.equal((await alerts.applyCheck(down)).action, 'fired');
    assert.equal((await stateRow(key))!.incident_count, 1);
    await alerts.applyCheck(up);
    now = new Date(now.getTime() + 3_600_000); // 1 h later, inside the window
    assert.equal((await alerts.applyCheck(down)).action, 'fired');
    assert.equal((await stateRow(key))!.incident_count, 2, 'a re-break inside the window is the same flapping incident history');
    await alerts.applyCheck(up);
    now = new Date(now.getTime() + 3_600_000);
    const third = await alerts.applyCheck(down);
    assert.equal((await stateRow(key))!.incident_count, 3);
    assert.equal(third.severity, 'critical', 'third incident inside the window escalates');
    await alerts.applyCheck(up);

    // Resolved 25 h ago → outside the window: the history is forgotten.
    await pool.query(`UPDATE admin_alert_states SET last_resolved_at = $2 WHERE key = $1`, [key, new Date(now.getTime() - 25 * 3_600_000)]);
    now = new Date(now.getTime() + 3_600_000);
    const fresh = await alerts.applyCheck(down);
    assert.equal(fresh.action, 'fired');
    assert.equal((await stateRow(key))!.incident_count, 1, 'a fresh incident starts a new count');
    assert.equal(fresh.severity, 'warning', 'no escalation from forgotten incidents');
  });

  test('M3: composite microsecond cursor neither skips nor repeats adjacent-µs records', async () => {
    const user = await makeUser();
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const r = await notifications.notify({ userId: user.id, eventType: 'strategy_update', dedupeKey: `us:${user.id}:${i}` });
      ids.push(r.notification.id);
    }
    // created_at values 1 µs apart — the reviewer's skip scenario.
    for (let i = 0; i < ids.length; i += 1) {
      await pool.query(`UPDATE notifications SET created_at = '2026-12-04T12:00:00.100000Z'::timestamptz + ($2 || ' microseconds')::interval WHERE id = $1`, [ids[i], String(i)]);
    }
    const seen: string[] = [];
    let before: string | null = null;
    let pages = 0;
    for (;;) {
      const page = await notifications.list(user.id, { unread: false, limit: 2, ...(before ? { before } : {}) });
      pages += 1;
      if (page.nextBefore) assert.match(page.nextBefore, USER_NOTIFICATION_CURSOR_RE, 'cursor matches the published contract');
      for (const item of page.notifications) seen.push(item.id);
      before = page.nextBefore;
      if (!before || pages > 10) break;
    }
    assert.equal(pages, 3, '5 records, page size 2 → 3 pages');
    assert.deepEqual([...seen].sort(), [...ids].sort(), 'every record exactly once');
    assert.equal(new Set(seen).size, 5, 'no repeats');
    // Newest first within and across pages.
    assert.deepEqual(seen, [...ids].reverse());
    assert.equal(await notifications.unreadCount(user.id), 5);
    // A cursor from another user's record is just a keyset bound: it never leaks rows.
    const other = await makeUser();
    await notifications.notify({ userId: other.id, eventType: 'strategy_update', dedupeKey: `us:${other.id}:x` });
    const foreign = await notifications.list(user.id, { unread: false, limit: 2, before: `2026-12-04T12:00:00.100004Z|${ids[4]}` });
    assert.deepEqual(foreign.notifications.map((n) => n.id), [ids[3], ids[2]], 'strictly older than the cursor, newest first');
    assert.equal(foreign.notifications.length, 2);
    assert.ok(foreign.notifications.every((n) => ids.includes(n.id)));
  });

  test('L5: two accounts claiming the same number concurrently — one wins, the other gets phone_unavailable (409), never a 500', async () => {
    const codes = ['111111', '222222', '333333'];
    const phones = new PhoneVerificationService({
      pool,
      pepper: 'test-pepper',
      notifications,
      whatsappConfigured: () => true,
      emailConfigured: () => true,
      randomCode: () => codes.shift() ?? '000000',
      now: () => clock.now,
    });
    const a = await makeUser();
    const b = await makeUser();
    const results = await Promise.allSettled([phones.requestCode(a.id, '(020) 555-0202'), phones.requestCode(b.id, '(020) 555-0202')]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'exactly one account holds the number');
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0]!.reason instanceof PhoneVerificationError);
    assert.equal(rejected[0]!.reason.code, 'phone_unavailable');
    assert.equal(rejected[0]!.reason.status, 409);
    const contacts = await pool.query<{ user_id: string; phone_e164: string }>(`SELECT user_id, phone_e164 FROM user_phone_contacts WHERE phone_e164 = '+233205550202'`);
    assert.equal(contacts.rows.length, 1);
    // The loser can retry with another number and the winner keeps theirs.
    const loser = contacts.rows[0]!.user_id === a.id ? b : a;
    const second = await phones.requestCode(loser.id, '(020) 555-0203');
    assert.equal(second.verificationPending, true);
    assert.equal(second.maskedPhone, '+233••••••203');
  });

  test('L7: links use the configured https application origin; anything else falls back to the production origin', async () => {
    const staging = new UserNotificationService(pool, { channels: { email: { enabled: true, configured: true }, whatsapp: { enabled: true, configured: true } }, appOrigin: 'https://staging.veltrixeye.com/' });
    const user = await makeUser();
    const created = await staging.notify({ userId: user.id, eventType: 'strategy_alert', data: { link: '/alerts/1' }, dedupeKey: `origin:${user.id}`, channels: ['email'] });
    assert.equal(created.created, true);
    const { rows } = await pool.query<{ body: string; data: { link?: string } }>(`SELECT body, data FROM notifications WHERE user_id = $1`, [user.id]);
    const job = (await deliveriesWhere("user_id = $1 AND channel = 'email'", [user.id]))[0];
    assert.ok(job, 'email copy queued');
    const text = (await pool.query<{ payload: { text: string } }>(`SELECT payload FROM message_deliveries WHERE id = $1`, [job!.id])).rows[0]!.payload.text;
    assert.ok(text.includes('https://staging.veltrixeye.com/alerts/1'), `outbound text links to the configured origin: ${text}`);
    assert.equal(text.includes(DEFAULT_APP_ORIGIN), false, 'no production host on staging');
    assert.equal(rows[0]!.body.includes('https://'), false, 'the in-app body stays origin-free');
    assert.equal(rows[0]!.data.link, '/alerts/1', 'stored data stays relative');

    for (const bad of ['http://insecure.veltrixeye.com', 'https://x.example/path', 'javascript:alert(1)', '']) {
      const svc = new UserNotificationService(pool, { channels: { email: { enabled: true, configured: true }, whatsapp: { enabled: true, configured: true } }, appOrigin: bad || undefined });
      const u = await makeUser();
      await svc.notify({ userId: u.id, eventType: 'strategy_alert', data: { link: '/a' }, dedupeKey: `bad:${u.id}`, channels: ['email'] });
      const text = (await pool.query<{ payload: { text: string } }>(`SELECT payload FROM message_deliveries WHERE user_id = $1 AND channel = 'email'`, [u.id])).rows[0]!.payload.text;
      assert.ok(text.includes(`${DEFAULT_APP_ORIGIN}/a`), `origin ${JSON.stringify(bad)} falls back to the default`);
      if (bad) assert.equal(text.includes(bad), false, 'the rejected origin never appears');
    }
    const trimmed = new UserNotificationService(pool, { channels: { email: { enabled: true, configured: true }, whatsapp: { enabled: true, configured: true } }, appOrigin: ' https://preview.veltrixeye.com/// ' });
    const u = await makeUser();
    await trimmed.notify({ userId: u.id, eventType: 'strategy_alert', data: { link: '/b' }, dedupeKey: `trim:${u.id}`, channels: ['email'] });
    assert.ok((await pool.query<{ payload: { text: string } }>(`SELECT payload FROM message_deliveries WHERE user_id = $1 AND channel = 'email'`, [u.id])).rows[0]!.payload.text.includes('https://preview.veltrixeye.com/b'), 'whitespace and trailing slashes are normalised');
  });

  test('L8: channel configuration gates which copies are queued; the inbox copy is always created', async () => {
    const user = await makeUser();
    await pool.query(`INSERT INTO user_notification_preferences (user_id, email_enabled, whatsapp_enabled) VALUES ($1, true, true)`, [user.id]);
    await pool.query(`INSERT INTO user_phone_contacts (user_id, phone_e164, verified_at, whatsapp_opted_in) VALUES ($1, '+233205550208', now(), true)`, [user.id]);

    const emailOff = new UserNotificationService(pool, { channels: { email: { enabled: false, configured: true }, whatsapp: { enabled: true, configured: true } } });
    const r1 = await emailOff.notify({ userId: user.id, eventType: 'announcement', dedupeKey: `l8:${user.id}:1` });
    assert.equal(r1.created, true);
    assert.deepEqual(r1.channels, ['whatsapp'], 'email disabled by configuration even though the user opted in');

    const whatsappUnconfigured = new UserNotificationService(pool, { channels: { email: { enabled: true, configured: true }, whatsapp: { enabled: true, configured: false } } });
    const r2 = await whatsappUnconfigured.notify({ userId: user.id, eventType: 'announcement', dedupeKey: `l8:${user.id}:2` });
    assert.deepEqual(r2.channels, ['email'], 'no WhatsApp copy without a provider');

    // Email is store-and-forward by design: the job is queued before the
    // provider exists, the dispatcher parks it as `unavailable` and re-queues
    // it once a provider is registered. WhatsApp, by contrast, needs the
    // opt-out webhook and is gated on `configured`.
    const emailUnconfigured = new UserNotificationService(pool, { channels: { email: { enabled: true, configured: false }, whatsapp: { enabled: false, configured: true } } });
    const r3 = await emailUnconfigured.notify({ userId: user.id, eventType: 'password_changed', dedupeKey: `l8:${user.id}:3` });
    assert.deepEqual(r3.channels, ['email']);
    assert.equal((await pool.query(`SELECT count(*)::text AS n FROM notifications WHERE user_id = $1`, [user.id])).rows[0].n, '3', 'every inbox copy exists');

    const emailDisabled = new UserNotificationService(pool, { channels: { email: { enabled: false, configured: true }, whatsapp: { enabled: false, configured: true } } });
    const r4 = await emailDisabled.notify({ userId: user.id, eventType: 'password_changed', dedupeKey: `l8:${user.id}:4` });
    assert.deepEqual(r4.channels, [], 'both channels switched off: inbox copy only');

    const jobs = await deliveriesWhere('user_id = $1', [user.id]);
    assert.deepEqual(jobs.map((j) => `${j.template}:${j.channel}`).sort(), ['user.announcement.v1:email', 'user.announcement.v1:whatsapp', 'user.password_changed.v1:email']);
  });

  test('L9: changing an essential category is refused with invalid_request (400)', async () => {
    const phones = new PhoneVerificationService({ pool, pepper: 'test-pepper', notifications, whatsappConfigured: () => true, emailConfigured: () => true, now: () => clock.now });
    const settings = new UserNotificationSettingsService(pool, phones, { whatsapp: () => true, email: () => true });
    const user = await makeUser();
    // The HTTP schema has no field for essential categories; a client that
    // smuggles one in anyway is refused explicitly, never silently applied.
    const smuggled = { categories: { security: false } } as unknown as Parameters<typeof settings.update>[1];
    await assert.rejects(settings.update(user.id, smuggled), (err: unknown) => err instanceof PhoneVerificationError && err.code === 'invalid_request' && err.status === 400);
    await assert.rejects(settings.update(user.id, { categories: { account: false } } as unknown as Parameters<typeof settings.update>[1]), (err: unknown) => err instanceof PhoneVerificationError && err.code === 'invalid_request');
    const view = await settings.get(user.id);
    assert.equal(view.categories.security, true, 'unchanged');
    assert.equal(view.categories.account, true, 'unchanged');
    // User-controlled categories still work.
    const updated = await settings.update(user.id, { categories: { strategy: false } });
    assert.equal(updated.categories.strategy, false);
    assert.equal(updated.categories.security, true);
  });
});
