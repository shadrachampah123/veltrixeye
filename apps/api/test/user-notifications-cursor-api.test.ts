/**
 * Inbox pagination cursor — HTTP surface (review follow-up R2 for PR #168).
 *
 * A client that tampers with `before` must get a 400, never a 500: the
 * contract validates the timestamp half as a real calendar date-time, and the
 * route additionally translates PostgreSQL's own date/time rejections
 * (SQLSTATE 22007/22008) into the standard client error. Server-issued
 * cursors keep working verbatim.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { startEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';
import { USER_NOTIFICATION_CURSOR_RE, LEGAL_DOCUMENT_VERSIONS } from '@veltrixeye/contracts';
import { createPool, MIGRATIONS_DIR, runMigrations, UserNotificationService } from '@veltrixeye/core';
import { buildApp, createAppContext } from '../src/app.js';
import { loadConfig, type AppConfig } from '../src/config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const port = 5492;
const ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
let stop: () => Promise<void>;
let pool: pg.Pool;
let app: Awaited<ReturnType<typeof buildApp>>;
let stubbed: Awaited<ReturnType<typeof buildApp>>;
let cookie: string;
let userId: string;

const config = (url: string): AppConfig =>
  loadConfig({
    NODE_ENV: 'test', PORT: '4996', HOST: '127.0.0.1', DATABASE_SSL_MODE: 'disable',
    SESSION_COOKIE_NAME: 've_session', COOKIE_SECURE: 'never', LOG_LEVEL: 'silent',
    DATABASE_URL: url,
  } as NodeJS.ProcessEnv);

const list = (target: typeof app, query: Record<string, string>) => target.inject({ method: 'GET', url: '/api/notifications', headers: { cookie }, query });

describe('Inbox cursor validation — HTTP surface', () => {
  before(async () => {
    const dataDir = path.join(root, '.test', 'pg-cursor-api');
    rmSync(dataDir, { recursive: true, force: true });
    const db = await startEmbeddedPostgres({ dataDir, port, user: 'test', password: randomBytes(16).toString('hex'), database: 'veltrixeye_cursor_api' });
    stop = db.stop;
    pool = createPool({ databaseUrl: db.dbUrl });
    await runMigrations(pool, MIGRATIONS_DIR);
    const cfg = config(db.dbUrl);
    app = await buildApp(cfg, createAppContext(pool, cfg));
    await app.ready();

    const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { acceptedLegalVersions: LEGAL_DOCUMENT_VERSIONS, email: `cursor_${randomBytes(5).toString('hex')}@example.com`, name: 'Cursor', password: 'correct-horse-42' } });
    assert.equal(res.statusCode, 201, res.body);
    cookie = String(res.headers['set-cookie']).split(';')[0] ?? '';
    userId = res.json().user.id as string;

    const notifications = new UserNotificationService(pool, { channels: { email: { enabled: true, configured: true }, whatsapp: { enabled: true, configured: true } } });
    for (const key of ['a', 'b', 'c']) await notifications.notify({ userId, eventType: 'strategy_update', dedupeKey: `cursor:${userId}:${key}`, channels: [] });

    // Same database, but `list()` is replaced by a stub that fails the way
    // PostgreSQL does for an impossible timestamp — proves the translation
    // independently of the schema. The thrown error is swapped per case via
    // `__setFailure`.
    const ctx = createAppContext(pool, cfg);
    let failure: unknown = Object.assign(new Error('date/time field value out of range: "9999-99-99T99:99:99.999999Z"'), { code: '22008' });
    ctx.userNotifications.list = async () => {
      throw failure;
    };
    stubbed = await buildApp(cfg, ctx);
    await stubbed.ready();
    Object.defineProperty(stubbed, '__setFailure', { value: (next: unknown) => { failure = next; } });
  }, { timeout: 180_000 });

  after(async () => { await app?.close(); await stubbed?.close(); await pool?.end(); await stop?.(); });

  test('server-issued cursors keep working verbatim across pages', async () => {
    const first = await list(app, { limit: '2' });
    assert.equal(first.statusCode, 200, first.body);
    const page1 = first.json();
    assert.equal(page1.notifications.length, 2);
    assert.equal(typeof page1.nextBefore, 'string');
    assert.match(page1.nextBefore, USER_NOTIFICATION_CURSOR_RE);
    const second = await list(app, { limit: '2', before: page1.nextBefore });
    assert.equal(second.statusCode, 200, second.body);
    const page2 = second.json();
    // 3 created above + the registration "welcome" item = 4 rows.
    assert.equal(page2.notifications.length, 2);
    assert.equal(page2.nextBefore, null);
    assert.equal(new Set([...page1.notifications, ...page2.notifications].map((n: { id: string }) => n.id)).size, 4, 'no repeat, no skip');
  });

  test('a real leap day and the full microsecond shape are accepted', async () => {
    for (const before of [`2024-02-29T23:59:59.999999Z|${ID}`, `2026-12-04T12:00:00.100000Z|${ID}`]) {
      const res = await list(app, { before });
      assert.equal(res.statusCode, 200, `${before} → ${res.statusCode} ${res.body}`);
    }
  });

  test('impossible calendar dates and timestamps are 400 invalid_input naming the field — never 500', async () => {
    const cases = [
      `9999-99-99T99:99:99.999999Z|${ID}`, // the reviewer's example
      `2026-13-01T00:00:00.000000Z|${ID}`,
      `2026-00-10T00:00:00.000000Z|${ID}`,
      `2026-02-30T12:00:00.000000Z|${ID}`,
      `2027-02-29T00:00:00.000000Z|${ID}`,
      `2100-02-29T00:00:00.000000Z|${ID}`,
      `2026-01-01T24:00:00.000000Z|${ID}`,
      `2026-01-01T23:60:00.000000Z|${ID}`,
      `2026-01-01T23:59:60.000000Z|${ID}`,
      `0000-01-01T00:00:00.000000Z|${ID}`,
      // structural garbage
      'not-a-cursor',
      `2026-12-04T12:00:00.100Z|${ID}`,
      `2026-12-04T12:00:00.100000+00:00|${ID}`,
      `2026-12-04T12:00:00.100000Z|not-a-uuid`,
      `2026-12-04T12:00:00.100000Z|${ID}|extra`,
      `2026-12-04T12:00:00.100000Z|${ID}' OR 1=1 --`,
    ];
    for (const before of cases) {
      const res = await list(app, { before });
      assert.equal(res.statusCode, 400, `${before} → ${res.statusCode} ${res.body}`);
      assert.equal(res.json().error.code, 'invalid_input', before);
      assert.ok(Array.isArray(res.json().error.fields?.before) && res.json().error.fields.before.length > 0, `${before}: the field is named`);
    }
    // Nothing above touched the data: the inbox is intact.
    const intact = await list(app, { limit: '10' });
    assert.equal(intact.json().notifications.length, 4);
  });

  test('defence in depth: a PostgreSQL date/time rejection (22007/22008) from the service becomes 400; other errors still surface as 500', async () => {
    const setFailure = (stubbed as unknown as { __setFailure: (next: unknown) => void }).__setFailure;
    for (const code of ['22008', '22007', '2200E']) {
      setFailure(Object.assign(new Error(`date/time field value out of range (${code})`), { code }));
      const res = await list(stubbed, { before: `2026-12-04T12:00:00.100000Z|${ID}` });
      assert.equal(res.statusCode, 400, `${code} → ${res.statusCode} ${res.body}`);
      assert.equal(res.json().error.code, 'invalid_input');
    }
    setFailure(Object.assign(new Error('connection terminated'), { code: '57P01' }));
    const infra = await list(stubbed, { before: `2026-12-04T12:00:00.100000Z|${ID}` });
    assert.equal(infra.statusCode, 500, 'infrastructure failures are not disguised as client errors');
    // A malformed cursor is rejected by the schema even when the service would throw.
    setFailure(Object.assign(new Error('date/time field value out of range'), { code: '22008' }));
    const schema = await list(stubbed, { before: `9999-99-99T99:99:99.999999Z|${ID}` });
    assert.equal(schema.statusCode, 400);
  });
});
