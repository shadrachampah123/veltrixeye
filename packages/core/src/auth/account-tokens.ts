import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';

/**
 * Account tokens (Batch 2, migration 0042): password-reset and e-mail
 * verification links.
 *
 * Security contract — every rule below is enforced in ONE place, here:
 *
 *  - **Unpredictable.** A token is 32 bytes from the CSPRNG (`randomBytes`),
 *    base64url-encoded (43 chars, URL-safe). Only its SHA-256 digest is
 *    stored — the same construction the session service uses — so a database
 *    leak yields no usable link. The raw token never leaves process memory
 *    except inside the e-mail it was minted for.
 *  - **Short-lived.** 30 minutes for password resets, 24 hours for e-mail
 *    verification (the latter has to survive a user checking mail the next
 *    morning; it grants no access on its own).
 *  - **Single-use.** Consumption is an atomic `UPDATE … WHERE consumed_at IS
 *    NULL AND revoked_at IS NULL AND expires_at > now() RETURNING …` inside a
 *    transaction, so of N concurrent presenters of the same token exactly one
 *    wins; every other caller sees "invalid".
 *  - **Superseded.** Issuing a new token revokes every unconsumed token of the
 *    same purpose for that user; a completed password reset additionally
 *    revokes the remaining reset tokens.
 *  - **Per-account throttle.** One issue per 60 s and at most 5 per hour per
 *    user and purpose, serialised by a transaction-scoped advisory lock so two
 *    concurrent requests cannot both pass the check.
 *  - **Bound to one address.** The row records the address the link was sent
 *    to; a verification link only verifies that address.
 */

export type AccountTokenPurpose = 'password_reset' | 'email_verification';

export const PASSWORD_RESET_TTL_MS = 30 * 60_000;
export const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60_000;
/** Minimum spacing between two tokens for the same user and purpose. */
export const ACCOUNT_TOKEN_RESEND_COOLDOWN_MS = 60_000;
/** Maximum tokens issued per rolling hour for the same user and purpose. */
export const ACCOUNT_TOKEN_MAX_PER_HOUR = 5;
/** Rows are deleted this long after their TTL / consumption / revocation. */
export const ACCOUNT_TOKEN_RETENTION_MS = 7 * 24 * 60 * 60_000;

const HOUR_MS = 3_600_000;

export interface AccountTokenServiceDeps {
  now?: () => Date;
  randomToken?: () => string;
}

export type IssueResult =
  | { issued: true; token: string; expiresAt: Date; superseded: number }
  | { issued: false; reason: 'cooldown' | 'rate_limited'; retryAfterMs: number };

export type EmailVerificationConsumption =
  | { status: 'verified'; userId: string; recipient: string; firstTime: boolean }
  | { status: 'already_verified'; userId: string }
  | { status: 'invalid' };

export interface EmailVerificationStatus {
  verified: boolean;
  verifiedAt: string | null;
  /** An unconsumed, unrevoked, unexpired link exists. */
  pending: boolean;
  expiresAt: string | null;
  resendAfterMs: number;
}

/** 256 bits of CSPRNG entropy, URL-safe (no padding, no plus/slash). */
export function generateAccountToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Digest stored in `account_tokens.token_hash` (hex, 64 chars). */
export function hashAccountToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function ttlFor(purpose: AccountTokenPurpose): number {
  return purpose === 'password_reset' ? PASSWORD_RESET_TTL_MS : EMAIL_VERIFICATION_TTL_MS;
}

interface TokenRow {
  id: string;
  user_id: string;
  purpose: AccountTokenPurpose;
  recipient: string;
  created_at: Date;
  expires_at: Date;
  consumed_at: Date | null;
  revoked_at: Date | null;
}

export class AccountTokenService {
  private readonly now: () => Date;
  private readonly randomToken: () => string;

  constructor(private readonly pool: pg.Pool, deps: AccountTokenServiceDeps = {}) {
    this.now = deps.now ?? (() => new Date());
    this.randomToken = deps.randomToken ?? generateAccountToken;
  }

  /**
   * Mint a token for `userId`, superseding every unconsumed token of the same
   * purpose. Enforces the per-account cooldown and hourly cap; a refused issue
   * returns `{ issued: false }` and the caller MUST answer exactly as it would
   * for a successful one (no account-existence or throttle oracle).
   *
   * Concurrency: issuance for one user + purpose is serialised by a
   * transaction-scoped advisory lock, taken NON-BLOCKING (`pg_try_…`). Two
   * simultaneous requests cannot both pass the cooldown check (the loser is
   * refused as `cooldown`), and the loser never waits while holding a pooled
   * connection — a burst of concurrent requests for one account therefore
   * costs one connection, not one per request.
   */
  async issue(input: { userId: string; purpose: AccountTokenPurpose; recipient: string; ip?: string | null }): Promise<IssueResult> {
    const now = this.now();
    const recipient = input.recipient.trim().toLowerCase();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Serialise issuance per user + purpose: two concurrent requests must not
      // both pass the cooldown/cap check and mint two live tokens. The lock is
      // tried, not waited for: a request that cannot take it is treated exactly
      // like a request inside the cooldown (which, in effect, it is).
      const locked = await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked',
        [`account-token:${input.purpose}:${input.userId}`],
      );
      if (locked.rows[0]?.locked !== true) {
        await client.query('ROLLBACK');
        return { issued: false, reason: 'cooldown', retryAfterMs: ACCOUNT_TOKEN_RESEND_COOLDOWN_MS };
      }

      const recent = await client.query<{ created_at: Date }>(
        `SELECT created_at FROM account_tokens
          WHERE user_id = $1 AND purpose = $2 AND created_at > $3
          ORDER BY created_at DESC`,
        [input.userId, input.purpose, new Date(now.getTime() - HOUR_MS)],
      );
      const last = recent.rows[0]?.created_at;
      if (last && now.getTime() - last.getTime() < ACCOUNT_TOKEN_RESEND_COOLDOWN_MS) {
        await client.query('ROLLBACK');
        return { issued: false, reason: 'cooldown', retryAfterMs: Math.max(0, last.getTime() + ACCOUNT_TOKEN_RESEND_COOLDOWN_MS - now.getTime()) };
      }
      const oldest = recent.rows[recent.rows.length - 1]?.created_at;
      if (recent.rows.length >= ACCOUNT_TOKEN_MAX_PER_HOUR && oldest) {
        await client.query('ROLLBACK');
        return { issued: false, reason: 'rate_limited', retryAfterMs: Math.max(0, oldest.getTime() + HOUR_MS - now.getTime()) };
      }

      const token = this.randomToken();
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('token generator produced an invalid token');
      const expiresAt = new Date(now.getTime() + ttlFor(input.purpose));
      const superseded = await client.query(
        `UPDATE account_tokens SET revoked_at = $3
          WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL AND revoked_at IS NULL`,
        [input.userId, input.purpose, now],
      );
      await client.query(
        `INSERT INTO account_tokens (user_id, purpose, token_hash, recipient, requested_ip, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [input.userId, input.purpose, hashAccountToken(token), recipient, input.ip ?? null, now, expiresAt],
      );
      // Bounded housekeeping for this account: rows a week past their useful
      // life (cheap, indexed, idempotent). `runStartupHousekeeping` does the
      // global sweep.
      await client.query(
        `DELETE FROM account_tokens
          WHERE user_id = $1
            AND (expires_at < $2 OR consumed_at < $2 OR revoked_at < $2)`,
        [input.userId, new Date(now.getTime() - ACCOUNT_TOKEN_RETENTION_MS)],
      );
      await client.query('COMMIT');
      return { issued: true, token, expiresAt, superseded: superseded.rowCount ?? 0 };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Read-only usability check (lets the reset route skip Argon2 work for garbage tokens). */
  async isValid(token: string, purpose: AccountTokenPurpose): Promise<boolean> {
    const res = await this.pool.query(
      `SELECT 1 FROM account_tokens
        WHERE token_hash = $1 AND purpose = $2 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > now()`,
      [hashAccountToken(token), purpose],
    );
    return res.rowCount !== null && res.rowCount > 0;
  }

  /**
   * Password reset: consume the token, replace the password hash and revoke
   * EVERY session in ONE transaction. The consume is the atomic single-use
   * gate — of N concurrent presenters exactly one gets a row back — so a
   * reused, expired, revoked or unknown token returns `null` and changes
   * nothing. Argon2 hashing happens in the caller, BEFORE this transaction,
   * so the row lock is held only for a few milliseconds.
   */
  async consumePasswordReset(token: string, passwordHash: string): Promise<{ userId: string } | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const consumed = await client.query<{ user_id: string }>(
        `UPDATE account_tokens SET consumed_at = now()
          WHERE token_hash = $1 AND purpose = 'password_reset'
            AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > now()
          RETURNING user_id`,
        [hashAccountToken(token)],
      );
      const userId = consumed.rows[0]?.user_id;
      if (!userId) {
        await client.query('ROLLBACK');
        return null;
      }
      const user = await client.query(
        `UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1 AND deleted_at IS NULL`,
        [userId, passwordHash],
      );
      if (user.rowCount !== 1) {
        await client.query('ROLLBACK');
        return null;
      }
      await client.query(`UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
      // Any other live reset link for this account dies with the password it was issued for.
      await client.query(
        `UPDATE account_tokens SET revoked_at = now()
          WHERE user_id = $1 AND purpose = 'password_reset' AND consumed_at IS NULL AND revoked_at IS NULL`,
        [userId],
      );
      await client.query('COMMIT');
      return { userId };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * E-mail verification. Locks the token row and the user row, then:
   *  - unknown digest, revoked, expired, user gone, or address no longer the
   *    account's → `invalid`, nothing changes;
   *  - a USED link whose address is verified → `already_verified` (idempotent:
   *    clicking a link twice is not an error, and it changes nothing);
   *  - a live link → `verified`: sets `email_verified_at` (only if NULL), marks
   *    the row consumed and revokes the account's other verification links.
   */
  async consumeEmailVerification(token: string): Promise<EmailVerificationConsumption> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const rows = await client.query<TokenRow & { db_now: Date }>(
        `SELECT id, user_id, purpose, recipient, created_at, expires_at, consumed_at, revoked_at, now() AS db_now
           FROM account_tokens WHERE token_hash = $1 AND purpose = 'email_verification' FOR UPDATE`,
        [hashAccountToken(token)],
      );
      const row = rows.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return { status: 'invalid' };
      }
      const user = await client.query<{ email: string; email_verified_at: Date | null; deleted_at: Date | null }>(
        `SELECT email, email_verified_at, deleted_at FROM users WHERE id = $1 FOR UPDATE`,
        [row.user_id],
      );
      const account = user.rows[0];
      if (!account || account.deleted_at !== null || row.recipient !== account.email.toLowerCase()) {
        await client.query('ROLLBACK');
        return { status: 'invalid' };
      }
      if (row.consumed_at !== null || row.revoked_at !== null) {
        // Replay of a used link: confirm the (already achieved) state, change nothing.
        if (account.email_verified_at !== null) {
          await client.query('COMMIT');
          return { status: 'already_verified', userId: row.user_id };
        }
        await client.query('ROLLBACK');
        return { status: 'invalid' };
      }
      if (row.expires_at.getTime() <= row.db_now.getTime()) {
        await client.query('ROLLBACK');
        return { status: 'invalid' };
      }
      await client.query(`UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1`, [row.user_id]);
      await client.query(`UPDATE account_tokens SET consumed_at = now() WHERE id = $1`, [row.id]);
      await client.query(
        `UPDATE account_tokens SET revoked_at = now()
          WHERE user_id = $1 AND purpose = 'email_verification' AND consumed_at IS NULL AND revoked_at IS NULL`,
        [row.user_id],
      );
      await client.query('COMMIT');
      return { status: 'verified', userId: row.user_id, recipient: row.recipient, firstTime: account.email_verified_at === null };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Verification state for the UI and the resend endpoint's cooldown answer. */
  async verificationStatus(userId: string, userEmail: string): Promise<EmailVerificationStatus> {
    const user = await this.pool.query<{ email_verified_at: Date | null }>(`SELECT email_verified_at FROM users WHERE id = $1`, [userId]);
    const verifiedAt = user.rows[0]?.email_verified_at ?? null;
    const now = this.now();
    const pending = await this.pool.query<{ expires_at: Date; created_at: Date }>(
      `SELECT expires_at, created_at FROM account_tokens
        WHERE user_id = $1 AND purpose = 'email_verification' AND recipient = $2
          AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > $3
        ORDER BY created_at DESC LIMIT 1`,
      [userId, userEmail.trim().toLowerCase(), now],
    );
    const latest = await this.pool.query<{ created_at: Date }>(
      `SELECT created_at FROM account_tokens WHERE user_id = $1 AND purpose = 'email_verification' ORDER BY created_at DESC LIMIT 1`,
      [userId],
    );
    const last = latest.rows[0]?.created_at;
    return {
      verified: verifiedAt !== null,
      verifiedAt: verifiedAt ? verifiedAt.toISOString() : null,
      pending: pending.rowCount !== null && pending.rowCount > 0,
      expiresAt: pending.rows[0]?.expires_at ? pending.rows[0].expires_at.toISOString() : null,
      resendAfterMs: last ? Math.max(0, last.getTime() + ACCOUNT_TOKEN_RESEND_COOLDOWN_MS - now.getTime()) : 0,
    };
  }

  /** Global sweep (startup housekeeping): rows a week past their useful life. */
  async deleteExpired(): Promise<number> {
    const cutoff = new Date(this.now().getTime() - ACCOUNT_TOKEN_RETENTION_MS);
    const res = await this.pool.query(
      `DELETE FROM account_tokens WHERE expires_at < $1 OR consumed_at < $1 OR revoked_at < $1`,
      [cutoff],
    );
    return res.rowCount ?? 0;
  }
}
