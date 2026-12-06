import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { startEmbeddedPostgres, stopEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';
import { createPool } from '../src/db/pool.js';
import { runMigrations, MIGRATIONS_DIR, UserService, SessionService, AccountTokenService, hashPassword } from '../src/index.js';

// ---------------------------------------------------------------------------
// Password change must replace the hash, revoke every session AND revoke every
// outstanding password-reset link ATOMICALLY (Batch 2 review finding: a reset
// link requested before the change used to survive it and could then be used
// to take the account over). Before this method existed the route ran the
// writes separately, so a crash between them left other devices signed in.
// ---------------------------------------------------------------------------

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DB_PORT = 5551; // unique across the suite
const DB_USER = 'test';
const DB_NAME = 'veltrixeye_test_users_password_change';

describe('UserService.replacePasswordAndRevokeSessions — transaction wiring', () => {
  function fakePool(failOn: RegExp | null = null) {
    const log: string[] = [];
    const client = {
      query: async (text: string) => {
        const sql = text.replace(/\s+/g, ' ').trim();
        log.push(sql);
        if (failOn && failOn.test(sql)) throw new Error('injected failure');
        return { rowCount: 1, rows: [] };
      },
      release: () => log.push('RELEASE'),
    };
    return { log, pool: { connect: async () => client } as unknown as pg.Pool };
  }

  test('happy path: BEGIN → UPDATE users → UPDATE sessions → UPDATE account_tokens → COMMIT on one client, then release', async () => {
    const { log, pool } = fakePool();
    await new UserService(pool).replacePasswordAndRevokeSessions('user-1', 'new-hash');
    assert.deepEqual(log, [
      'BEGIN',
      'UPDATE users SET password_hash = $2 WHERE id = $1 AND deleted_at IS NULL',
      'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
      "UPDATE account_tokens SET revoked_at = now() WHERE user_id = $1 AND purpose = 'password_reset' AND consumed_at IS NULL AND revoked_at IS NULL",
      'COMMIT',
      'RELEASE',
    ]);
  });

  test('a failure while revoking sessions rolls back and rethrows — the hash write is NOT committed', async () => {
    const { log, pool } = fakePool(/UPDATE sessions/);
    await assert.rejects(
      () => new UserService(pool).replacePasswordAndRevokeSessions('user-1', 'new-hash'),
      /injected failure/,
    );
    assert.ok(!log.includes('COMMIT'), 'no COMMIT after a failed statement');
    assert.equal(log.filter((l) => l === 'ROLLBACK').length, 1, 'exactly one ROLLBACK');
    assert.ok(log.indexOf('ROLLBACK') > log.indexOf('UPDATE users'), 'rollback follows the hash write');
    assert.equal(log.at(-1), 'RELEASE', 'the client is always released');
  });

  test('a failure while writing the hash rolls back before any session is touched', async () => {
    const { log, pool } = fakePool(/UPDATE users/);
    await assert.rejects(() => new UserService(pool).replacePasswordAndRevokeSessions('user-1', 'new-hash'));
    assert.ok(!log.some((l) => l.startsWith('UPDATE sessions')), 'sessions untouched');
    assert.equal(log.filter((l) => l === 'ROLLBACK').length, 1);
    assert.equal(log.at(-1), 'RELEASE');
  });

  test('a failure while revoking the reset links rolls back everything — the hash and the sessions are NOT committed', async () => {
    const { log, pool } = fakePool(/UPDATE account_tokens/);
    const users = new UserService(pool);
    await assert.rejects(() => users.replacePasswordAndRevokeSessions('u1', 'new-hash'), /injected failure/);
    assert.ok(!log.includes('COMMIT'), 'no COMMIT after a failed statement');
    assert.equal(log.filter((l) => l === 'ROLLBACK').length, 1, 'exactly one ROLLBACK');
    assert.ok(log.indexOf('ROLLBACK') > log.indexOf('UPDATE sessions'), 'rollback follows the session write');
    assert.equal(log.at(-1), 'RELEASE', 'the client is always released');
  });

  test('unknown user → not found, rolled back, no session write', async () => {
    const log: string[] = [];
    const client = {
      query: async (text: string) => {
        const sql = text.replace(/\s+/g, ' ').trim();
        log.push(sql);
        return { rowCount: sql.startsWith('UPDATE users') ? 0 : 1, rows: [] };
      },
      release: () => log.push('RELEASE'),
    };
    const pool = { connect: async () => client } as unknown as pg.Pool;
    await assert.rejects(
      () => new UserService(pool).replacePasswordAndRevokeSessions('missing', 'new-hash'),
      (err: unknown) => (err as { code?: string }).code === 'not_found',
    );
    assert.ok(!log.some((l) => l.startsWith('UPDATE sessions')));
    assert.equal(log.filter((l) => l === 'ROLLBACK').length, 1);
  });
});

describe('UserService.replacePasswordAndRevokeSessions — real effects (embedded PostgreSQL)', () => {
  let stopDb: (() => Promise<void>) | undefined;
  let pool: pg.Pool | undefined;

  before(async () => {
    const dataDir = path.join(REPO_ROOT, '.test', 'pg-users-password-change');
    rmSync(dataDir, { recursive: true, force: true });
    const db = await startEmbeddedPostgres({ dataDir, port: DB_PORT, user: DB_USER, password: 'test', database: DB_NAME });
    stopDb = () => stopEmbeddedPostgres(db);
    pool = createPool({ databaseUrl: db.dbUrl });
    await runMigrations(pool, MIGRATIONS_DIR);
  }, { timeout: 180_000 });

  after(async () => {
    await pool?.end();
    await stopDb?.();
  });

  test('after the call the hash is replaced and EVERY session is revoked — on the same commit', async () => {
    assert.ok(pool);
    const users = new UserService(pool);
    const sessions = new SessionService(pool);
    const user = await users.create({ email: 'atomic@example.com', passwordHash: 'old-hash', name: 'Atomic' });

    const created = await Promise.all([
      sessions.create(user.id, { ip: '127.0.0.1', userAgent: 'device-a' }),
      sessions.create(user.id, { ip: '127.0.0.1', userAgent: 'device-b' }),
      sessions.create(user.id, { ip: '127.0.0.1', userAgent: 'device-c' }),
    ]);
    assert.equal((await sessions.listForUser(user.id, created[0]!.token)).length, 3);

    await users.replacePasswordAndRevokeSessions(user.id, 'new-hash');

    const row = await users.findById(user.id);
    assert.equal(row?.password_hash, 'new-hash', 'hash replaced');
    const stillActive = await pool!.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL',
      [user.id],
    );
    assert.equal(stillActive.rows[0]?.n, '0', 'no session survives the password change');
    for (const s of created) assert.equal(await sessions.findByToken(s.token), null, 'every token is now invalid');
  });

  test('a password change revokes every outstanding password-reset link; the link can no longer reset the password', async () => {
    assert.ok(pool);
    const users = new UserService(pool);
    const tokens = new AccountTokenService(pool);
    const passwordHash = await hashPassword('correct-horse-1');
    const user = await users.create({ email: 'stale-link@example.com', passwordHash, name: 'Stale' });
    const issued = await tokens.issue({ userId: user.id, purpose: 'password_reset', recipient: user.email });
    assert.equal(issued.issued, true);
    assert.ok(issued.token);
    assert.equal(await tokens.isValid(issued.token, 'password_reset'), true, 'the link is live before the change');

    await users.replacePasswordAndRevokeSessions(user.id, 'changed-hash');

    assert.equal(await tokens.isValid(issued.token, 'password_reset'), false, 'the link is dead after the change');
    assert.equal(await tokens.consumePasswordReset(issued.token, 'attacker-hash'), null, 'presenting it resets nothing');
    const row = await users.findById(user.id);
    assert.equal(row?.password_hash, 'changed-hash', 'the hash written by the password change is untouched');
    const live = await pool!.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM account_tokens WHERE user_id = $1 AND purpose = 'password_reset' AND consumed_at IS NULL AND revoked_at IS NULL`,
      [user.id],
    );
    assert.equal(live.rows[0]?.n, '0');
    const revoked = await pool!.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM account_tokens WHERE user_id = $1 AND purpose = 'password_reset' AND revoked_at IS NOT NULL`,
      [user.id],
    );
    assert.equal(revoked.rows[0]?.n, '1', 'the row is marked revoked (kept for audit, not deleted)');
  });

  test('a password change leaves verification links alone', async () => {
    assert.ok(pool);
    const users = new UserService(pool);
    const tokens = new AccountTokenService(pool);
    const user = await users.create({ email: 'verify-kept@example.com', passwordHash: 'h', name: 'Verify' });
    const issued = await tokens.issue({ userId: user.id, purpose: 'email_verification', recipient: user.email });
    assert.equal(issued.issued, true);
    await users.replacePasswordAndRevokeSessions(user.id, 'h2');
    assert.equal(await tokens.isValid(issued.token, 'email_verification'), true, 'verification links are unrelated to the password');
  });

  test('an unknown user id changes nothing', async () => {
    assert.ok(pool);
    const users = new UserService(pool);
    const before = await pool!.query<{ n: string }>('SELECT count(*)::text AS n FROM sessions');
    await assert.rejects(() => users.replacePasswordAndRevokeSessions('00000000-0000-4000-8000-000000000000', 'x'));
    const after = await pool!.query<{ n: string }>('SELECT count(*)::text AS n FROM sessions');
    assert.equal(after.rows[0]?.n, before.rows[0]?.n);
  });
});
