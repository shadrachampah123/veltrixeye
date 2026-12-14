/**
 * Batch 2 — account tokens (password reset + e-mail verification) against a
 * real PostgreSQL with the full migration set.
 *
 * Pins the security properties the feature rests on:
 *  - migration 0042 is ADDITIVE (nullable column +
 *    new table + indexes; nothing existing is dropped, altered or rewritten);
 *  - only the SHA-256 digest of a token is stored — the raw token never
 *    touches the database;
 *  - tokens are 256-bit CSPRNG, URL-safe, and distinct across many draws;
 *  - TTLs are 30 min (reset) / 24 h (verification) and expiry is enforced;
 *  - issuance is single-use-superseding: a new link revokes the previous one;
 *  - the per-account throttle (60 s cooldown, 5 per hour) holds even for
 *    concurrent issuance (advisory-lock serialisation); the lock is taken
 *    NON-BLOCKING, so a burst for one account never pins the pool (review
 *    finding: a loser used to wait, holding a connection, for the winner);
 *  - a password reset is ONE transaction: token consumed, password replaced,
 *    every session revoked, every other reset link revoked — and of many
 *    concurrent presenters of the same link exactly one wins;
 *  - e-mail verification is bound to the address the link was mailed to,
 *    idempotent on replay, and race-free;
 *  - expired rows are cleaned up without touching live ones.
 *
 * No network is involved.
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
  AccountTokenService,
  generateAccountToken,
  hashAccountToken,
  hashPassword,
  verifyPassword,
  UserService,
  createPool,
  runMigrations,
  MIGRATIONS_DIR,
  PASSWORD_RESET_TTL_MS,
  EMAIL_VERIFICATION_TTL_MS,
  ACCOUNT_TOKEN_RESEND_COOLDOWN_MS,
  ACCOUNT_TOKEN_MAX_PER_HOUR,
  ACCOUNT_TOKEN_RETENTION_MS,
} from '../src/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DB_PORT = 5620;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let stopDb: () => Promise<void>;
let pool: pg.Pool;
let dbUrl: string;

before(async () => {
  const testDir = path.join(REPO_ROOT, '.test');
  mkdirSync(testDir, { recursive: true });
  const dataDir = mkdtempSync(path.join(testDir, 'account-tokens-'));
  const db = await startEmbeddedPostgres({
    dataDir,
    port: DB_PORT,
    user: 'test',
    password: randomBytes(16).toString('hex'),
    database: 'veltrixeye_account_tokens',
  });
  dbUrl = db.dbUrl;
  pool = createPool({ databaseUrl: db.dbUrl });
  await runMigrations(pool, MIGRATIONS_DIR);
  stopDb = async () => {
    await pool.end();
    await db.stop();
    rmSync(dataDir, { recursive: true, force: true });
  };
});

after(async () => {
  await stopDb();
});

async function createUser(email: string, password = 'correct-horse-1'): Promise<{ id: string; email: string; passwordHash: string }> {
  const users = new UserService(pool);
  const passwordHash = await hashPassword(password);
  const user = await users.create({ email, passwordHash, name: 'Token Test' });
  return { id: user.id, email, passwordHash };
}

async function passwordHashOf(userId: string): Promise<string> {
  const res = await pool.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [userId]);
  return res.rows[0]!.password_hash;
}

async function liveTokens(userId: string, purpose: string): Promise<string[]> {
  const res = await pool.query<{ token_hash: string }>(
    `SELECT token_hash FROM account_tokens
      WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > now()`,
    [userId, purpose],
  );
  return res.rows.map((row) => row.token_hash);
}

describe('migration 0042 (account_email_verification)', () => {
  test('is additive (0042 is no longer the newest file: Batch A added 0043 after it)', () => {
    const dir = path.join(REPO_ROOT, 'packages', 'core', 'src', 'db', 'migrations');
    const files = readdirSync(dir).filter((file) => /^\d{4}_.*\.sql$/.test(file)).sort();
    assert.equal(files.at(-1), '0047_operator_reconciliation_receipt_binding.sql');
    assert.equal(files.length, 47);
    // The assertions below are about 0042 itself, so read that file by name.
    const sql = readFileSync(path.join(dir, '0042_account_email_verification.sql'), 'utf8');
    assert.match(sql, /ALTER TABLE users ADD COLUMN email_verified_at timestamptz;/);
    assert.match(sql, /CREATE TABLE account_tokens \(/);
    assert.match(sql, /REFERENCES users \(id\) ON DELETE CASCADE/);
    assert.match(sql, /CHECK \(purpose IN \('password_reset', 'email_verification'\)\)/);
    assert.doesNotMatch(
      sql,
      /\bDROP\b|\bTRUNCATE\b|SET NOT NULL|SET DEFAULT|DELETE FROM users|UPDATE users|ALTER COLUMN/i,
      'additive only: nothing dropped, no existing column altered, no user data rewritten',
    );
  });

  test('users.email_verified_at is NULL for every existing-shape row and account_tokens enforces its CHECKs', async () => {
    const user = await createUser(`schema-${randomBytes(4).toString('hex')}@example.com`);
    const col = await pool.query<{ is_nullable: string; data_type: string }>(
      `SELECT is_nullable, data_type FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'email_verified_at'`,
    );
    assert.equal(col.rows[0]!.is_nullable, 'YES');
    assert.equal(col.rows[0]!.data_type, 'timestamp with time zone');
    const stored = await pool.query<{ email_verified_at: Date | null }>('SELECT email_verified_at FROM users WHERE id = $1', [user.id]);
    assert.equal(stored.rows[0]!.email_verified_at, null, 'existing users start unverified and are NOT locked out (no NOT NULL, no gate)');

    const hash = 'a'.repeat(64);
    await assert.rejects(
      pool.query(`INSERT INTO account_tokens (user_id, purpose, token_hash, recipient, expires_at) VALUES ($1, 'magic_link', $2, 'x@y.z', now() + interval '1 hour')`, [user.id, hash]),
      /check constraint/i,
      'purpose is constrained to password_reset | email_verification',
    );
    await assert.rejects(
      pool.query(`INSERT INTO account_tokens (user_id, purpose, token_hash, recipient, expires_at) VALUES ($1, 'password_reset', $2, 'x@y.z', now() + interval '1 hour')`, [user.id, 'short']),
      /check constraint/i,
      'a stored digest must be exactly 64 hex characters',
    );
    await assert.rejects(
      pool.query(`INSERT INTO account_tokens (user_id, purpose, token_hash, recipient, expires_at) VALUES ($1, 'password_reset', $2, 'Mixed@Case.example', now() + interval '1 hour')`, [user.id, hash]),
      /check constraint/i,
      'recipient must be lower-cased',
    );
    await assert.rejects(
      pool.query(`INSERT INTO account_tokens (user_id, purpose, token_hash, recipient, expires_at) VALUES ($1, 'password_reset', $2, 'x@y.z', now() - interval '1 hour')`, [user.id, hash]),
      /check constraint/i,
      'expires_at must be after created_at',
    );
    await assert.rejects(
      pool.query(`INSERT INTO account_tokens (user_id, purpose, token_hash, recipient, expires_at) VALUES ($1, 'password_reset', $2, 'x@y.z', now() + interval '1 hour')`, [randomBytes(16).toString('hex'), hash]),
      /foreign key/i,
      'user_id is a real FK',
    );

    const indexes = await pool.query<{ indexname: string }>(`SELECT indexname FROM pg_indexes WHERE tablename = 'account_tokens' ORDER BY indexname`);
    assert.deepEqual(
      indexes.rows.map((row) => row.indexname),
      ['account_tokens_expires_idx', 'account_tokens_pkey', 'account_tokens_token_hash_unique', 'account_tokens_user_purpose_recent_idx'],
    );
  });

  test('a used token can never be inserted twice: the digest is globally unique', async () => {
    const user = await createUser(`unique-${randomBytes(4).toString('hex')}@example.com`);
    const hash = hashAccountToken(generateAccountToken());
    await pool.query(`INSERT INTO account_tokens (user_id, purpose, token_hash, recipient, expires_at) VALUES ($1, 'email_verification', $2, $3, now() + interval '1 hour')`, [user.id, hash, user.email]);
    await assert.rejects(
      pool.query(`INSERT INTO account_tokens (user_id, purpose, token_hash, recipient, expires_at) VALUES ($1, 'email_verification', $2, $3, now() + interval '1 hour')`, [user.id, hash, user.email]),
      /duplicate key/i,
    );
  });
});

describe('token construction', () => {
  test('tokens are 43-char base64url (256 bits) and distinct across many draws', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2_000; i += 1) {
      const token = generateAccountToken();
      assert.match(token, /^[A-Za-z0-9_-]{43}$/);
      seen.add(token);
    }
    assert.equal(seen.size, 2_000);
    const decoded = Buffer.from(generateAccountToken(), 'base64url');
    assert.equal(decoded.length, 32);
  });

  test('the digest is 64 hex chars, deterministic, and unlike the token', () => {
    const token = generateAccountToken();
    const digest = hashAccountToken(token);
    assert.match(digest, /^[0-9a-f]{64}$/);
    assert.equal(hashAccountToken(token), digest);
    assert.notEqual(hashAccountToken(generateAccountToken()), digest);
    assert.ok(!digest.includes(token));
  });
});

describe('AccountTokenService.issue', () => {
  test('stores ONLY the digest, with the right TTL, and superseding revokes the previous link', async () => {
    const service = new AccountTokenService(pool);
    const user = await createUser(`issue-${randomBytes(4).toString('hex')}@example.com`);
    const before = Date.now();
    const first = await service.issue({ userId: user.id, purpose: 'password_reset', recipient: user.email, ip: '203.0.113.9' });
    assert.equal(first.issued, true);
    if (!first.issued) return;
    assert.equal(first.superseded, 0);
    assert.ok(Math.abs(first.expiresAt.getTime() - before - PASSWORD_RESET_TTL_MS) < 5_000, 'reset TTL is 30 minutes');
    assert.equal(ACCOUNT_TOKEN_RESEND_COOLDOWN_MS, 60_000);
    assert.equal(EMAIL_VERIFICATION_TTL_MS, 24 * HOUR);

    const rows = await pool.query<{ token_hash: string; recipient: string; requested_ip: string; purpose: string }>(
      'SELECT token_hash, recipient, requested_ip, purpose FROM account_tokens WHERE user_id = $1',
      [user.id],
    );
    assert.equal(rows.rows.length, 1);
    assert.equal(rows.rows[0]!.token_hash, hashAccountToken(first.token), 'digest stored');
    assert.equal(rows.rows[0]!.recipient, user.email);
    assert.equal(rows.rows[0]!.requested_ip, '203.0.113.9');
    const raw = JSON.stringify(rows.rows);
    assert.ok(!raw.includes(first.token), 'raw token never persisted');

    assert.equal(await service.isValid(first.token, 'password_reset'), true);
    assert.equal(await service.isValid(first.token, 'email_verification'), false, 'a token is bound to its purpose');

    // Wait out the cooldown with a service whose clock is 61 s ahead.
    const later = new AccountTokenService(pool, { now: () => new Date(Date.now() + ACCOUNT_TOKEN_RESEND_COOLDOWN_MS + 1_000) });
    const second = await later.issue({ userId: user.id, purpose: 'password_reset', recipient: user.email });
    assert.equal(second.issued, true);
    if (!second.issued) return;
    assert.equal(second.superseded, 1);
    assert.notEqual(second.token, first.token);
    assert.equal(await service.isValid(first.token, 'password_reset'), false, 'the previous link is dead');
    assert.equal(await service.isValid(second.token, 'password_reset'), true);
    assert.deepEqual(await liveTokens(user.id, 'password_reset'), [hashAccountToken(second.token)], 'exactly one live link');
  });

  test('per-account cooldown (60 s) and hourly cap (5) refuse without minting', async () => {
    let clock = Date.now();
    const service = new AccountTokenService(pool, { now: () => new Date(clock) });
    const user = await createUser(`throttle-${randomBytes(4).toString('hex')}@example.com`);
    assert.equal(ACCOUNT_TOKEN_MAX_PER_HOUR, 5);

    const first = await service.issue({ userId: user.id, purpose: 'email_verification', recipient: user.email });
    assert.equal(first.issued, true);
    const immediate = await service.issue({ userId: user.id, purpose: 'email_verification', recipient: user.email });
    assert.deepEqual(
      { issued: immediate.issued, reason: immediate.issued ? null : immediate.reason },
      { issued: false, reason: 'cooldown' },
    );
    if (!immediate.issued) assert.ok(immediate.retryAfterMs > 0 && immediate.retryAfterMs <= ACCOUNT_TOKEN_RESEND_COOLDOWN_MS);

    for (let i = 0; i < ACCOUNT_TOKEN_MAX_PER_HOUR - 1; i += 1) {
      clock += ACCOUNT_TOKEN_RESEND_COOLDOWN_MS + 1_000;
      const next = await service.issue({ userId: user.id, purpose: 'email_verification', recipient: user.email });
      assert.equal(next.issued, true, `issue ${i + 2} within the hour is allowed`);
    }
    clock += ACCOUNT_TOKEN_RESEND_COOLDOWN_MS + 1_000;
    const sixth = await service.issue({ userId: user.id, purpose: 'email_verification', recipient: user.email });
    assert.deepEqual(
      { issued: sixth.issued, reason: sixth.issued ? null : sixth.reason },
      { issued: false, reason: 'rate_limited' },
      'the sixth link inside one hour is refused even past the cooldown',
    );
    if (!sixth.issued) assert.ok(sixth.retryAfterMs > 0 && sixth.retryAfterMs <= HOUR);
    const rows = await pool.query('SELECT count(*)::int AS n FROM account_tokens WHERE user_id = $1', [user.id]);
    assert.equal(rows.rows[0]!.n, ACCOUNT_TOKEN_MAX_PER_HOUR, 'a refused issue mints nothing');

    // The other purpose is throttled independently.
    const reset = await service.issue({ userId: user.id, purpose: 'password_reset', recipient: user.email });
    assert.equal(reset.issued, true);

    // Past the rolling hour the cap releases.
    clock += HOUR + MINUTE;
    const afterHour = await service.issue({ userId: user.id, purpose: 'email_verification', recipient: user.email });
    assert.equal(afterHour.issued, true);
  });

  test('concurrent issuance for one account mints exactly one live link', async () => {
    const service = new AccountTokenService(pool);
    const user = await createUser(`race-issue-${randomBytes(4).toString('hex')}@example.com`);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => service.issue({ userId: user.id, purpose: 'password_reset', recipient: user.email })),
    );
    assert.equal(results.filter((r) => r.issued).length, 1, 'the cooldown + advisory lock admit one request');
    assert.equal((await liveTokens(user.id, 'password_reset')).length, 1);
  });

  test('the issuance lock is NON-BLOCKING: a request arriving while another holds it is refused as cooldown at once, not parked on a connection', async () => {
    // A dedicated 2-connection pool so the scenario is fully deterministic:
    // one connection holds the per-account lock inside an open transaction.
    const small = createPool({ databaseUrl: dbUrl, max: 2 });
    try {
      const service = new AccountTokenService(small);
      const user = await createUser(`lock-holder-${randomBytes(4).toString('hex')}@example.com`);
      const holder = await small.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`account-token:password_reset:${user.id}`]);

        const t0 = Date.now();
        const refused = await service.issue({ userId: user.id, purpose: 'password_reset', recipient: user.email });
        const elapsed = Date.now() - t0;
        assert.deepEqual(refused, { issued: false, reason: 'cooldown', retryAfterMs: ACCOUNT_TOKEN_RESEND_COOLDOWN_MS });
        assert.ok(elapsed < 2_000, `the loser does not wait for the lock holder: answered in ${elapsed} ms`);
        assert.equal(small.totalCount, 2, 'the second connection is back in the pool, not parked');
        assert.equal(small.waitingCount, 0);
        assert.equal((await liveTokens(user.id, 'password_reset')).length, 0, 'nothing was minted behind the lock');
      } finally {
        await holder.query('ROLLBACK').catch(() => {});
        holder.release();
      }
      // Once the holder is gone, issuance works normally.
      const minted = await service.issue({ userId: user.id, purpose: 'password_reset', recipient: user.email });
      assert.equal(minted.issued, true);
      assert.equal((await liveTokens(user.id, 'password_reset')).length, 1);
    } finally {
      await small.end();
    }
  });

  test('a burst of concurrent requests for one account neither rejects nor exhausts the pool (one connection per request is never pinned)', async () => {
    // 12 simultaneous requests on a 3-connection pool: with a blocking lock the
    // losers would each sit on a connection waiting for the winner and the
    // pool would be pinned for the whole burst.
    const small = createPool({ databaseUrl: dbUrl, max: 3 });
    try {
      const service = new AccountTokenService(small);
      const user = await createUser(`burst-${randomBytes(4).toString('hex')}@example.com`);
      const settled = await Promise.allSettled(
        Array.from({ length: 12 }, () => service.issue({ userId: user.id, purpose: 'password_reset', recipient: user.email })),
      );
      assert.equal(settled.filter((r) => r.status === 'rejected').length, 0, 'no request fails — losers are refused, not errored');
      const results = settled.map((r) => (r.status === 'fulfilled' ? r.value : null));
      assert.equal(results.filter((r) => r?.issued).length, 1, 'exactly one link');
      assert.equal(results.filter((r) => r && !r.issued && r.reason === 'cooldown').length, 11, 'every other request is a cooldown refusal');
      assert.equal((await liveTokens(user.id, 'password_reset')).length, 1);
      assert.ok(small.waitingCount === 0, 'nothing is queued on the pool afterwards');
    } finally {
      await small.end();
    }
  });
});

describe('AccountTokenService.consumePasswordReset', () => {
  test('replaces the password, revokes every session and every other link — in one transaction', async () => {
    const service = new AccountTokenService(pool);
    const user = await createUser(`reset-${randomBytes(4).toString('hex')}@example.com`, 'old-password-1');
    const other = await createUser(`reset-other-${randomBytes(4).toString('hex')}@example.com`);
    // Three live sessions for the user, one for someone else (must survive).
    const sessions = await pool.query<{ token_hash: string }>(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '30 days') RETURNING token_hash`, [randomBytes(32).toString('hex'), user.id]);
    await pool.query(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '30 days'), ($3, $2, now() + interval '30 days')`, [randomBytes(32).toString('hex'), user.id, randomBytes(32).toString('hex')]);
    const otherSession = await pool.query<{ token_hash: string }>(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '30 days') RETURNING token_hash`, [randomBytes(32).toString('hex'), other.id]);
    assert.equal(sessions.rows.length, 1);

    const later = new AccountTokenService(pool, { now: () => new Date(Date.now() + ACCOUNT_TOKEN_RESEND_COOLDOWN_MS + 1_000) });
    const first = await service.issue({ userId: user.id, purpose: 'password_reset', recipient: user.email });
    const second = await later.issue({ userId: user.id, purpose: 'password_reset', recipient: user.email });
    assert.equal(first.issued && second.issued, true);
    if (!first.issued || !second.issued) return;
    const verification = await service.issue({ userId: user.id, purpose: 'email_verification', recipient: user.email });
    assert.equal(verification.issued, true);

    const newHash = 'argon2$new-hash-placeholder';
    const result = await service.consumePasswordReset(second.token, newHash);
    assert.deepEqual(result, { userId: user.id });
    assert.equal(await passwordHashOf(user.id), newHash, 'password hash replaced');
    assert.equal(await verifyPassword(await passwordHashOf(other.id), 'correct-horse-1'), true, 'the other account is untouched');

    const live = await pool.query('SELECT count(*)::int AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL', [user.id]);
    assert.equal(live.rows[0]!.n, 0, 'every session of the account is revoked');
    const otherLive = await pool.query('SELECT count(*)::int AS n FROM sessions WHERE token_hash = $1 AND revoked_at IS NULL', [otherSession.rows[0]!.token_hash]);
    assert.equal(otherLive.rows[0]!.n, 1, "someone else's session survives");

    const consumed = await pool.query<{ consumed_at: Date | null }>('SELECT consumed_at FROM account_tokens WHERE token_hash = $1', [hashAccountToken(second.token)]);
    assert.ok(consumed.rows[0]!.consumed_at, 'the used link is marked consumed (kept for audit)');
    assert.equal(await service.isValid(first.token, 'password_reset'), false, 'the superseded link stays dead');
    assert.equal(await service.isValid(verification.issued ? verification.token : '', 'email_verification'), true, 'verification links are a different purpose and survive');
    assert.deepEqual(await liveTokens(user.id, 'password_reset'), [], 'no reset link survives its own use');
  });

  test('reuse, unknown, expired and superseded tokens change nothing', async () => {
    const service = new AccountTokenService(pool);
    const user = await createUser(`reset-neg-${randomBytes(4).toString('hex')}@example.com`, 'old-password-1');
    assert.equal(await passwordHashOf(user.id), user.passwordHash);
    await pool.query(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '30 days')`, [randomBytes(32).toString('hex'), user.id]);

    const issued = await service.issue({ userId: user.id, purpose: 'password_reset', recipient: user.email });
    assert.equal(issued.issued, true);
    if (!issued.issued) return;

    assert.deepEqual(await service.consumePasswordReset(issued.token, 'h1'), { userId: user.id });
    assert.equal(await service.consumePasswordReset(issued.token, 'h2'), null, 'a used link is refused');
    assert.equal(await service.consumePasswordReset(generateAccountToken(), 'h3'), null, 'an unknown token is refused');
    assert.equal(await service.consumePasswordReset('', 'h4'), null);
    assert.equal(await passwordHashOf(user.id), 'h1', 'no refused attempt touched the password');

    // Superseded: a later issue revokes the previous live link (clocks +61 s, +122 s).
    const freshA = new AccountTokenService(pool, { now: () => new Date(Date.now() + ACCOUNT_TOKEN_RESEND_COOLDOWN_MS + 1_000) });
    const freshB = new AccountTokenService(pool, { now: () => new Date(Date.now() + 2 * (ACCOUNT_TOKEN_RESEND_COOLDOWN_MS + 1_000)) });
    const a = await freshA.issue({ userId: user.id, purpose: 'password_reset', recipient: user.email });
    const b = await freshB.issue({ userId: user.id, purpose: 'password_reset', recipient: user.email });
    assert.equal(a.issued && b.issued, true);
    if (!a.issued || !b.issued) return;
    assert.equal(await service.consumePasswordReset(a.token, 'h6'), null, 'the superseded link is refused');
    assert.equal(await passwordHashOf(user.id), 'h1');

    // Expired: minted 31 minutes ago by a service whose clock is in the past
    // (fresh account, so the per-account throttle is not involved), evaluated
    // against the database clock.
    const expiredUser = await createUser(`reset-expired-${randomBytes(4).toString('hex')}@example.com`, 'old-password-1');
    const past = new AccountTokenService(pool, { now: () => new Date(Date.now() - PASSWORD_RESET_TTL_MS - MINUTE) });
    const expired = await past.issue({ userId: expiredUser.id, purpose: 'password_reset', recipient: expiredUser.email });
    assert.equal(expired.issued, true);
    if (!expired.issued) return;
    assert.equal(await service.isValid(expired.token, 'password_reset'), false, 'expired');
    assert.equal(await service.consumePasswordReset(expired.token, 'h5'), null, 'an expired link is refused');
    assert.equal(await passwordHashOf(expiredUser.id), expiredUser.passwordHash, 'the password is untouched');
  });

  test('of many concurrent presenters of the same link exactly one wins', async () => {
    const service = new AccountTokenService(pool);
    const user = await createUser(`reset-race-${randomBytes(4).toString('hex')}@example.com`, 'old-password-1');
    await pool.query(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '30 days'), ($3, $2, now() + interval '30 days')`, [randomBytes(32).toString('hex'), user.id, randomBytes(32).toString('hex')]);
    const issued = await service.issue({ userId: user.id, purpose: 'password_reset', recipient: user.email });
    assert.equal(issued.issued, true);
    if (!issued.issued) return;
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => service.consumePasswordReset(issued.token, `hash-${i}`)),
    );
    const winners = results.filter((r): r is { userId: string } => r !== null);
    assert.equal(winners.length, 1, 'exactly one presenter completed the reset');
    assert.equal(winners[0]!.userId, user.id);
    const hash = await passwordHashOf(user.id);
    assert.match(hash, /^hash-\d$/, 'the winner’s hash is what is stored');
    const live = await pool.query('SELECT count(*)::int AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL', [user.id]);
    assert.equal(live.rows[0]!.n, 0);
  });

  test('a soft-deleted or missing user row refuses the reset', async () => {
    const service = new AccountTokenService(pool);
    const user = await createUser(`reset-deleted-${randomBytes(4).toString('hex')}@example.com`);
    const issued = await service.issue({ userId: user.id, purpose: 'password_reset', recipient: user.email });
    assert.equal(issued.issued, true);
    if (!issued.issued) return;
    await pool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [user.id]);
    assert.equal(await service.consumePasswordReset(issued.token, 'h9'), null);
  });
});

describe('AccountTokenService.consumeEmailVerification', () => {
  test('verifies once, is idempotent on replay, revokes sibling links, and is race-free', async () => {
    const service = new AccountTokenService(pool);
    const user = await createUser(`verify-${randomBytes(4).toString('hex')}@example.com`);
    const users = new UserService(pool);
    const before = await users.findById(user.id);
    assert.ok(before);
    assert.equal(users.toDto(before).emailVerified, false);
    assert.equal(users.toDto(before).emailVerifiedAt, null);

    const later = new AccountTokenService(pool, { now: () => new Date(Date.now() + ACCOUNT_TOKEN_RESEND_COOLDOWN_MS + 1_000) });
    const first = await service.issue({ userId: user.id, purpose: 'email_verification', recipient: user.email });
    const second = await later.issue({ userId: user.id, purpose: 'email_verification', recipient: user.email });
    assert.equal(first.issued && second.issued, true);
    if (!first.issued || !second.issued) return;

    // The superseded (revoked) link cannot verify anything.
    assert.deepEqual(await service.consumeEmailVerification(first.token), { status: 'invalid' });

    const results = await Promise.all(Array.from({ length: 6 }, () => service.consumeEmailVerification(second.token)));
    const verified = results.filter((r) => r.status === 'verified');
    const replayed = results.filter((r) => r.status === 'already_verified');
    const invalid = results.filter((r) => r.status === 'invalid');
    assert.equal(verified.length, 1, 'exactly one presenter performs the verification');
    assert.equal(replayed.length, 5, 'every other presenter sees the idempotent answer');
    assert.equal(invalid.length, 0);
    assert.equal((verified[0] as { firstTime: boolean }).firstTime, true);
    assert.equal((verified[0] as { recipient: string }).recipient, user.email);

    const row = await pool.query<{ email_verified_at: Date | null }>('SELECT email_verified_at FROM users WHERE id = $1', [user.id]);
    assert.ok(row.rows[0]!.email_verified_at, 'email_verified_at is set');
    const after = await users.findById(user.id);
    assert.ok(after);
    assert.equal(users.toDto(after).emailVerified, true);
    assert.equal(users.toDto(after).emailVerifiedAt, row.rows[0]!.email_verified_at?.toISOString(), 'the DTO carries the verification timestamp');
    assert.deepEqual(await liveTokens(user.id, 'email_verification'), [], 'no verification link survives');

    // A later replay is still the idempotent answer, and the timestamp is stable.
    const replay = await service.consumeEmailVerification(second.token);
    assert.deepEqual(replay, { status: 'already_verified', userId: user.id });
    const rowAgain = await pool.query<{ email_verified_at: Date | null }>('SELECT email_verified_at FROM users WHERE id = $1', [user.id]);
    assert.equal(rowAgain.rows[0]!.email_verified_at?.getTime(), row.rows[0]!.email_verified_at?.getTime());

    // Already verified: a brand-new link is consumed as firstTime=false and never moves the timestamp.
    const muchLater = new AccountTokenService(pool, { now: () => new Date(Date.now() + HOUR + 2 * MINUTE) });
    const third = await muchLater.issue({ userId: user.id, purpose: 'email_verification', recipient: user.email });
    assert.equal(third.issued, true);
    if (!third.issued) return;
    const again = await service.consumeEmailVerification(third.token);
    assert.deepEqual(again, { status: 'verified', userId: user.id, recipient: user.email, firstTime: false });
    const rowThird = await pool.query<{ email_verified_at: Date | null }>('SELECT email_verified_at FROM users WHERE id = $1', [user.id]);
    assert.equal(rowThird.rows[0]!.email_verified_at?.getTime(), row.rows[0]!.email_verified_at?.getTime(), 'the original verification time is kept');
  });

  test('unknown, expired and cross-address links are invalid and change nothing', async () => {
    const service = new AccountTokenService(pool);
    const user = await createUser(`verify-neg-${randomBytes(4).toString('hex')}@example.com`);
    const other = await createUser(`verify-neg-other-${randomBytes(4).toString('hex')}@example.com`);

    assert.deepEqual(await service.consumeEmailVerification(generateAccountToken()), { status: 'invalid' }, 'unknown token');
    assert.deepEqual(await service.consumeEmailVerification(''), { status: 'invalid' });

    // Expired: minted 25 hours ago.
    const past = new AccountTokenService(pool, { now: () => new Date(Date.now() - EMAIL_VERIFICATION_TTL_MS - HOUR) });
    const expired = await past.issue({ userId: user.id, purpose: 'email_verification', recipient: user.email });
    assert.equal(expired.issued, true);
    if (!expired.issued) return;
    assert.deepEqual(await service.consumeEmailVerification(expired.token), { status: 'invalid' }, 'expired link');
    assert.equal((await pool.query<{ email_verified_at: Date | null }>('SELECT email_verified_at FROM users WHERE id = $1', [user.id])).rows[0]!.email_verified_at, null);

    // A password-reset token cannot be used to verify.
    const reset = await service.issue({ userId: user.id, purpose: 'password_reset', recipient: user.email });
    assert.equal(reset.issued, true);
    if (!reset.issued) return;
    assert.deepEqual(await service.consumeEmailVerification(reset.token), { status: 'invalid' }, 'purpose-bound');

    // Address binding: the link was mailed to A; the account now says B.
    const muchLater = new AccountTokenService(pool, { now: () => new Date(Date.now() + HOUR + 2 * MINUTE) });
    const stale = await muchLater.issue({ userId: user.id, purpose: 'email_verification', recipient: user.email });
    assert.equal(stale.issued, true);
    if (!stale.issued) return;
    await pool.query('UPDATE users SET email = $2 WHERE id = $1', [user.id, `moved-${randomBytes(4).toString('hex')}@example.com`]);
    assert.deepEqual(await service.consumeEmailVerification(stale.token), { status: 'invalid' }, 'a stale link never verifies a different address');
    assert.equal((await pool.query<{ email_verified_at: Date | null }>('SELECT email_verified_at FROM users WHERE id = $1', [user.id])).rows[0]!.email_verified_at, null);
    assert.equal((await pool.query<{ email_verified_at: Date | null }>('SELECT email_verified_at FROM users WHERE id = $1', [other.id])).rows[0]!.email_verified_at, null);
  });
});

describe('AccountTokenService.verificationStatus', () => {
  test('reports pending/verified and the resend cooldown for the owner', async () => {
    const service = new AccountTokenService(pool);
    const user = await createUser(`status-${randomBytes(4).toString('hex')}@example.com`);
    const initial = await service.verificationStatus(user.id, user.email);
    assert.deepEqual(initial, { verified: false, verifiedAt: null, pending: false, expiresAt: null, resendAfterMs: 0 });

    const issued = await service.issue({ userId: user.id, purpose: 'email_verification', recipient: user.email });
    assert.equal(issued.issued, true);
    if (!issued.issued) return;
    const pending = await service.verificationStatus(user.id, user.email);
    assert.equal(pending.verified, false);
    assert.equal(pending.pending, true);
    assert.equal(pending.expiresAt, issued.expiresAt.toISOString());
    assert.ok(pending.resendAfterMs > 0 && pending.resendAfterMs <= ACCOUNT_TOKEN_RESEND_COOLDOWN_MS, 'cooldown is reported');

    const consumed = await service.consumeEmailVerification(issued.token);
    assert.equal(consumed.status, 'verified');
    const done = await service.verificationStatus(user.id, user.email);
    assert.equal(done.verified, true);
    assert.ok(done.verifiedAt);
    assert.equal(done.pending, false, 'nothing is pending once verified');
  });

  test('pending ignores links for a different address and links that expired', async () => {
    const service = new AccountTokenService(pool);
    const user = await createUser(`status-neg-${randomBytes(4).toString('hex')}@example.com`);
    const issued = await service.issue({ userId: user.id, purpose: 'email_verification', recipient: user.email });
    assert.equal(issued.issued, true);
    if (!issued.issued) return;
    const otherAddress = await service.verificationStatus(user.id, 'someone-else@example.com');
    assert.equal(otherAddress.pending, false, 'links are bound to the address they were mailed to');
    const expiredView = await new AccountTokenService(pool, { now: () => new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS + MINUTE) }).verificationStatus(user.id, user.email);
    assert.equal(expiredView.pending, false);
  });
});

describe('AccountTokenService.deleteExpired', () => {
  test('removes only rows past retention; live and recent rows stay', async () => {
    const service = new AccountTokenService(pool);
    const liveUser = await createUser(`sweep-live-${randomBytes(4).toString('hex')}@example.com`);
    const staleUser = await createUser(`sweep-stale-${randomBytes(4).toString('hex')}@example.com`);
    const recentUser = await createUser(`sweep-recent-${randomBytes(4).toString('hex')}@example.com`);

    // Live link (real clock).
    const live = await service.issue({ userId: liveUser.id, purpose: 'password_reset', recipient: liveUser.email });
    // Expired long ago (minted 7 days + 25 h ago → expired 7 days + 1 h ago):
    // past the retention window.
    const old = new AccountTokenService(pool, { now: () => new Date(Date.now() - ACCOUNT_TOKEN_RETENTION_MS - EMAIL_VERIFICATION_TTL_MS - HOUR) });
    const stale = await old.issue({ userId: staleUser.id, purpose: 'email_verification', recipient: staleUser.email });
    // Expired an hour ago: inside the retention window.
    const recent = new AccountTokenService(pool, { now: () => new Date(Date.now() - EMAIL_VERIFICATION_TTL_MS - HOUR) });
    const recentExpired = await recent.issue({ userId: recentUser.id, purpose: 'email_verification', recipient: recentUser.email });
    assert.equal(live.issued && stale.issued && recentExpired.issued, true);
    if (!live.issued || !stale.issued || !recentExpired.issued) return;

    const countFor = async (userId: string) =>
      (await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM account_tokens WHERE user_id = $1', [userId])).rows[0]!.n;
    assert.equal(await countFor(staleUser.id), 1);
    assert.equal(await countFor(recentUser.id), 1);

    const removed = await service.deleteExpired();
    assert.equal(await countFor(staleUser.id), 0, 'the long-expired row is removed');
    assert.equal(await countFor(recentUser.id), 1, 'a recently expired row is kept (retention window)');
    assert.equal(await countFor(liveUser.id), 1, 'a live row is kept');
    assert.equal(await service.isValid(live.token, 'password_reset'), true);
    assert.ok(removed >= 1, `at least the stale row was removed (removed=${removed})`);
    assert.equal(await service.deleteExpired(), 0, 'the sweep is idempotent');
  });
});
