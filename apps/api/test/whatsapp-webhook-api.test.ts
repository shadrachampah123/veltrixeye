/**
 * Meta WhatsApp webhook — HTTP surface (review follow-up for PR #168).
 *
 * Through the real Fastify app: the subscription handshake, signature
 * enforcement over the RAW body (401 for anything else), 404 when no app
 * secret is configured, and an opt-out that actually withdraws consent for
 * the account that owns the number. The raw-body parser is scoped to the
 * webhook route: ordinary JSON routes keep working (registration below).
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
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
const port = 5490;
const APP_SECRET = 'test-app-secret-not-a-real-one';
const VERIFY_TOKEN = 'verify-token-for-tests';
const PHONE_NUMBER_ID = '107700000000000';
const ROUTE = '/api/webhooks/whatsapp';
let stop: () => Promise<void>;
let pool: pg.Pool;
let app: Awaited<ReturnType<typeof buildApp>>;
let appBare: Awaited<ReturnType<typeof buildApp>>;

const baseEnv = {
  NODE_ENV: 'test', PORT: '4997', HOST: '127.0.0.1', DATABASE_SSL_MODE: 'disable',
  SESSION_COOKIE_NAME: 've_session', COOKIE_SECURE: 'never', LOG_LEVEL: 'silent',
  PHONE_VERIFICATION_PEPPER: 'test-pepper-not-a-secret',
} as const;
const config = (url: string, extra: Record<string, string> = {}): AppConfig => loadConfig({ ...baseEnv, DATABASE_URL: url, ...extra } as NodeJS.ProcessEnv);

const sign = (body: string, secret = APP_SECRET) => `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;

function optOutPayload(phone: string) {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ id: '1', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '15555550100', phone_number_id: PHONE_NUMBER_ID }, contacts: [{ wa_id: phone.slice(1) }], messages: [{ from: phone.slice(1), id: 'wamid.IN', timestamp: '1767000000', type: 'text', text: { body: 'STOP' } }] } }] }],
  });
}

function statusPayload(id: string, status: string) {
  return JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '1', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: PHONE_NUMBER_ID }, statuses: [{ id, status, timestamp: '1767000001', recipient_id: '15555550123' }] } }] }] });
}

const post = (body: string, headers: Record<string, string> = {}) => app.inject({ method: 'POST', url: ROUTE, headers: { 'content-type': 'application/json', ...headers }, payload: body });

describe('WhatsApp webhook — HTTP surface', () => {
  before(async () => {
    const dataDir = path.join(root, '.test', 'pg-whatsapp-webhook-api');
    rmSync(dataDir, { recursive: true, force: true });
    const db = await startEmbeddedPostgres({ dataDir, port, user: 'test', password: randomBytes(16).toString('hex'), database: 'veltrixeye_webhook_api' });
    stop = db.stop;
    pool = createPool({ databaseUrl: db.dbUrl });
    await runMigrations(pool, MIGRATIONS_DIR);
    const full = config(db.dbUrl, {
      WHATSAPP_TOKEN: 'EAAG-fake-token-for-tests-only', WHATSAPP_PHONE_NUMBER_ID: PHONE_NUMBER_ID,
      WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_WEBHOOK_VERIFY_TOKEN: VERIFY_TOKEN,
    });
    app = await buildApp(full, createAppContext(pool, full));
    await app.ready();
    appBare = await buildApp(config(db.dbUrl), createAppContext(pool, config(db.dbUrl)));
    await appBare.ready();
  }, { timeout: 180_000 });
  after(async () => { await app?.close(); await appBare?.close(); await pool?.end(); await stop?.(); });

  test('without WHATSAPP_APP_SECRET the webhook routes do not exist (404), with a wrong verify token the handshake is refused (403)', async () => {
    const bareGet = await appBare.inject({ method: 'GET', url: ROUTE, query: { 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY_TOKEN, 'hub.challenge': '123' } });
    assert.equal(bareGet.statusCode, 404);
    const barePost = await appBare.inject({ method: 'POST', url: ROUTE, headers: { 'content-type': 'application/json' }, payload: optOutPayload('+15555550123') });
    assert.equal(barePost.statusCode, 404);

    const refused: Record<string, string>[] = [
      { 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': '123' },
      { 'hub.mode': 'unsubscribe', 'hub.verify_token': VERIFY_TOKEN, 'hub.challenge': '123' },
      { 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY_TOKEN },
    ];
    for (const query of refused) {
      const res = await app.inject({ method: 'GET', url: ROUTE, query });
      assert.equal(res.statusCode, 403, JSON.stringify(query));
      assert.equal(res.json().error.code, 'forbidden');
    }
  });

  test('handshake echoes hub.challenge as text/plain for the right token', async () => {
    const res = await app.inject({ method: 'GET', url: ROUTE, query: { 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY_TOKEN, 'hub.challenge': 'challenge-8201' } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(res.body, 'challenge-8201');
  });

  test('POST: missing / malformed / wrong-secret signatures are 401; a signed non-JSON body is 400; nothing is applied', async () => {
    const body = optOutPayload('+15555550199');
    const badSignatures: Record<string, string>[] = [{}, { 'x-hub-signature-256': 'sha256=nope' }, { 'x-hub-signature-256': sign(body, 'another-secret') }, { 'x-hub-signature-256': sign(`${body} `, APP_SECRET) }];
    for (const headers of badSignatures) {
      const res = await post(body, headers);
      assert.equal(res.statusCode, 401, JSON.stringify(headers));
      assert.equal(res.json().error.code, 'unauthorized');
    }
    const badJson = await post('{"entry": [', { 'x-hub-signature-256': sign('{"entry": [') });
    assert.equal(badJson.statusCode, 400);
    assert.equal(badJson.json().error.code, 'bad_request');
    assert.equal((await pool.query(`SELECT count(*)::text AS n FROM user_phone_contacts WHERE whatsapp_opted_out_at IS NOT NULL`)).rows[0].n, '0');
  });

  test('a signed STOP withdraws consent and switches the channel off for the owner of the number; a status can fail a sent row', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { acceptedLegalVersions: LEGAL_DOCUMENT_VERSIONS, email: `hook_${randomBytes(5).toString('hex')}@example.com`, name: 'Hook', password: 'correct-horse-42' } });
    assert.equal(res.statusCode, 201, 'ordinary JSON routes still parse bodies (raw parser is scoped)');
    const cookie = String(res.headers['set-cookie']).split(';')[0];
    const userId = res.json().user.id as string;
    await pool.query(
      `INSERT INTO user_phone_contacts (user_id, phone_e164, verified_at, whatsapp_opted_in, whatsapp_opted_in_at, marketing_opted_in, marketing_opted_in_at)
       VALUES ($1, '+15555550123', now(), true, now(), true, now())`,
      [userId],
    );
    await pool.query(`INSERT INTO user_notification_preferences (user_id, whatsapp_enabled) VALUES ($1, true)`, [userId]);
    const jobId = (
      await pool.query<{ id: string }>(
        `INSERT INTO message_deliveries (scope, user_id, alert_key, channel, template, idempotency_key, payload, recipient, status, attempts, max_attempts, provider, provider_message_id)
         VALUES ('user', $1, 'webhook-api', 'whatsapp', 'user.announcement.v1', $2, '{"template":"t","subject":"s","text":"b","data":{}}'::jsonb, '+15555550123', 'delivered', 1, 5, 'fake-whatsapp', 'wamid.API1')
         RETURNING id`,
        [userId, randomBytes(32).toString('hex')],
      )
    ).rows[0]!.id;
    const before = await app.inject({ method: 'GET', url: '/api/notifications/settings', headers: { cookie } });
    assert.equal(before.json().channels.whatsapp, true);

    // Another sender's event is accepted (200) but ignored.
    const foreign = JSON.parse(optOutPayload('+15555550123')) as { entry: Array<{ changes: Array<{ value: { metadata: { phone_number_id: string } } }> }> };
    foreign.entry[0]!.changes[0]!.value.metadata.phone_number_id = '999999999999999';
    const foreignBody = JSON.stringify(foreign);
    const foreignRes = await post(foreignBody, { 'x-hub-signature-256': sign(foreignBody) });
    assert.equal(foreignRes.statusCode, 200);
    assert.equal(foreignRes.body, 'OK');
    assert.equal((await pool.query<{ whatsapp_opted_in: boolean }>(`SELECT whatsapp_opted_in FROM user_phone_contacts WHERE user_id = $1`, [userId])).rows[0]!.whatsapp_opted_in, true);

    const stop = await post(optOutPayload('+15555550123'), { 'x-hub-signature-256': sign(optOutPayload('+15555550123')) });
    assert.equal(stop.statusCode, 200, stop.body);
    assert.equal(stop.body, 'OK');
    const contact = (await pool.query<{ whatsapp_opted_in: boolean; whatsapp_opted_out_at: Date | null; marketing_opted_in: boolean }>(`SELECT whatsapp_opted_in, whatsapp_opted_out_at, marketing_opted_in FROM user_phone_contacts WHERE user_id = $1`, [userId])).rows[0]!;
    assert.equal(contact.whatsapp_opted_in, false);
    assert.ok(contact.whatsapp_opted_out_at);
    assert.equal(contact.marketing_opted_in, false);
    const after = await app.inject({ method: 'GET', url: '/api/notifications/settings', headers: { cookie } });
    assert.equal(after.json().channels.whatsapp, false, 'the channel switch is off after the opt-out');
    assert.equal(after.json().whatsapp.optedIn, false);

    // A read receipt only annotates; a failure marks the sent row failed.
    const read = await post(statusPayload('wamid.API1', 'read'), { 'x-hub-signature-256': sign(statusPayload('wamid.API1', 'read')) });
    assert.equal(read.statusCode, 200);
    let row = (await pool.query<{ status: string; provider_response_code: string | null }>(`SELECT status, provider_response_code FROM message_deliveries WHERE id = $1`, [jobId])).rows[0]!;
    assert.equal(row.status, 'delivered');
    assert.equal(row.provider_response_code, 'read');
    const failedBody = statusPayload('wamid.API1', 'failed');
    const failed = await post(failedBody, { 'x-hub-signature-256': sign(failedBody) });
    assert.equal(failed.statusCode, 200);
    row = (await pool.query<{ status: string; provider_response_code: string | null }>(`SELECT status, provider_response_code FROM message_deliveries WHERE id = $1`, [jobId])).rows[0]!;
    assert.equal(row.status, 'failed');
    assert.equal(row.provider_response_code, 'failed');
  });

  test('the webhook never leaks the secret or phone numbers in responses, and the audit trail stores counts only', async () => {
    const body = optOutPayload('+15555550188');
    const res = await post(body, { 'x-hub-signature-256': sign(body) });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.includes(APP_SECRET), false);
    assert.equal(res.body.includes('55550188'), false);
    const audits = await pool.query<{ metadata: unknown }>(`SELECT metadata FROM audit_events WHERE action = 'whatsapp.webhook' ORDER BY created_at DESC LIMIT 1`);
    if (audits.rows[0]) {
      const meta = JSON.stringify(audits.rows[0].metadata);
      assert.equal(meta.includes('55550188'), false, 'no phone numbers in the audit metadata');
      assert.deepEqual(Object.keys(audits.rows[0].metadata as object).sort(), ['ignored', 'optOuts', 'statuses']);
    }
  });
});
