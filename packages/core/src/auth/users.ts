import type pg from 'pg';
import { Errors } from '../errors.js';
import type { UserDto, UserPlan } from '@veltrixeye/contracts';

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  name: string;
  plan: UserPlan;
  /** 0042: NULL until the address has been verified through the e-mail link. */
  email_verified_at: Date | null;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

/** One legal document acceptance recorded at registration (Batch A, 0043). */
export interface LegalConsentRecord {
  document: 'terms' | 'privacy';
  /** The exact identifier the person accepted — must already equal the current version (the API checks). */
  version: string;
  ip?: string | null;
  userAgent?: string | null;
}

export interface CreateUserData {
  email: string;
  passwordHash: string;
  name: string;
  /**
   * Batch A: the legal documents accepted with this registration. The API
   * always supplies both documents; the rows are written in the SAME
   * transaction as the user, so a failure to record consent rolls the account
   * back rather than leaving an account without a consent record.
   */
  legalConsents?: readonly LegalConsentRecord[];
}

export class UserService {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * Create a user. Email is normalized to lowercase; must be valid + 3-254 chars.
   *
   * PRICING-LOCK LIFECYCLE — MODEL C ("checkout-created commercial
   * subscription"). Registration is an IDENTITY operation and nothing else:
   *
   *  - it creates the user exactly as before — one INSERT in the same
   *    transaction, the same unique-email conflict mapping, the same
   *    `users.plan` default (`free`, from migration 0001);
   *  - it creates **no `subscriptions` row**. A user without one is the
   *    supported free state: `getBillingState` and every entitlement reader
   *    resolve a missing row to `plan: 'free'`, `status: 'active'`,
   *    `paymentConfirmed: false` (no activation fact can exist without a
   *    commercial subscription row), the free entitlement set and
   *    `canAccessAutomation: false` — with no provider and no commercial
   *    entitlement;
   *  - the ONE path that creates a commercial subscription row is the first
   *    `BillingCheckoutService.checkout()` for that user, which derives the
   *    active provider-plan epoch and the pinned FX pricing and writes the sold
   *    subscription together with its immutable pricing lock atomically
   *    (`ON CONFLICT (user_id) DO NOTHING`, so `UNIQUE (user_id)` stays the
   *    concurrency authority);
   *  - there is therefore NO billing, pricing, FX, provider or lock
   *    dependency in registration, and no pricing work may be added here.
   *
   * WHY THE EAGER FREE ROW WAS REMOVED: migration 0032 makes
   * `subscriptions.locked_pricing_snapshot_id` immutable, so `NULL` → non-NULL
   * can never be written later (`subscriptions_locked_pricing_immutable`).
   * A registration-created row could therefore never become a commercial one —
   * it could only make the first checkout fail closed with
   * `pricing_lock_required`. See docs/billing.md, "Pricing-lock lifecycle
   * (Model C)".
   */
  async create(data: CreateUserData): Promise<UserDto> {
    const email = data.email.trim().toLowerCase();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query<UserRow>(
        `INSERT INTO users (email, password_hash, name)
         VALUES ($1, $2, $3)
         RETURNING *`,
        [email, data.passwordHash, data.name],
      );
      const row = res.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        throw Errors.internal('Failed to create user');
      }
      // Batch A (0043): the consent rows are part of the registration
      // transaction. The database refuses UPDATE on the table (trigger), so
      // these rows are the record of what this person accepted at sign-up;
      // nothing in the application edits or deletes them (they go only with
      // the account, ON DELETE CASCADE).
      for (const consent of data.legalConsents ?? []) {
        await client.query(
          `INSERT INTO legal_document_consents (user_id, document, version, ip, user_agent, source)
           VALUES ($1, $2, $3, $4::inet, $5, 'registration')`,
          [row.id, consent.document, consent.version, consent.ip ?? null, consent.userAgent ?? null],
        );
      }
      await client.query('COMMIT');
      return toDto(row);
    } catch (err) {
      await client.query('ROLLBACK');
      if (isUniqueViolation(err)) {
        throw Errors.conflict('An account with this email already exists');
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /** Active (non-deleted) user by email, or null. */
  async findByEmail(email: string): Promise<UserRow | null> {
    const res = await this.pool.query<UserRow>(
      'SELECT * FROM users WHERE email = $1 AND deleted_at IS NULL',
      [email.toLowerCase()],
    );
    return res.rows[0] ?? null;
  }

  /** Active user by id, or null. */
  async findById(id: string): Promise<UserRow | null> {
    const res = await this.pool.query<UserRow>(
      'SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL',
      [id],
    );
    return res.rows[0] ?? null;
  }

  /**
   * Replace a user's password hash, revoke EVERY active session and — Batch 2 —
   * revoke every outstanding password-reset link, in ONE transaction.
   *
   * Used by the password-change route: as separate writes, a crash between
   * them would leave other devices signed in after the password had changed.
   * The reset links must die with the password they were issued for —
   * otherwise a link requested before the change (e.g. sitting in a
   * compromised inbox) would still let its holder take the account over
   * afterwards. Throws (after ROLLBACK) if any write fails or the user does
   * not exist; the caller then mints the replacement session for the current
   * device.
   */
  async replacePasswordAndRevokeSessions(id: string, passwordHash: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        'UPDATE users SET password_hash = $2 WHERE id = $1 AND deleted_at IS NULL',
        [id, passwordHash],
      );
      if (res.rowCount !== 1) throw Errors.notFound('User not found');
      await client.query(
        'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
        [id],
      );
      await client.query(
        `UPDATE account_tokens SET revoked_at = now()
          WHERE user_id = $1 AND purpose = 'password_reset' AND consumed_at IS NULL AND revoked_at IS NULL`,
        [id],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async updateName(id: string, name: string): Promise<void> {
    const res = await this.pool.query('UPDATE users SET name = $2 WHERE id = $1', [id, name]);
    if (res.rowCount === 0) throw Errors.notFound('User not found');
  }

  toDto(row: UserRow): UserDto {
    return toDto(row);
  }
}

function toDto(row: UserRow): UserDto {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    plan: row.plan,
    emailVerified: row.email_verified_at !== null,
    emailVerifiedAt: row.email_verified_at ? row.email_verified_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505';
}
