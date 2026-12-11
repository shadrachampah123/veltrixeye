/**
 * Batch A — migration 0043: legal consent records and account data requests.
 *
 * Runs against an isolated embedded PostgreSQL with every migration applied
 * (so the migration itself is exercised: tables, check constraints, indexes
 * and both triggers exist and behave as designed).
 *
 * What is pinned here
 *   CONSENT
 *     - `UserService.create()` writes one row per accepted document INSIDE the
 *       registration transaction: the account and its consent rows exist
 *       together or not at all.
 *     - the rows record the exact version identifiers, the IP and the user
 *       agent; `accepted_at` is the database clock.
 *     - an UPDATE is refused by the database (trigger), which is what makes
 *       "cannot be silently overwritten" a property of the schema rather than
 *       of the code paths that happen to exist today. DELETE is NOT refused:
 *       that is pinned explicitly below (direct delete possible for a role
 *       with the privilege; the application has no delete path), together
 *       with the cascade that lets an account erasure remove the rows.
 *     - one row per (user, document, version): a re-acceptance of the SAME
 *       version is a duplicate; a NEW version is a new row.
 *   DATA REQUESTS
 *     - create → pending; a second open request of the same kind → conflict
 *       (race-safe through the partial unique index); a different kind and a
 *       different user are unaffected.
 *     - list is scoped to the user, newest first, bounded.
 *     - cancel: own + pending → cancelled; own + decided → conflict;
 *       foreign id → not found (existence is not revealed).
 *     - the transition trigger: pending → completed is refused, identity
 *       columns are frozen, a cancellation cannot carry a decision note.
 *     - nothing here deletes a user; the service has no such method.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { startEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';
import {
  AccountDataRequestService,
  LegalConsentService,
  UserService,
  createPool,
  runMigrations,
  MIGRATIONS_DIR,
  hashPassword,
} from '../src/index.js';
import { LEGAL_DOCUMENT_VERSIONS } from '@veltrixeye/contracts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DB_PORT = 5631;

let stopDb: () => Promise<void>;
let pool: pg.Pool;
let users: UserService;
let consents: LegalConsentService;
let requests: AccountDataRequestService;
let passwordHash: string;
let counter = 0;

before(async () => {
  const testDir = path.join(REPO_ROOT, '.test');
  mkdirSync(testDir, { recursive: true });
  const dataDir = mkdtempSync(path.join(testDir, 'legal-consents-'));
  const db = await startEmbeddedPostgres({
    dataDir,
    port: DB_PORT,
    user: 'test',
    password: randomBytes(16).toString('hex'),
    database: 'veltrixeye_legal_consents',
  });
  pool = createPool({ databaseUrl: db.dbUrl });
  await runMigrations(pool, MIGRATIONS_DIR);
  users = new UserService(pool);
  consents = new LegalConsentService(pool);
  requests = new AccountDataRequestService(pool);
  passwordHash = await hashPassword('correct-horse-1');
  stopDb = async () => {
    await pool.end();
    await db.stop();
    rmSync(dataDir, { recursive: true, force: true });
  };
});

after(async () => {
  await stopDb();
});

const email = () => `batch-a-${++counter}-${randomBytes(4).toString('hex')}@example.com`;

const ACCEPTED = [
  { document: 'terms' as const, version: LEGAL_DOCUMENT_VERSIONS.terms, ip: '203.0.113.9', userAgent: 'batch-a-core' },
  { document: 'privacy' as const, version: LEGAL_DOCUMENT_VERSIONS.privacy, ip: '203.0.113.9', userAgent: 'batch-a-core' },
];

async function countUsers(emailAddress: string): Promise<number> {
  const res = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM users WHERE email = $1', [emailAddress]);
  return Number(res.rows[0]?.n ?? 0);
}

describe('migration 0043 (legal_consents_and_data_requests)', () => {
  test('is immutable and additive before the operator-authorization migrations', () => {
    const dir = path.join(REPO_ROOT, 'packages', 'core', 'src', 'db', 'migrations');
    const files = readdirSync(dir).filter((file) => /^\d{4}_.*\.sql$/.test(file)).sort();
    assert.equal(files.length, 47);
    assert.equal(files.at(-5), '0043_legal_consents_and_data_requests.sql');
    assert.equal(files.at(-6), '0042_account_email_verification.sql');
    assert.deepEqual(files.slice(-4), ['0044_operator_authorization.sql', '0045_operator_mt5_reconciliation.sql', '0046_mt5_receipt_identity_binding.sql', '0047_operator_reconciliation_receipt_binding.sql']);
    const sql = readFileSync(path.join(dir, '0043_legal_consents_and_data_requests.sql'), 'utf8');
    assert.match(sql, /CREATE TABLE legal_document_consents \(/);
    assert.match(sql, /CREATE TABLE account_data_requests \(/);
    assert.match(sql, /CREATE TRIGGER legal_document_consents_append_only/);
    assert.match(sql, /CREATE TRIGGER account_data_requests_transition_guard/);
    assert.doesNotMatch(
      sql,
      /\bDROP\b|\bTRUNCATE\b|\bALTER TABLE\b|SET NOT NULL|DELETE FROM|UPDATE \w+ SET|INSERT INTO/i,
      'additive only: no existing table, column or row is altered or rewritten',
    );
    // The guard function it relies on must already exist from an earlier migration.
    const guard = files.findIndex((file) => file.startsWith('0007_'));
    assert.ok(guard >= 0 && guard < files.length - 1, 'append_only_guard() is defined before 0043 (0007)');
  });
});

describe('legal consent records (0043)', () => {
  test('registration writes one row per accepted document, atomically with the user', async () => {
    const address = email();
    const user = await users.create({ email: address, passwordHash, name: 'Consenting', legalConsents: ACCEPTED });
    const rows = await consents.listForUser(user.id);
    assert.equal(rows.length, 2, 'both documents are recorded');
    assert.deepEqual(
      rows.map((r) => `${r.document}:${r.version}`).sort(),
      [`privacy:${LEGAL_DOCUMENT_VERSIONS.privacy}`, `terms:${LEGAL_DOCUMENT_VERSIONS.terms}`],
      'the EXACT version identifiers are stored',
    );
    for (const row of rows) {
      const parsed = Date.parse(row.acceptedAt);
      assert.ok(Number.isFinite(parsed), 'acceptedAt is an ISO timestamp');
      assert.ok(Math.abs(Date.now() - parsed) < 60_000, 'acceptedAt is the acceptance time (database clock)');
    }
    const raw = await pool.query<{ ip: string; user_agent: string; source: string }>(
      'SELECT host(ip) AS ip, user_agent, source FROM legal_document_consents WHERE user_id = $1',
      [user.id],
    );
    assert.equal(raw.rows.length, 2);
    for (const row of raw.rows) {
      assert.equal(row.ip, '203.0.113.9', 'the requesting IP is stored for attribution');
      assert.equal(row.user_agent, 'batch-a-core');
      assert.equal(row.source, 'registration');
    }
  });

  test('a registration without consent rows leaves NO account (transaction rollback)', async () => {
    const address = email();
    await assert.rejects(
      users.create({
        email: address,
        passwordHash,
        name: 'Broken',
        // Deliberately invalid: the CHECK constraint refuses the document, and
        // the whole registration must roll back rather than leave an account
        // without a consent record.
        legalConsents: [{ document: 'terms' as const, version: 'not a version!' }],
      }),
    );
    assert.equal(await countUsers(address), 0, 'the user row was rolled back with the failed consent insert');
  });

  test('accounts created before 0043 have no consent rows and keep working', async () => {
    const legacy = await users.create({ email: email(), passwordHash, name: 'Legacy' });
    assert.deepEqual(await consents.listForUser(legacy.id), []);
  });

  test('consent rows can never be updated — the database refuses every UPDATE', async () => {
    const user = await users.create({ email: email(), passwordHash, name: 'Immutable', legalConsents: ACCEPTED });
    await assert.rejects(
      pool.query(`UPDATE legal_document_consents SET version = 'HACKED' WHERE user_id = $1`, [user.id]),
      (err: Error & { code?: string }) => err.code === '55000',
    );
    const rows = await consents.listForUser(user.id);
    assert.ok(rows.every((r) => r.version.startsWith('DRAFT-')), 'the stored versions are untouched');
  });

  test('DELETE is NOT blocked by the database (documented gap): a direct delete succeeds, and the application has no delete path', async () => {
    const user = await users.create({ email: email(), passwordHash, name: 'Deletable', legalConsents: ACCEPTED });
    const deleted = await pool.query('DELETE FROM legal_document_consents WHERE user_id = $1 AND document = $2', [user.id, 'terms']);
    assert.equal(deleted.rowCount, 1, 'a role with DELETE privilege can remove a consent row — the guard covers UPDATE only');
    assert.deepEqual((await consents.listForUser(user.id)).map((r) => r.document), ['privacy']);
    // What keeps rows safe in practice: nothing in the application deletes or edits them.
    assert.equal(typeof (consents as unknown as { delete?: unknown }).delete, 'undefined', 'the read service has no delete method');
    assert.equal(typeof (consents as unknown as { update?: unknown }).update, 'undefined', 'the read service has no update method');
    const sources = [
      ...readdirSync(path.join(REPO_ROOT, 'apps', 'api', 'src')).filter((f) => f.endsWith('.ts')).map((f) => path.join(REPO_ROOT, 'apps', 'api', 'src', f)),
      ...readdirSync(path.join(REPO_ROOT, 'packages', 'core', 'src')).filter((f) => f.endsWith('.ts')).map((f) => path.join(REPO_ROOT, 'packages', 'core', 'src', f)),
      path.join(REPO_ROOT, 'packages', 'core', 'src', 'auth', 'users.ts'),
      path.join(REPO_ROOT, 'packages', 'core', 'src', 'auth', 'legal-consents.ts'),
    ];
    for (const file of sources) {
      const text = readFileSync(file, 'utf8');
      assert.doesNotMatch(text, /DELETE\s+FROM\s+legal_document_consents/i, `${path.relative(REPO_ROOT, file)} has no consent delete path`);
      assert.doesNotMatch(text, /UPDATE\s+legal_document_consents\s+SET/i, `${path.relative(REPO_ROOT, file)} has no consent update path`);
    }
  });

  test('deleting the account removes its consent rows and data requests (ON DELETE CASCADE) — erasure stays possible', async () => {
    const user = await users.create({ email: email(), passwordHash, name: 'Erased', legalConsents: ACCEPTED });
    await requests.create(user.id, { kind: 'export' });
    await pool.query('DELETE FROM users WHERE id = $1', [user.id]);
    const consentsLeft = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM legal_document_consents WHERE user_id = $1', [user.id]);
    const requestsLeft = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM account_data_requests WHERE user_id = $1', [user.id]);
    assert.equal(consentsLeft.rows[0]!.n, '0', 'consent rows are gone with the account');
    assert.equal(requestsLeft.rows[0]!.n, '0', 'data requests are gone with the account');
  });

  test('one row per (user, document, version): the same acceptance twice is a duplicate; a new version is a new row', async () => {
    const user = await users.create({ email: email(), passwordHash, name: 'Versions' });
    await pool.query(
      `INSERT INTO legal_document_consents (user_id, document, version) VALUES ($1, 'terms', $2)`,
      [user.id, LEGAL_DOCUMENT_VERSIONS.terms],
    );
    await assert.rejects(
      pool.query(`INSERT INTO legal_document_consents (user_id, document, version) VALUES ($1, 'terms', $2)`, [
        user.id,
        LEGAL_DOCUMENT_VERSIONS.terms,
      ]),
      (err: Error & { code?: string }) => err.code === '23505',
      'the unique index rejects a second identical acceptance',
    );
    await pool.query(`INSERT INTO legal_document_consents (user_id, document, version, source) VALUES ($1, 'terms', $2, 'reconsent')`, [
      user.id,
      '2099-01-01',
    ]);
    const rows = await consents.listForUser(user.id);
    assert.deepEqual(rows.map((r) => r.version).sort(), ['2099-01-01', LEGAL_DOCUMENT_VERSIONS.terms].sort());
  });

  test('the stored version shape is pinned by the database', async () => {
    const user = await users.create({ email: email(), passwordHash, name: 'Shape' });
    await assert.rejects(
      pool.query(`INSERT INTO legal_document_consents (user_id, document, version) VALUES ($1, 'terms', $2)`, [user.id, '']),
      (err: Error & { code?: string }) => err.code === '23514',
    );
    await assert.rejects(
      pool.query(`INSERT INTO legal_document_consents (user_id, document, version) VALUES ($1, 'cookies', $2)`, [
        user.id,
        LEGAL_DOCUMENT_VERSIONS.terms,
      ]),
      (err: Error & { code?: string }) => err.code === '23514',
      'only the two consent documents are accepted',
    );
  });
});

describe('account data requests (0043)', () => {
  test('create → pending; the same kind again is a conflict; another kind and another user are not', async () => {
    const alice = await users.create({ email: email(), passwordHash, name: 'Alice' });
    const bob = await users.create({ email: email(), passwordHash, name: 'Bob' });

    const first = await requests.create(alice.id, { kind: 'export' }, { ip: '198.51.100.7', userAgent: 'batch-a' });
    assert.equal(first.status, 'pending');
    assert.equal(first.kind, 'export');
    assert.equal(first.decidedAt, null);
    assert.equal(first.decisionNote, null);
    assert.equal(first.completedAt, null);
    assert.ok(Math.abs(Date.now() - Date.parse(first.requestedAt)) < 60_000);

    await assert.rejects(
      requests.create(alice.id, { kind: 'export' }),
      (err: Error & { code?: string }) => err.code === 'conflict',
      'a second open export request for the same user is refused',
    );
    const deletion = await requests.create(alice.id, { kind: 'deletion' });
    assert.equal(deletion.status, 'pending', 'the other kind is independent');
    const bobs = await requests.create(bob.id, { kind: 'export' });
    assert.equal(bobs.status, 'pending', "another user's request is unaffected");
  });

  test('the open-request rule is enforced by the database (race-safe)', async () => {
    const user = await users.create({ email: email(), passwordHash, name: 'Race' });
    await pool.query(`INSERT INTO account_data_requests (user_id, kind) VALUES ($1, 'export')`, [user.id]);
    await assert.rejects(
      pool.query(`INSERT INTO account_data_requests (user_id, kind) VALUES ($1, 'export')`, [user.id]),
      (err: Error & { code?: string }) => err.code === '23505',
      'two concurrent inserts cannot both create an open request',
    );
    // A decided request no longer occupies the slot.
    await pool.query(`UPDATE account_data_requests SET status = 'rejected', decided_at = now(), decision_note = 'done' WHERE user_id = $1`, [user.id]);
    await pool.query(`INSERT INTO account_data_requests (user_id, kind) VALUES ($1, 'export')`, [user.id]);
  });

  test('list is scoped to the requesting user, newest first, and bounded', async () => {
    const alice = await users.create({ email: email(), passwordHash, name: 'Lister' });
    const bob = await users.create({ email: email(), passwordHash, name: 'Other' });
    const first = await requests.create(alice.id, { kind: 'export' });
    await requests.create(bob.id, { kind: 'deletion' });
    const second = await requests.create(alice.id, { kind: 'deletion' });
    const list = await requests.listForUser(alice.id);
    assert.deepEqual(list.map((r) => r.id), [second.id, first.id], "Alice's two requests, newest first, and nothing of Bob's");
  });

  test('cancel: own pending → cancelled; own decided → conflict; foreign → not found', async () => {
    const alice = await users.create({ email: email(), passwordHash, name: 'Canceller' });
    const bob = await users.create({ email: email(), passwordHash, name: 'Bystander' });
    const open = await requests.create(alice.id, { kind: 'export' });
    const bobs = await requests.create(bob.id, { kind: 'export' });

    const cancelled = await requests.cancel(alice.id, open.id);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.decidedAt, null, 'a withdrawal is not a decision');

    await assert.rejects(
      requests.cancel(alice.id, open.id),
      (err: Error & { code?: string }) => err.code === 'conflict',
      'an already-cancelled request cannot be cancelled again',
    );
    await assert.rejects(
      requests.cancel(alice.id, bobs.id),
      (err: Error & { code?: string }) => err.code === 'not_found',
      "another user's request does not exist for this user",
    );
    await assert.rejects(
      requests.cancel(alice.id, '00000000-0000-4000-8000-000000000000'),
      (err: Error & { code?: string }) => err.code === 'not_found',
    );
  });

  test('a cancelled request frees the slot: a new request of the same kind is accepted', async () => {
    const user = await users.create({ email: email(), passwordHash, name: 'Again' });
    const first = await requests.create(user.id, { kind: 'deletion' });
    await requests.cancel(user.id, first.id);
    const second = await requests.create(user.id, { kind: 'deletion' });
    assert.equal(second.status, 'pending');
    assert.notEqual(second.id, first.id);
  });

  test('the transition trigger permits only the documented moves and freezes identity columns', async () => {
    const user = await users.create({ email: email(), passwordHash, name: 'Guarded' });

    const illegal = await pool.query(
      `INSERT INTO account_data_requests (user_id, kind) VALUES ($1, 'export') RETURNING id`,
      [user.id],
    );
    const id = illegal.rows[0]!.id as string;
    await assert.rejects(
      pool.query(`UPDATE account_data_requests SET status = 'completed', decided_at = now(), completed_at = now() WHERE id = $1`, [id]),
      (err: Error & { code?: string }) => err.code === '55000',
      'pending → completed skips the operator decision and is refused',
    );
    await assert.rejects(
      pool.query(`UPDATE account_data_requests SET user_agent = 'rewritten' WHERE id = $1`, [id]),
      (err: Error & { code?: string }) => err.code === '55000',
      'identity columns are immutable',
    );
    await assert.rejects(
      pool.query(`UPDATE account_data_requests SET status = 'cancelled', decision_note = 'nope' WHERE id = $1`, [id]),
      (err: Error & { code?: string }) => err.code === '55000',
      'a cancellation carries no decision note',
    );
    const approved = await pool.query(`UPDATE account_data_requests SET status = 'approved', decided_at = now() WHERE id = $1 RETURNING status`, [id]);
    assert.equal(approved.rows[0]!.status, 'approved', 'pending → approved is the operator move');
    const completed = await pool.query(
      `UPDATE account_data_requests SET status = 'completed', completed_at = now() WHERE id = $1 RETURNING status`,
      [id],
    );
    assert.equal(completed.rows[0]!.status, 'completed');
    await assert.rejects(
      pool.query(`UPDATE account_data_requests SET status = 'cancelled' WHERE id = $1`, [id]),
      (err: Error & { code?: string }) => err.code === '55000',
      'a completed request is final',
    );
  });

  test('a rejection must carry a reason and a decision time', async () => {
    const user = await users.create({ email: email(), passwordHash, name: 'Rejectable' });
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO account_data_requests (user_id, kind) VALUES ($1, 'export') RETURNING id`,
      [user.id],
    );
    const id = rows[0]!.id;
    await assert.rejects(
      pool.query(`UPDATE account_data_requests SET status = 'rejected', decided_at = now() WHERE id = $1`, [id]),
      (err: Error & { code?: string }) => err.code === '23514',
      'rejected without a note is refused by the CHECK',
    );
    const rejected = await pool.query<{ decision_note: string }>(
      `UPDATE account_data_requests SET status = 'rejected', decided_at = now(), decision_note = 'Could not verify ownership' WHERE id = $1 RETURNING decision_note`,
      [id],
    );
    assert.equal(rejected.rows[0]!.decision_note, 'Could not verify ownership');
    const shown = (await requests.listForUser(user.id))[0]!;
    assert.equal(shown.status, 'rejected');
    assert.equal(shown.decisionNote, 'Could not verify ownership', 'the reason is shown to the person');
  });

  test('no personal data beyond the request itself is returned; the IP stays server-side', async () => {
    const user = await users.create({ email: email(), passwordHash, name: 'Private' });
    const created = await requests.create(user.id, { kind: 'export' }, { ip: '198.51.100.7', userAgent: 'batch-a' });
    assert.deepEqual(Object.keys(created).sort(), [
      'completedAt',
      'decidedAt',
      'decisionNote',
      'id',
      'kind',
      'requestedAt',
      'status',
    ]);
    const stored = await pool.query<{ ip: string }>('SELECT host(requested_ip) AS ip FROM account_data_requests WHERE id = $1', [
      created.id,
    ]);
    assert.equal(stored.rows[0]!.ip, '198.51.100.7', 'the IP is stored for audit, not returned');
  });
});
