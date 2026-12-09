/**
 * Central notification system (migration 0041) — integration suite.
 *
 * Runs against a real embedded PostgreSQL because the guarantees under test
 * are database guarantees: partial unique indexes (dedupe), CHECK constraints
 * (consent only on verified numbers), `FOR UPDATE SKIP LOCKED` claims and
 * owner-scoped queries. Pure helpers (E.164 normalisation, WhatsApp body
 * building, provider error mapping) are covered first with no database.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { startEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';
import {
  AdminAlertService,
  createNotificationProviderRegistry,
  createWhatsAppCloudProvider,
  buildWhatsAppMessageBody,
  MessageDispatcher,
  normalizeToE164,
  PhoneVerificationService,
  PhoneVerificationError,
  runSubscriptionExpiryReminders,
  subscriptionReminderTier,
  UserNotificationService,
  UserNotificationSettingsService,
  createPool,
  runMigrations,
  MIGRATIONS_DIR,
  DEFAULT_DELIVERY_RETRY_POLICY,
  type NotificationProvider,
  type NotificationSendRequest,
  type NotificationSendResult,
} from '../src/index.js';
import type { MonitoringCheck } from '@veltrixeye/contracts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const port = 5481;
let stop: () => Promise<void>;
let pool: pg.Pool;

async function makeUser(name = 'Tester'): Promise<{ id: string; email: string }> {
  const email = `${randomBytes(6).toString('hex')}@example.test`;
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', $2) RETURNING id`,
    [email, name],
  );
  return { id: rows[0]!.id, email };
}

function fakeProvider(channel: 'email' | 'whatsapp', behaviour: (req: NotificationSendRequest) => NotificationSendResult | Promise<NotificationSendResult>, configured = true): NotificationProvider & { sent: NotificationSendRequest[] } {
  const sent: NotificationSendRequest[] = [];
  return {
    channel,
    name: `fake-${channel}`,
    configured,
    sent,
    describe: () => ({ channel, fake: true }),
    async send(request) {
      sent.push(request);
      return behaviour(request);
    },
  };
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

describe('0041 — pure helpers', () => {
  test('normalizeToE164 maps Ghanaian and international formats and rejects garbage', () => {
    assert.equal(normalizeToE164('024 123 4567'), '+233241234567');
    assert.equal(normalizeToE164('+233 24 123 4567'), '+233241234567');
    assert.equal(normalizeToE164('233241234567'), '+233241234567');
    assert.equal(normalizeToE164('00233241234567'), '+233241234567');
    assert.equal(normalizeToE164('(024) 123-4567'), '+233241234567');
    assert.equal(normalizeToE164('+44 20 7946 0958'), '+442079460958');
    assert.equal(normalizeToE164('+1 415 555 2671'), '+14155552671');
    assert.equal(normalizeToE164('12345'), null);
    assert.equal(normalizeToE164('024123456'), null, 'too short for a Ghanaian national number');
    assert.equal(normalizeToE164('call me'), null);
    assert.equal(normalizeToE164('+'), null);
    assert.equal(normalizeToE164('0241234567; DROP TABLE users'), null);
  });

  test('buildWhatsAppMessageBody: templates by default, verification role, explicit text, bounded parameters', () => {
    const config = {
      token: 'x',
      phoneNumberId: '123',
      apiVersion: 'v20.0',
      templateName: 'veltrixeye_notification',
      templateLanguage: 'en',
      verificationTemplateName: 'veltrixeye_verification_code',
      verificationTemplateLanguage: 'en',
    };
    const generic = buildWhatsAppMessageBody(config, '+233241234567', { template: 't', subject: 'Subject', text: 'Body text', data: {} });
    assert.equal(generic.type, 'template');
    assert.equal(generic.type === 'template' && generic.template.name, 'veltrixeye_notification');
    assert.equal(generic.type === 'template' && generic.template.language.policy, 'deterministic');
    assert.equal(generic.to, '+233241234567');

    const verification = buildWhatsAppMessageBody(config, '+233241234567', {
      template: 't',
      subject: 'code',
      text: 'ignored',
      data: {},
      whatsapp: { kind: 'template', templateRole: 'verification', parameters: ['424242'] },
    });
    assert.equal(verification.type === 'template' && verification.template.name, 'veltrixeye_verification_code');
    assert.deepEqual(verification.type === 'template' && verification.template.components[0].parameters, [{ type: 'text', text: '424242' }]);

    const text = buildWhatsAppMessageBody(config, '+233241234567', { template: 't', subject: 's', text: 'hello', data: {}, whatsapp: { kind: 'text' } });
    assert.equal(text.type, 'text');
    assert.equal(text.type === 'text' && text.text.preview_url, false);

    const bounded = buildWhatsAppMessageBody(config, '+233241234567', {
      template: 't',
      subject: 's',
      text: 'b',
      data: {},
      whatsapp: { kind: 'template', parameters: Array.from({ length: 20 }, (_, i) => `${i}:${'x'.repeat(2000)}`) },
    });
    assert.equal(bounded.type === 'template' && bounded.template.components[0].parameters.length, 10);
    assert.equal(bounded.type === 'template' && bounded.template.components[0]!.parameters[0]!.text.length, 1024);
  });

  test('WhatsApp Cloud provider: honest configured, bounded redacted errors, outcome mapping', async () => {
    const calls: Array<{ url: string; auth: string | undefined; body: unknown }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), auth: (init?.headers as Record<string, string>)?.Authorization, body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response('{"messages":[{"id":"wamid.XYZ"}]}', { status: 200 });
    }) as typeof fetch;

    const config = { token: 'EAAG-secret-token', phoneNumberId: '1093…', apiVersion: 'v20.0', templateName: 'veltrixeye_notification', templateLanguage: 'en', verificationTemplateName: 'veltrixeye_verification_code', verificationTemplateLanguage: 'en' };
    const provider = createWhatsAppCloudProvider(config, { fetchImpl });
    assert.equal(provider.configured, true);
    const described = JSON.stringify(provider.describe());
    assert.equal(described.includes('EAAG-secret-token'), false, 'describe() must never contain the token');
    assert.equal(described.includes('1093'), false, 'describe() must never contain the phone number id');

    const ok = await provider.send({ jobId: 'j', recipient: '+233241234567', payload: { template: 't', subject: 's', text: 'b', data: {} }, timeoutMs: 1000 });
    assert.equal(ok.outcome, 'delivered');
    assert.equal(ok.providerMessageId, 'wamid.XYZ');
    assert.equal(calls[0]!.url, 'https://graph.facebook.com/v20.0/1093%E2%80%A6/messages');
    assert.equal(calls[0]!.auth, 'Bearer EAAG-secret-token');

    // Rejections
    const reject = async (status: number, recipient = '+233241234567') =>
      createWhatsAppCloudProvider(config, { fetchImpl: (async () => new Response('{"error":{"message":"echoes the token EAAG-secret-token"}}', { status })) as typeof fetch }).send({
        jobId: 'j',
        recipient,
        payload: { template: 't', subject: 's', text: 'b', data: {} },
        timeoutMs: 1000,
      });
    const badRequest = await reject(400);
    assert.equal(badRequest.outcome, 'permanent');
    assert.equal(badRequest.failureCategory, 'permanent');
    const unauthorized = await reject(401);
    assert.equal(unauthorized.outcome, 'permanent');
    assert.equal(unauthorized.failureCategory, 'configuration');
    const throttled = await reject(429);
    assert.equal(throttled.outcome, 'retryable');
    const serverError = await reject(503);
    assert.equal(serverError.outcome, 'retryable');
    for (const result of [badRequest, unauthorized, throttled, serverError]) {
      assert.equal((result.error ?? '').includes('EAAG'), false, 'upstream error text must never be surfaced');
      assert.ok((result.error ?? '').length <= 120);
    }

    // Invalid recipient shape never reaches the network
    const invalid = await provider.send({ jobId: 'j', recipient: '0241234567', payload: { template: 't', subject: 's', text: 'b', data: {} }, timeoutMs: 1000 });
    assert.equal(invalid.outcome, 'permanent');
    assert.equal(calls.length, 1);

    // Timeout
    const timingOut = createWhatsAppCloudProvider(config, {
      fetchImpl: ((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))))) as typeof fetch,
    });
    const timedOut = await timingOut.send({ jobId: 'j', recipient: '+233241234567', payload: { template: 't', subject: 's', text: 'b', data: {} }, timeoutMs: 10 });
    assert.equal(timedOut.outcome, 'timeout');

    // Unconfigured
    const unconfigured = createWhatsAppCloudProvider({ ...config, token: '' }, { fetchImpl });
    assert.equal(unconfigured.configured, false);
    const unavailable = await unconfigured.send({ jobId: 'j', recipient: '+233241234567', payload: { template: 't', subject: 's', text: 'b', data: {} }, timeoutMs: 10 });
    assert.equal(unavailable.outcome, 'unavailable');
    assert.equal(unavailable.failureCategory, 'configuration');
  });
});

describe('0041 — database-backed behaviour', () => {
  let notifications: UserNotificationService;
  let settings: UserNotificationSettingsService;
  let phones: PhoneVerificationService;
  let clock: { now: Date };
  let whatsappConfigured = true;
  const codes: string[] = [];

  before(async () => {
    const dataDir = path.join(REPO_ROOT, '.test', 'pg-user-notifications');
    rmSync(dataDir, { recursive: true, force: true });
    const db = await startEmbeddedPostgres({ dataDir, port, user: 'test', password: randomBytes(16).toString('hex'), database: 'veltrixeye_notifications' });
    stop = db.stop;
    pool = createPool({ databaseUrl: db.dbUrl });
    await runMigrations(pool, MIGRATIONS_DIR);
    clock = { now: new Date('2026-12-04T12:00:00Z') };
    notifications = new UserNotificationService(pool, { channels: { email: { enabled: true, configured: true }, whatsapp: { enabled: true, configured: true } } });
    phones = new PhoneVerificationService({
      pool,
      pepper: 'test-pepper',
      notifications,
      whatsappConfigured: () => whatsappConfigured,
      emailConfigured: () => true,
      randomCode: () => codes.shift() ?? '000000',
      now: () => clock.now,
    });
    settings = new UserNotificationSettingsService(pool, phones, { whatsapp: () => whatsappConfigured, email: () => true });
  }, { timeout: 180_000 });

  after(async () => {
    await pool?.end();
    await stop?.();
  });

  async function deliveries(userId: string) {
    const { rows } = await pool.query<{ channel: string; status: string; template: string; scope: string; recipient: string; payload: { text: string; whatsapp?: { parameters?: string[]; templateRole?: string } }; alert_key: string | null; notification_id: string | null }>(
      `SELECT channel, status, template, scope, recipient, payload, alert_key, notification_id FROM message_deliveries WHERE user_id = $1 ORDER BY created_at ASC`,
      [userId],
    );
    return rows;
  }

  test('notify creates the inbox row and an email copy; replays on the dedupe key enqueue nothing', async () => {
    const user = await makeUser();
    const first = await notifications.notify({ userId: user.id, eventType: 'welcome', data: { link: '/settings' }, dedupeKey: `welcome:${user.id}` });
    assert.equal(first.created, true);
    assert.deepEqual(first.channels, ['email']);
    const replay = await notifications.notify({ userId: user.id, eventType: 'welcome', data: { link: '/settings' }, dedupeKey: `welcome:${user.id}` });
    assert.equal(replay.created, false);
    assert.equal(replay.notification.id, first.notification.id);
    const { rows } = await pool.query(`SELECT id FROM notifications WHERE user_id = $1`, [user.id]);
    assert.equal(rows.length, 1);
    const jobs = await deliveries(user.id);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]!.channel, 'email');
    assert.equal(jobs[0]!.recipient, user.email);
    assert.equal(jobs[0]!.scope, 'user');
    assert.equal(jobs[0]!.notification_id, first.notification.id);
    assert.match(jobs[0]!.payload.text, /Welcome to VeltrixEye/);
  });

  test('notify refuses data outside the bounded schema (oversized or unexpected fields) before writing anything', async () => {
    const user = await makeUser();
    await assert.rejects(
      notifications.notify({ userId: user.id, eventType: 'welcome', data: { link: '/' + 'x'.repeat(5000) } as never, dedupeKey: 'big' }),
      /exceeds 4096 bytes/,
    );
    await assert.rejects(
      notifications.notify({ userId: user.id, eventType: 'welcome', data: { email: 'not-allowed@example.test' } as never, dedupeKey: 'shape' }),
      /does not match the user notification data schema/,
    );
    assert.equal((await deliveries(user.id)).length, 0);
    assert.equal(await notifications.unreadCount(user.id), 0);
  });

  test('channel restriction: strategy alerts queue only WhatsApp here (email stays with the alert outbox)', async () => {
    const user = await makeUser();
    const result = await notifications.notify({ userId: user.id, eventType: 'strategy_alert', channels: ['whatsapp'], dedupeKey: `strategy_alert:${user.id}` });
    assert.deepEqual(result.channels, []);
    assert.equal((await deliveries(user.id)).length, 0, 'no verified/opted-in number → no WhatsApp job, and no email by restriction');
    const { rows } = await pool.query<{ count: string }>(`SELECT count(*)::text AS count FROM notifications WHERE user_id = $1`, [user.id]);
    assert.equal(rows[0]!.count, '1', 'the inbox copy exists regardless');
  });

  test('category switches are honoured for user-controlled categories and ignored for essential ones', async () => {
    const user = await makeUser();
    await pool.query(`INSERT INTO user_notification_preferences (user_id, strategy_enabled, billing_enabled, email_enabled, in_app_enabled) VALUES ($1, false, true, false, false)`, [user.id]);
    await notifications.notify({ userId: user.id, eventType: 'strategy_update', dedupeKey: 'scan:1' });
    await notifications.notify({ userId: user.id, eventType: 'payment_receipt', dedupeKey: 'receipt:1' });
    await notifications.notify({ userId: user.id, eventType: 'password_changed', dedupeKey: 'pw:1' });
    const jobs = await deliveries(user.id);
    assert.deepEqual(jobs.map((j) => j.template), ['user.password_changed.v1'], 'strategy off → no job; billing on but email+in-app off → no job; security essential → email even with email_enabled=false');
    const { rows } = await pool.query<{ event_type: string; read_at: Date | null }>(`SELECT event_type, read_at FROM notifications WHERE user_id = $1 ORDER BY created_at`, [user.id]);
    assert.equal(rows[1]!.read_at !== null, true, 'in-app off → non-essential items are recorded as read');
    assert.equal(rows[2]!.read_at, null, 'essential items still surface as unread');
  });

  test('WhatsApp copy requires verified number + opt-in + channel switch; all three missing or present together', async () => {
    const user = await makeUser();
    await notifications.notify({ userId: user.id, eventType: 'announcement', dedupeKey: 'a1' });
    assert.deepEqual((await deliveries(user.id)).map((j) => j.channel), ['email']);

    // Verified but not opted in
    await pool.query(`INSERT INTO user_phone_contacts (user_id, phone_e164, verified_at) VALUES ($1, '+233241234567', now())`, [user.id]);
    await notifications.notify({ userId: user.id, eventType: 'announcement', dedupeKey: 'a2' });
    assert.deepEqual((await deliveries(user.id)).map((j) => j.channel), ['email', 'email']);

    await assert.rejects(
      pool.query(`UPDATE user_phone_contacts SET whatsapp_opted_in = true, verified_at = NULL WHERE user_id = $1`, [user.id]),
      (err: { code?: string }) => err.code === '23514',
      'database refuses consent on an unverified number',
    );

    await pool.query(`UPDATE user_phone_contacts SET whatsapp_opted_in = true, whatsapp_opted_in_at = now() WHERE user_id = $1`, [user.id]);
    await pool.query(`INSERT INTO user_notification_preferences (user_id, whatsapp_enabled) VALUES ($1, true) ON CONFLICT (user_id) DO UPDATE SET whatsapp_enabled = true`, [user.id]);
    const result = await notifications.notify({ userId: user.id, eventType: 'announcement', dedupeKey: 'a3' });
    assert.deepEqual(result.channels, ['email', 'whatsapp']);
    const wa = (await deliveries(user.id)).find((j) => j.channel === 'whatsapp');
    assert.equal(wa?.recipient, '+233241234567');
    assert.deepEqual(wa?.payload.whatsapp?.parameters?.[0], 'Announcement');

    // Opting out stops future WhatsApp copies immediately
    await pool.query(`UPDATE user_phone_contacts SET whatsapp_opted_in = false WHERE user_id = $1`, [user.id]);
    const after = await notifications.notify({ userId: user.id, eventType: 'announcement', dedupeKey: 'a4' });
    assert.deepEqual(after.channels, ['email']);
  });

  test('inbox: owner isolation, unread filter, pagination cursor, unread count, mark read / mark all', async () => {
    const alice = await makeUser('Alice');
    const bob = await makeUser('Bob');
    for (let i = 0; i < 3; i += 1) await notifications.notify({ userId: alice.id, eventType: 'announcement', dedupeKey: `alice-${i}` });
    await notifications.notify({ userId: bob.id, eventType: 'announcement', dedupeKey: 'bob-0' });

    const aliceAll = await notifications.list(alice.id, { unread: false, limit: 2 });
    assert.equal(aliceAll.notifications.length, 2);
    assert.ok(aliceAll.nextBefore);
    assert.equal(aliceAll.unreadCount, 3);
    assert.equal(aliceAll.notifications[0]!.id !== aliceAll.notifications[1]!.id, true);
    const older = await notifications.list(alice.id, { unread: false, limit: 2, before: aliceAll.nextBefore! });
    assert.equal(older.notifications.length, 1);
    assert.equal(older.nextBefore, null);
    assert.equal(new Set([...aliceAll.notifications, ...older.notifications].map((n) => n.id)).size, 3);

    // Bob cannot see or touch Alice's items
    const bobList = await notifications.list(bob.id, { unread: false, limit: 10 });
    assert.equal(bobList.notifications.some((n) => n.id === aliceAll.notifications[0]!.id), false);
    const foreign = await notifications.markRead(bob.id, aliceAll.notifications[0]!.id);
    assert.equal(foreign.updated, false);
    const stillUnread = await pool.query(`SELECT read_at FROM notifications WHERE id = $1`, [aliceAll.notifications[0]!.id]);
    assert.equal(stillUnread.rows[0]!.read_at, null);

    const one = await notifications.markRead(alice.id, aliceAll.notifications[0]!.id);
    assert.equal(one.updated, true);
    assert.equal(await notifications.unreadCount(alice.id), 2);
    const unreadOnly = await notifications.list(alice.id, { unread: true, limit: 10 });
    assert.equal(unreadOnly.notifications.length, 2);
    const all = await notifications.markAllRead(alice.id);
    assert.equal(all.updated, 2);
    assert.equal(await notifications.unreadCount(alice.id), 0);
    const listDto = await notifications.list(alice.id, { unread: false, limit: 10 });
    assert.equal(JSON.stringify(listDto).includes('@'), false, 'DTO never carries the recipient address');
  });

  test('notifyAll fans out to users with the category on and is idempotent per suffix', async () => {
    const on = await makeUser('On');
    const off = await makeUser('Off');
    await pool.query(`INSERT INTO user_notification_preferences (user_id, platform_enabled) VALUES ($1, false)`, [off.id]);
    // Fans out to every account in the database with the category enabled.
    const created = await notifications.notifyAll({ eventType: 'service_status', title: 'Maintenance', body: 'Scheduled maintenance tonight.', dedupeSuffix: 'maint-1' });
    assert.ok(created >= 1);
    assert.equal(await notifications.unreadCount(on.id), 1);
    assert.equal(await notifications.unreadCount(off.id), 0);
    assert.equal(await notifications.notifyAll({ eventType: 'service_status', title: 'Maintenance', body: 'Scheduled maintenance tonight.', dedupeSuffix: 'maint-1' }), 0, 'same suffix → no second fan-out');
    // Essential categories can never be broadcast
    assert.equal(await notifications.notifyAll({ eventType: 'security_alert', dedupeSuffix: 'x' }), 0);
  });

  test('phone verification: code is hashed, sent only over WhatsApp to the typed number, never stored in clear', async () => {
    const user = await makeUser();
    codes.push('135790');
    const requested = await phones.requestCode(user.id, '(020) 555-0101');
    assert.equal(requested.verificationPending, true);
    assert.equal(requested.maskedPhone, '+233••••••101');
    assert.equal('debugCode' in requested, false);
    const contact = await pool.query<{ phone_e164: string; verification_code_hash: string | null; verified_at: Date | null }>(`SELECT phone_e164, verification_code_hash, verified_at FROM user_phone_contacts WHERE user_id = $1`, [user.id]);
    assert.equal(contact.rows[0]!.phone_e164, '+233205550101');
    assert.equal(contact.rows[0]!.verified_at, null);
    assert.equal(contact.rows[0]!.verification_code_hash?.length, 64);
    assert.equal(contact.rows[0]!.verification_code_hash?.includes('135790'), false);
    const jobs = await deliveries(user.id);
    const codeJob = jobs.find((j) => j.template === 'phone.verification.whatsapp.v1');
    assert.equal(codeJob?.channel, 'whatsapp');
    assert.equal(codeJob?.recipient, '+233205550101');
    assert.equal(codeJob?.notification_id, null);
    assert.equal(codeJob?.alert_key, 'phone_verification');
    assert.deepEqual(codeJob?.payload.whatsapp?.parameters, ['135790']);
    assert.equal(codeJob?.payload.whatsapp?.templateRole, 'verification');

    // Cooldown: a second request within 60 s is refused with the wait time
    await assert.rejects(phones.requestCode(user.id, '+233205550101'), (err: unknown) => err instanceof PhoneVerificationError && err.code === 'cooldown');
    assert.ok((await phones.status(user.id)).resendAfterMs > 0);

    // Consent is refused before verification
    await assert.rejects(phones.setWhatsAppConsent(user.id, true), (err: unknown) => err instanceof PhoneVerificationError && err.code === 'not_verified');

    // Wrong code increments attempts; right code verifies
    await assert.rejects(phones.verify(user.id, '000000'), (err: unknown) => err instanceof PhoneVerificationError && err.code === 'wrong_code');
    const verified = await phones.verify(user.id, '135790');
    assert.deepEqual(verified, { verified: true, maskedPhone: '+233••••••101' });
    const after = await pool.query(`SELECT verified_at, verification_code_hash FROM user_phone_contacts WHERE user_id = $1`, [user.id]);
    assert.ok(after.rows[0]!.verified_at);
    assert.equal(after.rows[0]!.verification_code_hash, null);
    assert.equal(await notifications.unreadCount(user.id), 1, 'phone change produced an essential security notification');
    await assert.rejects(phones.verify(user.id, '135790'), (err: unknown) => err instanceof PhoneVerificationError && err.code === 'no_pending');

    // Opt-in now works and is reported; marketing requires opt-in
    const optedIn = await phones.setWhatsAppConsent(user.id, true);
    assert.equal(optedIn.optedIn, true);
    assert.equal(optedIn.marketingOptedIn, false);
    const marketing = await phones.setMarketingConsent(user.id, true);
    assert.equal(marketing.marketingOptedIn, true);
    const optedOut = await phones.setWhatsAppConsent(user.id, false);
    assert.equal(optedOut.optedIn, false);
    assert.equal(optedOut.marketingOptedIn, false, 'opting out of WhatsApp withdraws marketing consent too');
    assert.equal(await phones.maySendWhatsApp(user.id, 'user.announcement.v1', '+233205550101'), false);
    await phones.setWhatsAppConsent(user.id, true);
    assert.equal(await phones.maySendWhatsApp(user.id, 'user.announcement.v1', '+233205550101'), true);
    assert.equal(await phones.maySendWhatsApp(user.id, 'user.announcement.v1', '+233999999999'), false, 'recipient must match the stored number');
  });

  test('phone verification: expiry, attempt cap, hourly cap, number ownership, unavailable without a provider, removal', async () => {
    codes.push('111111');
    const user = await makeUser();
    await phones.requestCode(user.id, '+1 555 555 0123');
    // Expire the code by moving the clock forward 11 minutes (also clears the cooldown)
    clock.now = new Date(clock.now.getTime() + 11 * 60_000);
    await assert.rejects(phones.verify(user.id, '111111'), (err: unknown) => err instanceof PhoneVerificationError && err.code === 'expired');

    // Attempt cap
    codes.push('222222');
    await phones.requestCode(user.id, '+15555550123');
    for (let i = 0; i < 5; i += 1) {
      await assert.rejects(phones.verify(user.id, '999999'), (err: unknown) => err instanceof PhoneVerificationError && (err.code === 'wrong_code' || err.code === 'too_many_attempts'));
    }
    await assert.rejects(phones.verify(user.id, '222222'), (err: unknown) => err instanceof PhoneVerificationError && (err.code === 'too_many_attempts' || err.code === 'no_pending'));

    // Hourly cap (5 codes per rolling hour)
    clock.now = new Date(clock.now.getTime() + 61_000);
    codes.push('333333', '444444', '555555');
    for (let i = 0; i < 3; i += 1) {
      await phones.requestCode(user.id, '+15555550123');
      clock.now = new Date(clock.now.getTime() + 61_000);
    }
    await assert.rejects(phones.requestCode(user.id, '+15555550123'), (err: unknown) => err instanceof PhoneVerificationError && err.code === 'rate_limited');

    // Another account cannot claim the number — and the refusal leaks nothing about the owner
    const attacker = await makeUser();
    await assert.rejects(phones.requestCode(attacker.id, '+1 555 555 0123'), (err: unknown) => err instanceof PhoneVerificationError && err.code === 'phone_unavailable');
    assert.equal((await deliveries(attacker.id)).length, 0, 'no code was sent to the owner’s handset on the attacker’s request');

    // No provider → honest 503-style unavailability
    whatsappConfigured = false;
    const fresh = await makeUser();
    await assert.rejects(phones.requestCode(fresh.id, '+23320111222'), (err: unknown) => err instanceof PhoneVerificationError && err.code === 'unavailable' && err.status === 503);
    whatsappConfigured = true;

    // Removal releases the number and withdraws consent
    const removed = await phones.remove(user.id);
    assert.equal(removed.removed, true);
    assert.equal(await phones.maySendWhatsApp(user.id, 'user.announcement.v1', '+15555550123'), false);
    const release = await makeUser();
    codes.push('777777');
    const released = await phones.requestCode(release.id, '+1 555 555 0123');
    assert.equal(released.verificationPending, true);
  });

  test('settings: essential categories are rejected, WhatsApp channel needs consent, defaults and locks are reported', async () => {
    const user = await makeUser();
    const initial = await settings.get(user.id);
    assert.deepEqual(initial.lockedCategories, ['account', 'security']);
    assert.equal(initial.categories.security, true);
    assert.equal(initial.channels.whatsapp, false);
    assert.equal(initial.whatsapp.verified, false);
    assert.equal(initial.whatsappAvailable, true);

    await assert.rejects(
      settings.update(user.id, { categories: { security: false } as never }),
      (err: unknown) => err instanceof PhoneVerificationError,
    );
    await assert.rejects(settings.update(user.id, { channels: { whatsapp: true } }), (err: unknown) => err instanceof PhoneVerificationError && err.code === 'not_verified' && err.status === 409);

    const updated = await settings.update(user.id, { channels: { inApp: false }, categories: { strategy: false } });
    assert.equal(updated.channels.inApp, false);
    assert.equal(updated.categories.strategy, false);
    assert.equal(updated.categories.billing, true);
    assert.equal(updated.channels.email, true, 'email stays on unless explicitly disabled');
    const emailOff = await settings.update(user.id, { channels: { email: false } });
    assert.equal(emailOff.channels.email, false);
    assert.equal(emailOff.categories.security, true, 'security stays essential regardless of the email switch');
  });

  test('dispatcher: delivers, retries with backoff, dead-letters, records unavailable and requeues once a provider exists', async () => {
    const registry = createNotificationProviderRegistry();
    registry.register(fakeProvider('email', () => ({ outcome: 'delivered', providerMessageId: 'm-1' })));
    const dispatcher = new MessageDispatcher(pool, registry, { policy: { ...DEFAULT_DELIVERY_RETRY_POLICY, baseBackoffMs: 60_000, maxBackoffMs: 60_000, jitterMs: 0 } });
    // Earlier tests left pending rows behind; drain them with an always-delivering
    // throwaway dispatcher so the counters asserted below are exact.
    const drain = createNotificationProviderRegistry();
    drain.register(fakeProvider('email', () => ({ outcome: 'delivered' })));
    drain.register(fakeProvider('whatsapp', () => ({ outcome: 'delivered' })));
    for (let i = 0; i < 3; i += 1) await new MessageDispatcher(pool, drain, { policy: DEFAULT_DELIVERY_RETRY_POLICY }).runOnce(500);
    assert.equal((await dispatcher.runOnce(500)).claimed, 0, 'queue is empty before the scenario starts');

    const user = await makeUser();
    await pool.query(`INSERT INTO user_notification_preferences (user_id, email_enabled, whatsapp_enabled) VALUES ($1, false, true)`, [user.id]);
    await pool.query(`INSERT INTO user_phone_contacts (user_id, phone_e164, verified_at, whatsapp_opted_in) VALUES ($1, '+23320111222', now(), true)`, [user.id]);

    // One job that will be delivered on the second attempt (transient first)
    let attempts = 0;
    const whatsapp = fakeProvider('whatsapp', () => {
      attempts += 1;
      return attempts === 1 ? { outcome: 'retryable', failureCategory: 'transient', error: 'HTTP 503' } : { outcome: 'delivered', providerMessageId: 'wamid.1' };
    });
    registry.register(whatsapp);
    await notifications.notify({ userId: user.id, eventType: 'announcement', dedupeKey: 'd1', channels: ['whatsapp'] });

    let result = await dispatcher.runOnce(10);
    assert.equal(result.claimed, 1);
    assert.equal(result.retried, 1);
    const pending = await pool.query<{ status: string; attempts: number; failure_category: string; last_error: string | null; next_attempt_at: Date }>(`SELECT status, attempts, failure_category, last_error, next_attempt_at FROM message_deliveries WHERE user_id = $1`, [user.id]);
    assert.equal(pending.rows[0]!.status, 'pending');
    assert.equal(pending.rows[0]!.attempts, 1);
    assert.equal(pending.rows[0]!.failure_category, 'transient');
    assert.equal(pending.rows[0]!.last_error, 'HTTP 503');
    assert.ok(pending.rows[0]!.next_attempt_at.getTime() > Date.now(), 'retry is scheduled in the future');
    // Not yet due → nothing claimed
    assert.equal((await dispatcher.runOnce(10)).claimed, 0);
    await pool.query(`UPDATE message_deliveries SET next_attempt_at = now() WHERE user_id = $1`, [user.id]);
    result = await dispatcher.runOnce(10);
    assert.equal(result.delivered, 1);
    assert.equal(attempts, 2);
    const delivered = await pool.query<{ status: string; provider: string; provider_message_id: string | null; delivered_at: Date | null; attempts: number }>(`SELECT status, provider, provider_message_id, delivered_at, attempts FROM message_deliveries WHERE user_id = $1`, [user.id]);
    assert.equal(delivered.rows[0]!.status, 'delivered');
    assert.equal(delivered.rows[0]!.provider, 'fake-whatsapp');
    assert.equal(delivered.rows[0]!.provider_message_id, 'wamid.1');
    assert.ok(delivered.rows[0]!.delivered_at);
    assert.equal(delivered.rows[0]!.attempts, 2);

    // Permanent → failed immediately
    await notifications.notify({ userId: user.id, eventType: 'announcement', dedupeKey: 'd2', channels: ['whatsapp'] });
    whatsapp.send = async () => ({ outcome: 'permanent', failureCategory: 'permanent', error: 'recipient not on the WhatsApp account' });
    result = await dispatcher.runOnce(10);
    assert.equal(result.failed, 1);

    // Exhausted retries → failed (dead-letter), attempts == max_attempts
    await notifications.notify({ userId: user.id, eventType: 'announcement', dedupeKey: 'd3', channels: ['whatsapp'] });
    whatsapp.send = async () => ({ outcome: 'timeout', failureCategory: 'timeout' });
    for (let i = 0; i < DEFAULT_DELIVERY_RETRY_POLICY.maxAttempts; i += 1) {
      await pool.query(`UPDATE message_deliveries SET next_attempt_at = now() WHERE user_id = $1 AND status = 'pending'`, [user.id]);
      result = await dispatcher.runOnce(10);
    }
    const dead = await pool.query<{ status: string; attempts: number; max_attempts: number; failure_category: string }>(`SELECT status, attempts, max_attempts, failure_category FROM message_deliveries WHERE user_id = $1 AND template = 'user.announcement.v1' ORDER BY created_at DESC LIMIT 1`, [user.id]);
    assert.equal(dead.rows[0]!.status, 'failed');
    assert.equal(dead.rows[0]!.attempts, dead.rows[0]!.max_attempts);
    assert.equal(dead.rows[0]!.failure_category, 'timeout');

    // Consent re-check at SEND time: opted out while queued → skipped, never sent
    await notifications.notify({ userId: user.id, eventType: 'announcement', dedupeKey: 'd4', channels: ['whatsapp'] });
    await pool.query(`UPDATE user_phone_contacts SET whatsapp_opted_in = false WHERE user_id = $1`, [user.id]);
    const sentBefore = whatsapp.sent.length;
    const consentDispatcher = new MessageDispatcher(pool, registry, { policy: DEFAULT_DELIVERY_RETRY_POLICY, maySendUserWhatsApp: (job) => phones.maySendWhatsApp(job.user_id!, job.template, job.recipient) });
    result = await consentDispatcher.runOnce(10);
    assert.equal(result.skipped, 1);
    assert.equal(whatsapp.sent.length, sentBefore, 'provider was never called for a withdrawn consent');
    const skipped = await pool.query<{ status: string; failure_category: string }>(`SELECT status, failure_category FROM message_deliveries WHERE user_id = $1 AND template = 'user.announcement.v1' ORDER BY created_at DESC LIMIT 1`, [user.id]);
    assert.equal(skipped.rows[0]!.status, 'skipped');
    assert.equal(skipped.rows[0]!.failure_category, 'consent');

    // No provider configured → unavailable; requeued once a provider appears
    const empty = createNotificationProviderRegistry();
    empty.register(fakeProvider('email', () => ({ outcome: 'delivered' }), false));
    const offline = new MessageDispatcher(pool, empty, { policy: DEFAULT_DELIVERY_RETRY_POLICY });
    const emailUser = await makeUser();
    await notifications.notify({ userId: emailUser.id, eventType: 'welcome', dedupeKey: 'w' });
    result = await offline.runOnce(10);
    assert.equal(result.unavailable, 1);
    const offlineRow = await pool.query(`SELECT status, failure_category FROM message_deliveries WHERE user_id = $1`, [emailUser.id]);
    assert.deepEqual({ ...offlineRow.rows[0] }, { status: 'unavailable', failure_category: 'configuration' });
    const back = createNotificationProviderRegistry();
    back.register(fakeProvider('email', () => ({ outcome: 'delivered', providerMessageId: 'e' })));
    const online = new MessageDispatcher(pool, back, { policy: DEFAULT_DELIVERY_RETRY_POLICY });
    result = await online.runOnce(10);
    assert.equal(result.requeued, 1);
    assert.equal(result.delivered, 1);

    // Stale processing rows (crashed worker) are recovered to pending
    await notifications.notify({ userId: emailUser.id, eventType: 'announcement', dedupeKey: 'stale' });
    await pool.query(`UPDATE message_deliveries SET status = 'processing', locked_at = now() - interval '1 hour', locked_by = 'dead-worker' WHERE user_id = $1 AND template = 'user.announcement.v1'`, [emailUser.id]);
    result = await online.runOnce(10);
    assert.equal(result.recovered, 1);
    assert.equal(result.delivered, 1);
    const maintenance = await online.runMaintenance({ retentionDays: 30, monitoringRetentionDays: 14 });
    assert.equal(maintenance.deleted, 0);
    assert.deepEqual(Object.keys(maintenance.depth).sort(), ['delivered', 'failed', 'pending', 'processing', 'skipped', 'unavailable']);
  });

  test('enqueue is idempotent: the same (notification, channel, recipient) never produces two jobs', async () => {
    const user = await makeUser();
    const first = await notifications.notify({ userId: user.id, eventType: 'announcement', dedupeKey: 'idem' });
    assert.equal(first.created, true);
    // A second direct enqueue of the same job (as a retried caller would do)
    const notificationId = first.notification.id;
    const job = (await deliveries(user.id))[0]!;
    const inserted = await notifications.enqueueDelivery({ scope: 'user', userId: user.id, notificationId, alertKey: null, channel: 'email', template: job.template, recipient: user.email, payload: { template: job.template, subject: 's', text: 't', data: {} } });
    assert.equal(inserted, false);
    assert.equal((await deliveries(user.id)).length, 1);
  });

  test('history cap keeps the newest 500 items per user', async () => {
    const user = await makeUser();
    await pool.query(
      `INSERT INTO notifications (user_id, category, event_type, severity, title, body, created_at)
         SELECT $1, 'platform', 'announcement', 'info', 't', 'b', now() - (g || ' seconds')::interval FROM generate_series(1, 505) g`,
      [user.id],
    );
    assert.equal(await notifications.enforceHistoryCap(), 5);
    const { rows } = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM notifications WHERE user_id = $1`, [user.id]);
    assert.equal(rows[0]!.n, '500');
  });

  test('admin alerts: fire once, suppress within cooldown, escalate repeated failures and flapping, resolve once, deliver to both channels', async () => {
    const registry = createNotificationProviderRegistry();
    const email = fakeProvider('email', () => ({ outcome: 'delivered', providerMessageId: 'a' }));
    const whatsapp = fakeProvider('whatsapp', () => ({ outcome: 'delivered', providerMessageId: 'w' }));
    registry.register(email);
    registry.register(whatsapp);
    const dispatcher = new MessageDispatcher(pool, registry, { policy: DEFAULT_DELIVERY_RETRY_POLICY });
    let now = new Date('2026-12-04T12:00:00Z');
    const alerts = new AdminAlertService(pool, {
      notifications,
      recipients: { email: 'operator@example.test', whatsapp: '+15555550123' },
      availability: { email: true, whatsapp: true },
      policy: { reminderMs: 6 * 3_600_000, escalationThreshold: 3 },
      now: () => now,
    });

    const down = check({ key: 'website', status: 'fail' });
    const first = await alerts.applyCheck(down);
    assert.equal(first.action, 'fired');
    assert.equal(first.deliveries, 2);
    assert.equal(first.severity, 'critical');
    const second = await alerts.applyCheck(down);
    assert.equal(second.action, 'suppressed', 'still firing inside the cooldown → no second page');
    now = new Date(now.getTime() + 10 * 60_000);
    const third = await alerts.applyCheck(down);
    assert.equal(third.action, 'suppressed');
    assert.equal(third.severity, 'critical', 'third consecutive failure is labelled repeated');

    // Pending/unknown never touch state
    assert.equal((await alerts.applyCheck(check({ key: 'website', status: 'pending' }))).action, 'ignored');
    assert.equal((await alerts.applyCheck(check({ key: 'website', status: 'unknown' }))).action, 'ignored');

    // Drain (a large batch: unrelated rows from earlier tests are due too), then
    // look ONLY at admin-scoped rows.
    await dispatcher.runOnce(200);
    const adminRows = await pool.query<{ scope: string; channel: string; recipient: string; alert_key: string; user_id: string | null; status: string; payload: { subject: string; text: string } }>(`SELECT scope, channel, recipient, alert_key, user_id, status, payload FROM message_deliveries WHERE scope = 'admin' ORDER BY created_at`);
    assert.equal(adminRows.rows.length, 2);
    assert.ok(adminRows.rows.every((r) => r.status === 'delivered'));
    assert.ok(adminRows.rows.every((r) => r.user_id === null && r.alert_key === 'website'));
    assert.ok(adminRows.rows.some((r) => r.channel === 'email' && r.recipient === 'operator@example.test'));
    assert.ok(adminRows.rows.some((r) => r.channel === 'whatsapp' && r.recipient === '+15555550123'));
    const text = adminRows.rows[0]!.payload.text;
    for (const needle of ['Service: Website', 'Severity: critical', 'Detected (UTC):', 'Guidance:', 'Link: https://www.veltrixeye.com']) assert.ok(text.includes(needle), `alert text includes ${needle}`);
    assert.ok(adminRows.rows[0]!.payload.subject.includes('[CRITICAL][DOWN] Website'));

    // Reminder after the cooldown, labelled REPEATED INTERRUPTION (consecutive ≥ 3)
    now = new Date(now.getTime() + 7 * 3_600_000);
    const reminder = await alerts.applyCheck(down);
    assert.equal(reminder.action, 'fired');
    const reminderRow = await pool.query<{ subject: string }>(`SELECT payload->>'subject' AS subject FROM message_deliveries WHERE scope = 'admin' AND channel = 'email' ORDER BY created_at DESC LIMIT 1`);
    assert.ok(reminderRow.rows[0]!.subject.includes('REPEATED INTERRUPT'), reminderRow.rows[0]!.subject);

    // Recovery → exactly one RESOLVED notice (because the incident was notified)
    const resolved = await alerts.applyCheck(check({ key: 'website', status: 'ok', severity: 'info', title: 'Website is up', detail: '' }));
    assert.equal(resolved.action, 'resolved');
    const resolvedRow = await pool.query<{ subject: string }>(`SELECT payload->>'subject' AS subject FROM message_deliveries WHERE scope = 'admin' AND channel = 'email' ORDER BY created_at DESC LIMIT 1`);
    assert.ok(resolvedRow.rows[0]!.subject.includes('[RESOLVED]'));
    assert.equal((await alerts.applyCheck(check({ key: 'website', status: 'ok', severity: 'info', title: 'Website is up', detail: '' }))).action, 'unchanged', 'steady ok is silent');

    // Flapping: break again → new incident counted; third incident is labelled repeated on first fire
    now = new Date(now.getTime() + 60_000);
    await alerts.applyCheck(down);
    await alerts.applyCheck(check({ key: 'website', status: 'ok', severity: 'info', title: 'up', detail: '' }));
    now = new Date(now.getTime() + 60_000);
    const flap = await alerts.applyCheck(down);
    assert.equal(flap.action, 'fired');
    const states = await alerts.states();
    const website = states.find((s) => s.key === 'website');
    assert.equal(website?.incidentCount, 3);
    assert.equal(website?.status, 'firing');

    // No recipients → nothing delivered, state still tracked
    const quiet = new AdminAlertService(pool, { notifications, recipients: { email: null, whatsapp: null }, availability: { email: false, whatsapp: false }, now: () => now });
    const api = check({ key: 'api_ready', status: 'fail', severity: 'warning', title: 'API readiness is unhealthy', detail: 'HTTP 503' });
    assert.equal((await quiet.applyCheck(api)).deliveries, 0);
    // The alert state table is never joined to users: no user endpoint reads it.
    assert.equal((await quiet.states()).find((s) => s.key === 'api_ready')?.status, 'firing');
  });

  test('admin alerts: queued email severity reflects the freshly computed severity, not the stale pre-update row (regression: stale [INFO] on a critical fire)', async () => {
    let now = new Date('2026-12-04T12:00:00Z');
    const alerts = new AdminAlertService(pool, {
      notifications,
      recipients: { email: 'operator@example.test', whatsapp: '+15555550123' },
      availability: { email: true, whatsapp: true },
      policy: { reminderMs: 6 * 3_600_000, escalationThreshold: 3 },
      now: () => now,
    });
    interface QueuedAdminPayload {
      subject: string;
      text: string;
      data: { key: string; kind: string; severity: string; service: string };
      whatsapp?: { kind: string; parameters?: string[] };
    }
    const lastAdminPayload = async (channel: 'email' | 'whatsapp'): Promise<QueuedAdminPayload | null> => {
      const { rows } = await pool.query<{ payload: QueuedAdminPayload }>(
        `SELECT payload FROM message_deliveries WHERE scope = 'admin' AND channel = $1 ORDER BY created_at DESC LIMIT 1`,
        [channel],
      );
      return rows[0]?.payload ?? null;
    };
    // Every severity-bearing surface of the queued job must agree with the
    // incident's computed severity: subject, email body text, payload.data and
    // the WhatsApp template parameters (title + body).
    const expectPayloadSeverity = (payload: QueuedAdminPayload | null, severity: string, statusFragment: string) => {
      assert.ok(payload, 'a delivery payload was queued');
      assert.match(payload!.subject, new RegExp(`\\[${severity.toUpperCase()}\\]\\[${statusFragment}\\]`));
      assert.ok(payload!.text.includes(`Severity: ${severity}`), `text reports ${severity}`);
      assert.equal(payload!.data?.severity, severity, 'payload data carries the same severity');
      const params = payload!.whatsapp?.parameters;
      assert.ok(Array.isArray(params) && params.length >= 2, 'whatsapp template parameters are queued');
      assert.ok(params![0]!.includes(severity.toUpperCase()), 'whatsapp title parameter carries the same severity');
      assert.ok(params![1]!.includes(`Severity: ${severity}`), 'whatsapp body parameter carries the same severity');
    };
    const expectBothChannels = async (severity: string, statusFragment: string) => {
      expectPayloadSeverity(await lastAdminPayload('email'), severity, statusFragment);
      expectPayloadSeverity(await lastAdminPayload('whatsapp'), severity, statusFragment);
    };
    const rowSeverity = async (key: string) => {
      const { rows } = await pool.query<{ severity: string }>(`SELECT severity FROM admin_alert_states WHERE key = $1`, [key]);
      return rows[0]?.severity ?? null;
    };
    // Untouched keys: earlier admin-alert tests in this file already advanced
    // the 'website'/'api_ready' rows (incident_count ≥ 3 ⇒ immediate REPEATED).
    const critKey = 'backup_schedule';
    const warnKey = 'backup_workflow';

    // Seed each row with a healthy probe, exactly like the post-#187 probes that
    // inserted severity 'info' for ok checks in production.
    await alerts.applyCheck(check({ key: critKey, status: 'ok', severity: 'info', service: 'GitHub Actions: neon-r2-backup.yml', title: 'Backup schedule is pending', detail: '' }));
    await alerts.applyCheck(check({ key: warnKey, status: 'ok', severity: 'info', service: 'GitHub Actions: neon-r2-backup.yml', title: 'Backup workflow is idle', detail: '' }));
    assert.equal(await rowSeverity(critKey), 'info');
    assert.equal(await rowSeverity(warnKey), 'info');

    // 1) New CRITICAL failure on an info-seeded row → [CRITICAL][DOWN] (was [INFO][DOWN])
    const fired = await alerts.applyCheck(check({ key: critKey, status: 'fail', severity: 'critical', service: 'GitHub Actions: neon-r2-backup.yml', title: 'Backup schedule missed', detail: 'no run started' }));
    assert.equal(fired.action, 'fired');
    assert.equal(fired.severity, 'critical');
    assert.equal(fired.deliveries, 2, 'email + WhatsApp copies are queued');
    assert.equal(await rowSeverity(critKey), 'critical', 'the state row already carried the fresh severity');
    await expectBothChannels('critical', 'DOWN');

    // Recovery, then 2) a WARNING failure → warning throughout
    await alerts.applyCheck(check({ key: critKey, status: 'ok', severity: 'info', service: 'GitHub Actions: neon-r2-backup.yml', title: 'Backup schedule is pending', detail: '' }));
    const warn = await alerts.applyCheck(check({ key: warnKey, status: 'fail', severity: 'warning', service: 'GitHub Actions: neon-r2-backup.yml', title: 'Backup run failed', detail: 'run ended with conclusion failure' }));
    assert.equal(warn.action, 'fired');
    await expectBothChannels('warning', 'DOWN');

    // 3) Third consecutive failure past the cooldown → REPEATED, escalated to
    //    critical everywhere — not the stale pre-update row severity.
    await alerts.applyCheck(check({ key: warnKey, status: 'fail', severity: 'warning', service: 'GitHub Actions: neon-r2-backup.yml', title: 'Backup run failed', detail: 'run ended with conclusion failure' }));
    now = new Date(now.getTime() + 7 * 3_600_000);
    const repeated = await alerts.applyCheck(check({ key: warnKey, status: 'fail', severity: 'warning', service: 'GitHub Actions: neon-r2-backup.yml', title: 'Backup run failed', detail: 'run ended with conclusion failure' }));
    assert.equal(repeated.action, 'fired');
    assert.equal(repeated.severity, 'critical', 'repeated escalation upgrades the incident to critical');
    assert.equal(await rowSeverity(warnKey), 'critical');
    await expectBothChannels('critical', 'REPEATED INTERRUPTION');

    // 4) Recovery stays [INFO][RESOLVED] with info everywhere, whatever the incident severity was
    const resolved = await alerts.applyCheck(check({ key: warnKey, status: 'ok', severity: 'info', service: 'GitHub Actions: neon-r2-backup.yml', title: 'Backup run succeeded', detail: '', link: null }));
    assert.equal(resolved.action, 'resolved');
    await expectBothChannels('info', 'RESOLVED');
  });

  test('subscription expiry reminders: tiers 7/3/1 days, idempotent per tier and period, only for active paid plans inside the window', async () => {
    // subscriptions.user_id is unique → one account per scenario row.
    const user = await makeUser('Expiring');
    const now = new Date('2026-12-04T09:00:00Z');
    const run = (dayOffset: number) => runSubscriptionExpiryReminders({ pool, notifications, now: () => new Date(now.getTime() + dayOffset * 86_400_000) });
    // Both period bounds derive from the SAME fixture clock. The start used to be
    // the database wall clock while the end was fixed at 2026-12-04 + N days, so
    // the row violated `subscriptions_period_order_check` (start < end) on every
    // run after 2026-12-06T21:00Z — a time bomb, not a product defect.
    const insertSub = (id: string, days: number) =>
      pool.query(
        `INSERT INTO subscriptions (user_id, plan, status, provider, current_period_start, current_period_end) VALUES ($1, 'pro', 'active', 'paystack', $2, $3)`,
        [id, now.toISOString(), new Date(now.getTime() + days * 86_400_000).toISOString()],
      );
    // A ends in 2.5 days: 3-day tier today (2.5 ≤ 3), final-day tier on day 2
    // (0.5 days left); day 1 (1.5 days) is still the 3-day tier → deduplicated.
    await insertSub(user.id, 2.5);
    // B ends in 6.5 days: 7-day tier today, 3-day tier on day 4 (2.5 left),
    // final-day tier on day 6 (0.5 left); every other day deduplicates.
    const week = await makeUser('ExpiringWeek');
    await insertSub(week.id, 6.5);
    for (const [plan, status, provider, days] of [['premium', 'canceled', 'paystack', 3], ['pro', 'active', 'paystack', 30], ['free', 'active', null, 3]] as const) {
      const other = await makeUser();
      await pool.query(
        `INSERT INTO subscriptions (user_id, plan, status, provider, current_period_start, current_period_end) VALUES ($1, $2, $3, $4, now(), now() + ($5 || ' days')::interval)`,
        [other.id, plan, status, provider, String(days)],
      );
    }
    assert.equal(subscriptionReminderTier(6.5), 7);
    assert.equal(subscriptionReminderTier(7), 7);
    assert.equal(subscriptionReminderTier(7.01), null);
    assert.equal(subscriptionReminderTier(3), 3);
    assert.equal(subscriptionReminderTier(2.9), 3);
    assert.equal(subscriptionReminderTier(1), 1);
    assert.equal(subscriptionReminderTier(0.5), 1);
    assert.equal(subscriptionReminderTier(5, 2), null, 'a narrower window suppresses the 7-day tier');
    assert.equal(subscriptionReminderTier(Number.NaN), null);

    const perDay: number[] = [];
    for (let day = 0; day < 7; day += 1) {
      const result = await run(day);
      perDay.push(result.notified);
      // A second pass on the same day never sends anything.
      assert.equal((await run(day)).notified, 0, `day ${day}: same tier twice → deduplicated`);
    }
    assert.deepEqual(perDay, [2, 0, 1, 0, 1, 0, 1], 'A: days 0, 2 · B: days 0, 4, 6');
    const count = async (id: string) => Number((await pool.query(`SELECT count(*)::text AS n FROM notifications WHERE user_id = $1 AND event_type = 'subscription_expiring'`, [id])).rows[0].n);
    assert.equal(await count(user.id), 2, 'at most one per tier');
    assert.equal(await count(week.id), 3, '7-day + 3-day + final-day tiers — never seven');
    // A renewed period (new current_period_end) starts the cadence over: the
    // same tier is NOT deduplicated against the previous period.
    await pool.query(`UPDATE subscriptions SET current_period_end = $2 WHERE user_id = $1`, [user.id, new Date(now.getTime() + 6 * 86_400_000 + 5 * 86_400_000).toISOString()]);
    assert.equal((await run(6)).notified, 1, 'new period, 5 days left → the 7-day tier fires again');
    assert.equal(await count(user.id), 3);
    const rows = await pool.query<{ data: { plan?: string; expiresAt?: string } | null }>(`SELECT data FROM notifications WHERE user_id = $1 AND event_type = 'subscription_expiring'`, [user.id]);
    assert.equal(rows.rows[0]!.data?.plan, 'pro');
    assert.ok(rows.rows[0]!.data?.expiresAt);
  });
});
