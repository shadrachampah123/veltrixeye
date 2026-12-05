/**
 * Review follow-up for PR #168 — Meta WhatsApp inbound webhook (opt-out and
 * delivery status), the dependency-free core.
 *
 * M5  `verifyWhatsAppSignature` is a constant-time HMAC-SHA256 check over the
 *     RAW body; `classifyWhatsAppWebhook` never throws and extracts only
 *     facts; `WhatsAppWebhookHandler` withdraws consent on STOP (never
 *     re-grants), and delivery statuses can only annotate a row or mark it
 *     failed — never delivered.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { startEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';
import {
  PhoneVerificationService,
  UserNotificationService,
  WhatsAppWebhookHandler,
  WHATSAPP_SIGNATURE_HEADER,
  classifyWhatsAppWebhook,
  createPool,
  runMigrations,
  MIGRATIONS_DIR,
  verifyWhatsAppSignature,
} from '../src/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const port = 5489;
const SECRET = 'test-app-secret-not-a-real-one';
let stop: () => Promise<void>;
let pool: pg.Pool;

const sign = (body: string | Buffer, secret = SECRET) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

function payload(over: { phone?: string; text?: string; type?: string; phoneNumberId?: string; statuses?: Array<{ id: string; status: string; errors?: Array<{ title: string }> }> } = {}) {
  const value: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    metadata: { display_phone_number: '15555550100', phone_number_id: over.phoneNumberId ?? '107700000000000' },
  };
  if (over.text !== undefined || over.statuses === undefined) {
    value.contacts = [{ profile: { name: 'Test' }, wa_id: (over.phone ?? '+15555550123').slice(1) }];
    value.messages = [
      {
        from: (over.phone ?? '+15555550123').slice(1),
        id: 'wamid.INBOUND1',
        timestamp: '1767000000',
        type: over.type ?? 'text',
        text: { body: over.text ?? 'STOP' },
      },
    ];
  }
  if (over.statuses) value.statuses = over.statuses;
  return { object: 'whatsapp_business_account', entry: [{ id: '102290129340398', changes: [{ value, field: 'messages' }] }] };
}

describe('M5 — WhatsApp webhook core', () => {
  test('verifyWhatsAppSignature: constant-time HMAC over the raw body; rejects tampering, wrong secret, malformed headers', () => {
    const body = Buffer.from(JSON.stringify(payload()), 'utf8');
    assert.equal(verifyWhatsAppSignature(body, sign(body), SECRET), true);
    assert.equal(verifyWhatsAppSignature(body, sign(body).toUpperCase(), SECRET), true, 'hex case-insensitive');
    assert.equal(verifyWhatsAppSignature(body, ` ${sign(body)} `, SECRET), true, 'header whitespace tolerated');
    assert.equal(verifyWhatsAppSignature(body, sign(body, 'other-secret'), SECRET), false, 'signature from another secret');
    assert.equal(verifyWhatsAppSignature(body, sign(body), ''), false, 'no secret configured → nothing passes');
    assert.equal(verifyWhatsAppSignature(Buffer.concat([body, Buffer.from(' ')]), sign(body), SECRET), false, 'a single appended byte breaks it');
    assert.equal(verifyWhatsAppSignature(body, sign(body).slice(0, -1), SECRET), false, 'truncated signature');
    assert.equal(verifyWhatsAppSignature(body, 'sha256=', SECRET), false);
    assert.equal(verifyWhatsAppSignature(body, 'sha256=zz', SECRET), false);
    assert.equal(verifyWhatsAppSignature(body, `sha256=${'0'.repeat(64)}`, SECRET), false);
    assert.equal(verifyWhatsAppSignature(body, sign(body).replace('sha256=', 'sha1='), SECRET), false);
    assert.equal(verifyWhatsAppSignature(body, undefined, SECRET), false, 'missing header');
    assert.equal(verifyWhatsAppSignature(body, ['x'], SECRET), false, 'non-string header');
    assert.equal(verifyWhatsAppSignature(body, null, SECRET), false);
    assert.equal(verifyWhatsAppSignature(body, sign(body, SECRET), SECRET), true, 'string bodies are hashed as utf8');
    assert.equal(WHATSAPP_SIGNATURE_HEADER, 'x-hub-signature-256');
  });

  test('classifyWhatsAppWebhook: opt-out keywords (exact, case-insensitive), statuses, ignored messages, garbage', () => {
    const stop = classifyWhatsAppWebhook(payload({ text: 'STOP' }));
    assert.deepEqual(stop.optOuts, ['+15555550123']);
    assert.deepEqual(stop.phoneNumberIds, ['107700000000000']);
    assert.equal(stop.ignored, 0);
    assert.deepEqual(classifyWhatsAppWebhook(payload({ text: '  stop all ' })).optOuts, ['+15555550123']);
    assert.deepEqual(classifyWhatsAppWebhook(payload({ text: 'Unsubscribe' })).optOuts, ['+15555550123']);
    assert.deepEqual(classifyWhatsAppWebhook(payload({ text: 'opt out' })).optOuts, ['+15555550123']);
    assert.deepEqual(classifyWhatsAppWebhook(payload({ text: 'STOP' , phone: '+233241234567' })).optOuts, ['+233241234567']);

    const chat = classifyWhatsAppWebhook(payload({ text: 'please stop sending me alerts' }));
    assert.deepEqual(chat.optOuts, [], 'only whole-message keywords count');
    assert.equal(chat.ignored, 1);
    assert.deepEqual(classifyWhatsAppWebhook(payload({ text: 'STOP', type: 'audio' })).optOuts, [], 'non-text messages never opt out');
    assert.deepEqual(classifyWhatsAppWebhook(payload({ text: '' })).optOuts, []);

    const statuses = classifyWhatsAppWebhook(
      payload({
        statuses: [
          { id: 'wamid.OUT1', status: 'delivered' },
          { id: 'wamid.OUT2', status: 'failed', errors: [{ title: 'Re-engagement message' }] },
          { id: 'wamid.OUT3', status: 'something-new' },
          { id: '', status: 'delivered' },
        ],
      }),
    );
    assert.deepEqual(statuses.statuses, [
      { id: 'wamid.OUT1', status: 'delivered', error: null },
      { id: 'wamid.OUT2', status: 'failed', error: 'Re-engagement message' },
      { id: 'wamid.OUT3', status: 'unknown', error: null },
    ]);

    for (const garbage of [null, undefined, 42, 'x', {}, { entry: 'no' }, { entry: [{ changes: null }] }, { entry: [{ changes: [{ value: { messages: 'nope', statuses: 7 } }] }] }]) {
      const facts = classifyWhatsAppWebhook(garbage);
      assert.deepEqual(facts, { optOuts: [], statuses: [], phoneNumberIds: [], ignored: 0 });
    }
    // Phone numbers are normalised to E.164 digits only; junk is dropped.
    const weird = classifyWhatsAppWebhook(payload({ text: 'STOP', phone: '+1' }));
    assert.deepEqual(weird.optOuts, []);
  });
});

describe('M5 — WhatsApp webhook handler (database)', () => {
  let notifications: UserNotificationService;
  let phones: PhoneVerificationService;

  before(async () => {
    const dataDir = path.join(REPO_ROOT, '.test', 'pg-whatsapp-webhook');
    rmSync(dataDir, { recursive: true, force: true });
    const db = await startEmbeddedPostgres({ dataDir, port, user: 'test', password: randomBytes(16).toString('hex'), database: 'veltrixeye_webhook' });
    stop = db.stop;
    pool = createPool({ databaseUrl: db.dbUrl });
    await runMigrations(pool, MIGRATIONS_DIR);
    notifications = new UserNotificationService(pool, { channels: { email: { enabled: true, configured: true }, whatsapp: { enabled: true, configured: true } } });
    phones = new PhoneVerificationService({ pool, pepper: 'test-pepper', notifications, whatsappConfigured: () => true, emailConfigured: () => true });
  }, { timeout: 180_000 });

  after(async () => {
    await pool?.end();
    await stop?.();
  });

  async function userWithConsent(phone: string): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(`INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', 'Hook') RETURNING id`, [`${randomBytes(6).toString('hex')}@example.test`]);
    const id = rows[0]!.id;
    await pool.query(
      `INSERT INTO user_phone_contacts (user_id, phone_e164, verified_at, whatsapp_opted_in, whatsapp_opted_in_at, marketing_opted_in, marketing_opted_in_at)
       VALUES ($1, $2, now(), true, now(), true, now())`,
      [id, phone],
    );
    await pool.query(`INSERT INTO user_notification_preferences (user_id, whatsapp_enabled) VALUES ($1, true)`, [id]);
    return id;
  }

  async function contact(userId: string) {
    const { rows } = await pool.query<{ whatsapp_opted_in: boolean; whatsapp_opted_out_at: Date | null; marketing_opted_in: boolean; whatsapp_enabled: boolean }>(
      `SELECT c.whatsapp_opted_in, c.whatsapp_opted_out_at, c.marketing_opted_in, p.whatsapp_enabled
         FROM user_phone_contacts c JOIN user_notification_preferences p ON p.user_id = c.user_id WHERE c.user_id = $1`,
      [userId],
    );
    return rows[0]!;
  }

  test('STOP withdraws WhatsApp + marketing consent and switches the channel off; the send-time gate then refuses; idempotent', async () => {
    const handler = new WhatsAppWebhookHandler({ pool, phoneNumberId: '107700000000000' });
    const user = await userWithConsent('+15555550123');
    assert.equal(await phones.maySendWhatsApp(user, 'user.announcement.v1', '+15555550123'), true);

    const result = await handler.handle(payload({ text: 'STOP' }));
    assert.deepEqual(result, { accepted: true, optOuts: 1, statuses: 0, ignored: 0 });
    const after = await contact(user);
    assert.equal(after.whatsapp_opted_in, false);
    assert.ok(after.whatsapp_opted_out_at);
    assert.equal(after.marketing_opted_in, false, 'marketing goes with it');
    assert.equal(after.whatsapp_enabled, false, 'channel switch off');
    assert.equal(await phones.maySendWhatsApp(user, 'user.announcement.v1', '+15555550123'), false, 'send-time gate refuses');

    const again = await handler.handle(payload({ text: 'STOP' }));
    assert.equal(again.optOuts, 0, 'already opted out: nothing to do');
    // A non-keyword reply never re-grants consent.
    await handler.handle(payload({ text: 'START' }));
    assert.equal((await contact(user)).whatsapp_opted_in, false);
    // Unknown number: no error, no effect.
    assert.equal((await handler.handle(payload({ text: 'STOP', phone: '+15555550999' }))).optOuts, 0);
  });

  test('events for another sender phone-number id are ignored entirely', async () => {
    const handler = new WhatsAppWebhookHandler({ pool, phoneNumberId: '107700000000000' });
    const user = await userWithConsent('+15555550124');
    const result = await handler.handle(payload({ text: 'STOP', phone: '+15555550124', phoneNumberId: '999999999999999' }));
    assert.equal(result.optOuts, 0);
    assert.equal((await contact(user)).whatsapp_opted_in, true, 'untouched');
    // Without a configured sender id every payload is processed (counts only).
    const open = new WhatsAppWebhookHandler({ pool, phoneNumberId: null });
    assert.equal((await open.handle(payload({ text: 'STOP', phone: '+15555550124', phoneNumberId: '999999999999999' }))).optOuts, 1);
    assert.equal((await contact(user)).whatsapp_opted_in, false);
  });

  test('delivery statuses annotate the outbox row; only `failed` changes the status, and never to delivered', async () => {
    const handler = new WhatsAppWebhookHandler({ pool, phoneNumberId: '107700000000000' });
    const user = await userWithConsent('+15555550125');
    const insert = async (providerMessageId: string, status: 'pending' | 'delivered' | 'processing') =>
      (
        await pool.query<{ id: string }>(
          `INSERT INTO message_deliveries (scope, user_id, alert_key, channel, template, idempotency_key, payload, recipient, status, attempts, max_attempts, provider, provider_message_id)
           VALUES ('user', $1, 'webhook-test', 'whatsapp', 'user.announcement.v1', $2, '{"template":"t","subject":"s","text":"b","data":{}}'::jsonb, $3, $4, 1, 5, 'fake-whatsapp', $5)
           RETURNING id`,
          [user, randomBytes(32).toString('hex'), '+15555550125', status, providerMessageId],
        )
      ).rows[0]!.id;

    const deliveredId = await insert('wamid.DELIVERED', 'delivered');
    const processingId = await insert('wamid.PROCESSING', 'processing');
    const pendingId = await insert('wamid.PENDING', 'pending');
    const emailId = (
      await pool.query<{ id: string }>(
        `INSERT INTO message_deliveries (scope, user_id, alert_key, channel, template, idempotency_key, payload, recipient, status, attempts, max_attempts, provider_message_id)
         VALUES ('user', $1, 'webhook-test', 'email', 'user.announcement.v1', $2, '{"template":"t","subject":"s","text":"b","data":{}}'::jsonb, 'x@example.test', 'delivered', 1, 5, 'wamid.SHARED')
         RETURNING id`,
        [user, randomBytes(32).toString('hex')],
      )
    ).rows[0]!.id;
    await pool.query(`UPDATE message_deliveries SET provider_message_id = 'wamid.SHARED' WHERE id = $1`, [deliveredId]);

    const read = await handler.handle(payload({ statuses: [{ id: 'wamid.SHARED', status: 'read' }] }));
    assert.equal(read.statuses, 1, 'only the WhatsApp row matches');
    const statusOf = async (id: string) =>
      (await pool.query<{ status: string; failure_category: string; last_error: string | null; provider_response_code: string | null }>(`SELECT status, failure_category, last_error, provider_response_code FROM message_deliveries WHERE id = $1`, [id])).rows[0]!;
    let row = await statusOf(deliveredId);
    assert.equal(row.status, 'delivered', 'a read receipt never changes the status');
    assert.equal(row.provider_response_code, 'read');
    assert.equal((await statusOf(emailId)).provider_response_code, null, 'email rows are never touched by WhatsApp statuses');

    const failed = await handler.handle(payload({ statuses: [{ id: 'wamid.SHARED', status: 'failed', errors: [{ title: 'User number is part of an experiment' }] }] }));
    assert.equal(failed.statuses, 1);
    row = await statusOf(deliveredId);
    assert.equal(row.status, 'failed');
    assert.equal(row.failure_category, 'permanent');
    assert.equal(row.provider_response_code, 'failed');
    assert.ok(row.last_error?.includes('experiment'), 'provider error title is kept for operators');

    const processing = await handler.handle(payload({ statuses: [{ id: 'wamid.PROCESSING', status: 'failed' }] }));
    assert.equal(processing.statuses, 1);
    assert.equal((await pool.query<{ status: string }>(`SELECT status FROM message_deliveries WHERE id = $1`, [processingId])).rows[0]!.status, 'failed');

    const pending = await handler.handle(payload({ statuses: [{ id: 'wamid.PENDING', status: 'delivered' }] }));
    assert.equal(pending.statuses, 0, 'a row that was never sent cannot be marked delivered by a status');
    assert.equal((await pool.query<{ status: string }>(`SELECT status FROM message_deliveries WHERE id = $1`, [pendingId])).rows[0]!.status, 'pending');

    const unknown = await handler.handle(payload({ statuses: [{ id: 'wamid.NOPE', status: 'delivered' }] }));
    assert.equal(unknown.statuses, 0);
    // A `failed` status never re-opens a terminal row for retry.
    const reFailed = await handler.handle(payload({ statuses: [{ id: 'wamid.SHARED', status: 'failed' }] }));
    assert.equal(reFailed.statuses, 0, 'already failed: nothing to update');
  });
});
