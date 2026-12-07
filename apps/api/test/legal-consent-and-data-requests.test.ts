/**
 * Batch A — legal consent at registration and account data requests, over HTTP.
 *
 * Real Fastify app (`buildApp`) on an isolated embedded PostgreSQL with all
 * migrations applied, so the route → service → migration path is exercised
 * end to end, including the schema-level guarantees.
 *
 * CONSENT
 *   - a registration without `acceptedLegalVersions` is refused (400) and
 *     creates no account; one naming other versions is refused with a message
 *     that asks the person to review the current documents.
 *   - a registration naming the current versions creates the account AND its
 *     two consent rows; `GET /api/users/me/legal-consents` shows them to the
 *     owner only; a later profile change leaves them untouched.
 * DATA REQUESTS
 *   - every endpoint requires a session; the body and the path are validated;
 *   - one open request per kind (409 on a second); the other kind is allowed;
 *   - a foreign request id is 404 (existence hidden); only a pending request
 *     can be cancelled (409 otherwise);
 *   - each action writes an audit event;
 *   - nothing is exported or deleted by any call.
 */
import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { startEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';
import { createPool, MIGRATIONS_DIR, runMigrations, hashPassword, readAuditEvents } from '@veltrixeye/core';
import { LEGAL_DOCUMENT_VERSIONS } from '@veltrixeye/contracts';
import { buildApp, createAppContext, type AppContext } from '../src/app.js';
import { loadConfig, type AppConfig } from '../src/config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DB_PORT = 5632;

const baseEnv = {
  NODE_ENV: 'test',
  PORT: '4996',
  HOST: '127.0.0.1',
  DATABASE_SSL_MODE: 'disable',
  SESSION_COOKIE_NAME: 've_session',
  COOKIE_SECURE: 'never',
  LOG_LEVEL: 'silent',
  PUBLIC_APPLICATION_ORIGIN: 'https://app.example.test',
} as const;

let stopDb: () => Promise<void>;
let pool: pg.Pool;
let app: Awaited<ReturnType<typeof buildApp>>;
let ctx: AppContext;
let config: AppConfig;

const seq = () => randomBytes(5).toString('hex');
const PASSWORD = 'correct-horse-1';
const CURRENT = LEGAL_DOCUMENT_VERSIONS;

type InjectResult = { statusCode: number; body: string; headers: Record<string, string | number | string[] | undefined>; json: <T = unknown>() => T };

function cookieOf(res: InjectResult): string {
  const value = res.headers['set-cookie'];
  const first = Array.isArray(value) ? value[0] : value;
  assert.ok(typeof first === 'string' && first.length > 0, 'expected a session cookie');
  return first.split(';')[0]!;
}

const register = (payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/api/auth/register', payload }) as unknown as Promise<InjectResult>;

async function signUp(): Promise<{ cookie: string; id: string; email: string }> {
  const email = `batch-a-${seq()}@example.test`;
  const res = await register({ email, name: 'Batch A', password: PASSWORD, acceptedLegalVersions: CURRENT });
  assert.equal(res.statusCode, 201, res.body);
  return { cookie: cookieOf(res), id: res.json<{ user: { id: string } }>().user.id, email };
}

/** A user + session created directly through the services (legacy account: no consent rows). */
async function legacyUser(): Promise<{ cookie: string; id: string }> {
  const user = await ctx.users.create({ email: `legacy-${seq()}@example.test`, passwordHash: await hashPassword(PASSWORD), name: 'Legacy' });
  const { token } = await ctx.sessions.create(user.id, { ip: '127.0.0.1', userAgent: 'test' });
  return { cookie: `ve_session=${token}`, id: user.id };
}

const consents = (cookie: string) => app.inject({ method: 'GET', url: '/api/users/me/legal-consents', headers: { cookie } }) as unknown as Promise<InjectResult>;
const listRequests = (cookie: string) => app.inject({ method: 'GET', url: '/api/users/me/data-requests', headers: { cookie } }) as unknown as Promise<InjectResult>;
const createRequest = (cookie: string | null, payload: unknown) =>
  app.inject({ method: 'POST', url: '/api/users/me/data-requests', payload: payload as object, headers: cookie ? { cookie } : {} }) as unknown as Promise<InjectResult>;
const cancelRequest = (cookie: string, id: string) =>
  app.inject({ method: 'POST', url: `/api/users/me/data-requests/${id}/cancel`, headers: { cookie } }) as unknown as Promise<InjectResult>;

before(async () => {
  const testDir = path.join(root, '.test');
  mkdirSync(testDir, { recursive: true });
  const dataDir = mkdtempSync(path.join(testDir, 'legal-consent-api-'));
  const db = await startEmbeddedPostgres({ dataDir, port: DB_PORT, user: 'test', password: randomBytes(16).toString('hex'), database: 'veltrixeye_legal_consent_api' });
  pool = createPool({ databaseUrl: db.dbUrl });
  await runMigrations(pool, MIGRATIONS_DIR);
  config = loadConfig({ ...baseEnv, DATABASE_URL: db.dbUrl } as NodeJS.ProcessEnv);
  ctx = createAppContext(pool, config);
  stopDb = async () => {
    await pool.end();
    await db.stop();
    rmSync(dataDir, { recursive: true, force: true });
  };
});

beforeEach(async () => {
  if (app) await app.close();
  app = await buildApp(config, ctx);
  await app.ready();
});

after(async () => {
  await stopDb();
});

describe('registration requires consent to the current legal documents', () => {
  test('without acceptedLegalVersions the registration is refused and no account exists', async () => {
    const email = `no-consent-${seq()}@example.test`;
    const res = await register({ email, password: PASSWORD });
    assert.equal(res.statusCode, 400, res.body);
    const body = res.json<{ error: { code: string; fields?: Record<string, string[]> } }>();
    assert.equal(body.error.code, 'invalid_input');
    assert.ok(body.error.fields && Object.keys(body.error.fields).some((k) => k.startsWith('acceptedLegalVersions')), 'the missing field is named');
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PASSWORD } });
    assert.equal(login.statusCode, 401, 'no account was created');
  });

  test('a stale or hand-made version identifier is refused before any work, with a review-the-documents message', async () => {
    const email = `stale-${seq()}@example.test`;
    const res = await register({
      email,
      password: PASSWORD,
      acceptedLegalVersions: { terms: 'DRAFT-2020-01-01.1', privacy: CURRENT.privacy },
    });
    assert.equal(res.statusCode, 400, res.body);
    const body = res.json<{ error: { code: string; message: string } }>();
    assert.equal(body.error.code, 'invalid_input');
    assert.match(body.error.message, /Terms of Use or Privacy Notice were updated/);
    assert.match(body.error.message, /review the current versions/);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PASSWORD } });
    assert.equal(login.statusCode, 401, 'no account was created');
  });

  test('a malformed version identifier is refused by the schema', async () => {
    const res = await register({ email: `malformed-${seq()}@example.test`, password: PASSWORD, acceptedLegalVersions: { terms: 'ok', privacy: 'x'.repeat(80) } });
    assert.equal(res.statusCode, 400);
  });

  test('unknown fields inside acceptedLegalVersions are refused (strict)', async () => {
    const res = await register({
      email: `strict-${seq()}@example.test`,
      password: PASSWORD,
      acceptedLegalVersions: { ...CURRENT, cookies: CURRENT.terms },
    });
    assert.equal(res.statusCode, 400);
  });

  test('a valid registration records both documents and shows them to the owner only', async () => {
    const alice = await signUp();
    const mine = await consents(alice.cookie);
    assert.equal(mine.statusCode, 200, mine.body);
    const rows = mine.json<{ consents: Array<{ document: string; version: string; acceptedAt: string }> }>().consents;
    assert.deepEqual(
      rows.map((r) => `${r.document}:${r.version}`).sort(),
      [`privacy:${CURRENT.privacy}`, `terms:${CURRENT.terms}`],
    );
    assert.ok(rows.every((r) => Number.isFinite(Date.parse(r.acceptedAt))));

    // Other people see nothing; anonymous callers are rejected.
    assert.equal((await consents('')).statusCode, 401);
    const bob = await signUp();
    const bobs = (await consents(bob.cookie)).json<{ consents: Array<{ document: string }> }>().consents;
    assert.equal(bobs.length, 2, 'Bob sees his own two rows, not a merged list');
    const count = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM legal_document_consents');
    assert.equal(Number(count.rows[0]!.n), 4, 'exactly two rows per registration so far');
  });

  test('a legacy account has an empty consent list and still works', async () => {
    const legacy = await legacyUser();
    const res = await consents(legacy.cookie);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json<{ consents: unknown[] }>().consents, []);
    assert.equal((await app.inject({ method: 'GET', url: '/api/users/me', headers: { cookie: legacy.cookie } })).statusCode, 200);
  });

  test('a profile update never touches the consent record', async () => {
    const user = await signUp();
    type Rows = { consents: Array<{ document: string; version: string; acceptedAt: string }> };
    const before = (await consents(user.cookie)).json<Rows>().consents;
    const renamed = await app.inject({ method: 'PATCH', url: '/api/users/me', payload: { name: 'Renamed Person' }, headers: { cookie: user.cookie } });
    assert.equal(renamed.statusCode, 200, renamed.body);
    const after = (await consents(user.cookie)).json<Rows>().consents;
    assert.deepEqual(after, before, 'identical rows, versions and timestamps');
    await assert.rejects(
      pool.query('UPDATE legal_document_consents SET version = $1 WHERE user_id = $2', ['rewritten', user.id]),
      (err: Error & { code?: string }) => err.code === '55000',
      'and the database itself refuses a rewrite',
    );
  });

  test('the registration audit entry names the accepted versions', async () => {
    const user = await signUp();
    const events = await readAuditEvents(pool, user.id);
    const registered = events.find((e) => e.action === 'auth.registered');
    assert.ok(registered, 'registration is audited');
    assert.deepEqual((registered!.metadata as { legalVersions: unknown }).legalVersions, { ...CURRENT });
  });
});

describe('account data requests', () => {
  test('every endpoint requires a session', async () => {
    assert.equal((await listRequests('')).statusCode, 401);
    assert.equal((await createRequest(null, { kind: 'export' })).statusCode, 401);
    assert.equal((await cancelRequest('', '00000000-0000-4000-8000-000000000000')).statusCode, 401);
  });

  test('the body is validated: a missing or unknown kind is 400', async () => {
    const user = await signUp();
    const missing = await createRequest(user.cookie, {});
    assert.equal(missing.statusCode, 400);
    const unknown = await createRequest(user.cookie, { kind: 'everything' });
    assert.equal(unknown.statusCode, 400);
    const extra = await createRequest(user.cookie, { kind: 'export', userId: 'someone-else' });
    assert.equal(extra.statusCode, 400, 'no caller-supplied identity is accepted');
  });

  test('create → 201 pending; the same kind again → 409; the other kind → 201; list shows both newest first', async () => {
    const user = await signUp();
    const exportRes = await createRequest(user.cookie, { kind: 'export' });
    assert.equal(exportRes.statusCode, 201, exportRes.body);
    const exportReq = exportRes.json<{ request: { id: string; kind: string; status: string; decidedAt: null; completedAt: null; decisionNote: null } }>().request;
    assert.equal(exportReq.kind, 'export');
    assert.equal(exportReq.status, 'pending');
    assert.equal(exportReq.decidedAt, null);

    const again = await createRequest(user.cookie, { kind: 'export' });
    assert.equal(again.statusCode, 409, again.body);
    assert.match(again.json<{ error: { code: string; message: string } }>().error.message, /open data-export request/);

    const deletionRes = await createRequest(user.cookie, { kind: 'deletion' });
    assert.equal(deletionRes.statusCode, 201, deletionRes.body);
    const deletionReq = deletionRes.json<{ request: { id: string; status: string } }>().request;
    assert.equal(deletionReq.status, 'pending');

    const list = await listRequests(user.cookie);
    assert.equal(list.statusCode, 200);
    const ids = list.json<{ requests: Array<{ id: string; kind: string }> }>().requests.map((r) => r.id);
    assert.deepEqual(ids, [deletionReq.id, exportReq.id], 'newest first, both kinds');
  });

  test('the response carries no IP or user agent', async () => {
    const user = await signUp();
    const created = await createRequest(user.cookie, { kind: 'export' }).then((r) => r.json<{ request: Record<string, unknown> }>().request);
    assert.deepEqual(Object.keys(created).sort(), ['completedAt', 'decidedAt', 'decisionNote', 'id', 'kind', 'requestedAt', 'status']);
  });

  test('cancel: own pending → 200 cancelled; again → 409; another user → 404; malformed id → 400', async () => {
    const alice = await signUp();
    const bob = await signUp();
    const alices = (await createRequest(alice.cookie, { kind: 'export' })).json<{ request: { id: string } }>().request;
    const bobs = (await createRequest(bob.cookie, { kind: 'export' })).json<{ request: { id: string } }>().request;

    const cancelled = await cancelRequest(alice.cookie, alices.id);
    assert.equal(cancelled.statusCode, 200, cancelled.body);
    assert.equal(cancelled.json<{ request: { status: string } }>().request.status, 'cancelled');

    const again = await cancelRequest(alice.cookie, alices.id);
    assert.equal(again.statusCode, 409, 'only a pending request can be cancelled');

    const foreign = await cancelRequest(alice.cookie, bobs.id);
    assert.equal(foreign.statusCode, 404, "another user's request does not exist for this user");
    assert.equal((await cancelRequest(bob.cookie, bobs.id)).statusCode, 200, 'the owner can still cancel it');

    const malformed = await cancelRequest(alice.cookie, 'not-a-uuid');
    assert.equal(malformed.statusCode, 400);
  });

  test('after a cancellation the same kind can be requested again', async () => {
    const user = await signUp();
    const first = (await createRequest(user.cookie, { kind: 'deletion' })).json<{ request: { id: string } }>().request;
    assert.equal((await cancelRequest(user.cookie, first.id)).statusCode, 200);
    const second = await createRequest(user.cookie, { kind: 'deletion' });
    assert.equal(second.statusCode, 201, second.body);
  });

  test('each action writes an audit event for the acting user', async () => {
    const user = await signUp();
    const created = (await createRequest(user.cookie, { kind: 'deletion' })).json<{ request: { id: string } }>().request;
    await cancelRequest(user.cookie, created.id);
    const events = await readAuditEvents(pool, user.id);
    const actions = events.map((e) => e.action);
    assert.ok(actions.includes('account.deletion_requested'), 'deletion request is audited');
    assert.ok(actions.includes('account.data_request_cancelled'), 'the withdrawal is audited');
    assert.ok(!actions.includes('account.export_requested'), 'no export was requested');
  });

  test('requesting a deletion deletes nothing', async () => {
    const user = await signUp();
    assert.equal((await createRequest(user.cookie, { kind: 'deletion' })).statusCode, 201);
    const row = await pool.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM users WHERE id = $1', [user.id]);
    assert.equal(row.rows[0]!.deleted_at, null, 'the account is untouched');
    assert.equal((await app.inject({ method: 'GET', url: '/api/users/me', headers: { cookie: user.cookie } })).statusCode, 200, 'the session still works');
  });
});
