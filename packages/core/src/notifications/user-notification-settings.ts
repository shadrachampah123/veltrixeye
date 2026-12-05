import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import {
  E164_PHONE_PATTERN,
  PHONE_VERIFICATION_CODE_LENGTH,
  isEssentialUserNotificationCategory,
  maskE164,
  type PhoneVerificationResponse,
  type UserNotificationCategory,
  type UserNotificationSettings,
  type UserNotificationSettingsRequest,
  type WhatsappStatus,
} from '@veltrixeye/contracts';
import type { MessagePayloadJson } from './message-dispatcher.js';
import type { UserNotificationService } from './user-notifications.js';

/**
 * Phone verification, WhatsApp consent and per-user notification settings.
 *
 * Consent model (encoded in the schema and re-checked here):
 *   1. The user submits a phone number → normalized to E.164 (Ghana-aware).
 *   2. A 6-digit code is sent TO THAT NUMBER over WhatsApp (Authentication
 *      template). Only a SHA-256 digest (salted with the deployment pepper)
 *      is stored, with a 10-minute expiry, 5 attempt cap, 60 s resend
 *      cooldown and 5 codes/hour.
 *   3. The user proves possession by returning the code → `verified_at`.
 *   4. WhatsApp notifications additionally require an EXPLICIT opt-in, which
 *      is refused until the number is verified. Opt-out is immediate and also
 *      withdraws marketing consent.
 *   5. Marketing is a separate consent on top of the WhatsApp opt-in.
 *
 * Registering an account never creates a phone contact row; the number is
 * only ever typed by the logged-in user, and every operation is scoped by
 * `userId` from the session — there is no parameter by which one user could
 * verify, consent for, or remove another user's number.
 *
 * Essential categories (`account`, `security`) are always on for in-app and
 * email; the request schema has no field for them and the settings view
 * reports them as locked. WhatsApp follows consent regardless of category.
 */

export const PHONE_VERIFICATION_TTL_MS = 10 * 60_000;
export const PHONE_VERIFICATION_RESEND_COOLDOWN_MS = 60_000;
export const PHONE_VERIFICATION_MAX_ATTEMPTS = 5;
export const PHONE_VERIFICATION_MAX_PER_HOUR = 5;
export const PHONE_VERIFICATION_TEMPLATE = 'phone.verification.whatsapp.v1';

/** Default country for local-format numbers without a `+` prefix. */
export const DEFAULT_PHONE_COUNTRY = 'GH';
const GHANA = { dial: '233', trunk: '0', nationalLength: 9 };

export type SettingsQueryable = Pick<pg.Pool, 'query'>;

export class PhoneVerificationError extends Error {
  constructor(
    readonly code:
      | 'invalid_phone'
      | 'invalid_request'
      | 'phone_unavailable'
      | 'cooldown'
      | 'rate_limited'
      | 'no_pending'
      | 'expired'
      | 'wrong_code'
      | 'too_many_attempts'
      | 'not_verified'
      | 'unavailable',
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
    this.name = 'PhoneVerificationError';
  }
}

export interface PhoneVerificationServiceDeps {
  pool: SettingsQueryable;
  pepper: string;
  notifications: Pick<UserNotificationService, 'notify' | 'enqueueDelivery'>;
  /** Whether a WhatsApp provider is configured — without it no code can be delivered. */
  whatsappConfigured: () => boolean;
  emailConfigured: () => boolean;
  /** When true, codes are also written to the server log for local testing ONLY. */
  exposeCodesInDev?: boolean;
  now?: () => Date;
  randomCode?: () => string;
}

interface ContactRow {
  phone_e164: string;
  verified_at: Date | null;
  verification_code_hash: string | null;
  verification_expires_at: Date | null;
  verification_attempts: number;
  last_code_sent_at: Date | null;
  code_requests_count: number;
  code_requests_window_start: Date | null;
  whatsapp_opted_in: boolean;
  whatsapp_opted_in_at: Date | null;
  whatsapp_opted_out_at: Date | null;
  marketing_opted_in: boolean;
  marketing_opted_in_at: Date | null;
}

/**
 * Normalize a user-typed number to E.164. Ghana-aware: `0XX…`, `XX…` (9 digits),
 * `+233…`, `233…`, `00233…` all map to `+233XX…`. International numbers must
 * carry `+` (or `00`). Returns `null` for anything that is not a valid number.
 */
export function normalizeToE164(raw: string, defaultCountry: string = DEFAULT_PHONE_COUNTRY): string | null {
  const trimmed = raw.trim();
  if (trimmed.length < 6 || trimmed.length > 24) return null;
  // Reject anything that is not digits, spaces or common punctuation.
  if (!/^[+0-9(][0-9\s().-]*$/.test(trimmed)) return null;
  let digits = trimmed.replace(/[\s().-]/g, '');

  if (digits.startsWith('+')) {
    const candidate = `+${digits.slice(1)}`;
    return E164_PHONE_PATTERN.test(candidate) ? candidate : null;
  }
  if (digits.startsWith('00')) {
    const candidate = `+${digits.slice(2)}`;
    return E164_PHONE_PATTERN.test(candidate) ? candidate : null;
  }
  if (defaultCountry === DEFAULT_PHONE_COUNTRY) {
    if (digits.startsWith(GHANA.trunk)) digits = digits.slice(GHANA.trunk.length);
    if (digits.startsWith(GHANA.dial)) digits = digits.slice(GHANA.dial.length);
    if (digits.length !== GHANA.nationalLength) return null;
    const candidate = `+${GHANA.dial}${digits}`;
    return E164_PHONE_PATTERN.test(candidate) ? candidate : null;
  }
  return null;
}

export class PhoneVerificationService {
  private readonly now: () => Date;
  private readonly randomCode: () => string;

  constructor(private readonly deps: PhoneVerificationServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.randomCode = deps.randomCode ?? (() => defaultRandomCode());
  }

  async status(userId: string): Promise<WhatsappStatus> {
    const row = await this.contact(userId);
    const nowMs = this.now().getTime();
    const pending = Boolean(row && row.verification_code_hash && row.verification_expires_at && row.verification_expires_at.getTime() > nowMs);
    return {
      verified: Boolean(row?.verified_at),
      maskedPhone: row ? maskE164(row.phone_e164) : null,
      verificationPending: pending,
      verificationExpiresAt: pending && row?.verification_expires_at ? row.verification_expires_at.toISOString() : null,
      resendAfterMs: row?.last_code_sent_at ? Math.max(0, row.last_code_sent_at.getTime() + PHONE_VERIFICATION_RESEND_COOLDOWN_MS - nowMs) : 0,
      optedIn: Boolean(row?.whatsapp_opted_in),
      optedInAt: row?.whatsapp_opted_in_at ? row.whatsapp_opted_in_at.toISOString() : null,
      optedOutAt: row?.whatsapp_opted_out_at ? row.whatsapp_opted_out_at.toISOString() : null,
      marketingOptedIn: Boolean(row?.marketing_opted_in),
      marketingOptedInAt: row?.marketing_opted_in_at ? row.marketing_opted_in_at.toISOString() : null,
      verifiedAt: row?.verified_at ? row.verified_at.toISOString() : null,
    };
  }

  /** Step 1–2: (re)send a code to the user's own number. Never returns the code. */
  async requestCode(userId: string, rawPhone: string): Promise<PhoneVerificationResponse & { debugCode?: string }> {
    const phone = normalizeToE164(rawPhone);
    if (!phone) throw new PhoneVerificationError('invalid_phone', 'Enter a valid phone number in international format, e.g. +233 24 123 4567');
    if (!this.deps.whatsappConfigured()) {
      throw new PhoneVerificationError('unavailable', 'Phone verification is not available on this deployment yet (WhatsApp provider not configured)', 503);
    }

    const owner = await this.deps.pool.query<{ user_id: string }>(`SELECT user_id FROM user_phone_contacts WHERE phone_e164 = $1`, [phone]);
    if (owner.rows[0] && owner.rows[0].user_id !== userId) {
      // Same answer as a success-shaped flow would give away nothing more:
      // a number already attached to another account cannot be claimed.
      throw new PhoneVerificationError('phone_unavailable', 'This phone number is already in use', 409);
    }

    const now = this.now();
    const existing = await this.contact(userId);
    if (existing) {
      if (existing.last_code_sent_at && now.getTime() - existing.last_code_sent_at.getTime() < PHONE_VERIFICATION_RESEND_COOLDOWN_MS) {
        throw new PhoneVerificationError('cooldown', 'Wait a moment before requesting another code', 429);
      }
      const windowStart = existing.code_requests_window_start;
      const inWindow = windowStart && now.getTime() - windowStart.getTime() < 3_600_000;
      if (inWindow && existing.code_requests_count >= PHONE_VERIFICATION_MAX_PER_HOUR) {
        throw new PhoneVerificationError('rate_limited', 'Too many codes requested. Try again later.', 429);
      }
    }

    const code = this.randomCode();
    if (!/^\d{6}$/.test(code)) throw new Error('code generator produced an invalid code');
    const hash = this.hash(userId, phone, code);
    const expiresAt = new Date(now.getTime() + PHONE_VERIFICATION_TTL_MS);
    const count = existing && existing.code_requests_window_start && now.getTime() - existing.code_requests_window_start.getTime() < 3_600_000 ? existing.code_requests_count + 1 : 1;
    const windowStart = existing && existing.code_requests_window_start && now.getTime() - existing.code_requests_window_start.getTime() < 3_600_000 ? existing.code_requests_window_start : now;

    try {
      await this.deps.pool.query(
        `INSERT INTO user_phone_contacts
           (user_id, phone_e164, verification_code_hash, verification_expires_at, verification_attempts,
            last_code_sent_at, code_requests_count, code_requests_window_start)
         VALUES ($1, $2, $3, $4, 0, $5, $6, $7)
         ON CONFLICT (user_id) DO UPDATE SET
           phone_e164 = EXCLUDED.phone_e164,
           verified_at = NULL,
           verification_code_hash = EXCLUDED.verification_code_hash,
           verification_expires_at = EXCLUDED.verification_expires_at,
           verification_attempts = 0,
           last_code_sent_at = EXCLUDED.last_code_sent_at,
           code_requests_count = EXCLUDED.code_requests_count,
           code_requests_window_start = EXCLUDED.code_requests_window_start,
           -- Changing the number withdraws WhatsApp/marketing consent: consent is
           -- bound to a verified number, and this one is not verified (yet).
           whatsapp_opted_in = false,
           whatsapp_opted_in_at = NULL,
           whatsapp_opted_out_at = NULL,
           marketing_opted_in = false,
           marketing_opted_in_at = NULL`,
        [userId, phone, hash, expiresAt, now, count, windowStart],
      );
    } catch (err) {
      // Another account claimed this number between the ownership check and
      // this write (unique index on phone_e164): same answer as the check.
      if ((err as { code?: string }).code === '23505') {
        throw new PhoneVerificationError('phone_unavailable', 'This phone number is already in use', 409);
      }
      throw err;
    }
    // A new code supersedes every queued one for this user: strip the plaintext
    // (template parameters AND body text) from those payloads now; the
    // send-time gate also refuses them.
    await this.deps.pool.query(
      `UPDATE message_deliveries
          SET payload = jsonb_set(
                jsonb_set(payload, '{whatsapp,parameters}', '["[redacted]"]'::jsonb, true),
                '{text}', '"[redacted]"'::jsonb, true)
        WHERE user_id = $1 AND template = $2
          AND status IN ('pending', 'processing', 'unavailable')
          AND payload->'whatsapp'->>'templateRole' = 'verification'`,
      [userId, PHONE_VERIFICATION_TEMPLATE],
    );

    const payload: MessagePayloadJson = {
      template: PHONE_VERIFICATION_TEMPLATE,
      subject: 'VeltrixEye verification code',
      text: `${code} is your VeltrixEye verification code. It expires in 10 minutes. Never share it.`,
      data: {},
      whatsapp: { kind: 'template', templateRole: 'verification', parameters: [code], codeHash: hash },
    };
    const enqueued = await this.deps.notifications.enqueueDelivery({
      scope: 'user',
      userId,
      // Verification codes are not tied to an inbox item; they carry a purpose
      // key instead, and each NEW code is a NEW job (hash as nonce).
      notificationId: null,
      alertKey: 'phone_verification',
      channel: 'whatsapp',
      template: PHONE_VERIFICATION_TEMPLATE,
      recipient: phone,
      payload,
      nonce: hash,
    });

    return {
      verificationPending: true,
      maskedPhone: maskE164(phone),
      verificationExpiresAt: expiresAt.toISOString(),
      resendAfterMs: PHONE_VERIFICATION_RESEND_COOLDOWN_MS,
      codeDelivery: enqueued ? 'pending' : 'failed',
      ...(this.deps.exposeCodesInDev ? { debugCode: code } : {}),
    };
  }

  /** Step 3: prove possession. Constant-time digest comparison; attempts capped. */
  async verify(userId: string, code: string): Promise<{ verified: true; maskedPhone: string }> {
    const row = await this.contact(userId);
    if (!row || !row.verification_code_hash || !row.verification_expires_at) {
      throw new PhoneVerificationError('no_pending', 'No verification in progress. Request a code first.');
    }
    if (row.verification_expires_at.getTime() <= this.now().getTime()) {
      await this.clearCode(userId);
      throw new PhoneVerificationError('expired', 'That code has expired. Request a new one.');
    }
    if (row.verification_attempts >= PHONE_VERIFICATION_MAX_ATTEMPTS) {
      await this.clearCode(userId);
      throw new PhoneVerificationError('too_many_attempts', 'Too many incorrect codes. Request a new one.', 429);
    }
    const candidate = Buffer.from(this.hash(userId, row.phone_e164, code), 'hex');
    const stored = Buffer.from(row.verification_code_hash, 'hex');
    if (candidate.length !== stored.length || !timingSafeEqual(candidate, stored)) {
      await this.deps.pool.query(`UPDATE user_phone_contacts SET verification_attempts = verification_attempts + 1 WHERE user_id = $1`, [userId]);
      throw new PhoneVerificationError('wrong_code', 'That code is not correct.');
    }
    const firstVerification = !row.verified_at;
    await this.deps.pool.query(
      `UPDATE user_phone_contacts
          SET verified_at = now(), verification_code_hash = NULL, verification_expires_at = NULL, verification_attempts = 0
        WHERE user_id = $1`,
      [userId],
    );
    if (firstVerification) {
      // Important account change → essential security notification (in-app + email).
      await this.deps.notifications.notify({
        userId,
        eventType: 'phone_changed',
        data: { link: '/settings' },
        dedupeKey: `phone_changed:${row.phone_e164}:${this.now().getTime()}`,
      }).catch(() => ({ created: false }));
    }
    return { verified: true, maskedPhone: maskE164(row.phone_e164) };
  }

  /** Remove the number: releases it for re-use and withdraws all consent. */
  async remove(userId: string): Promise<{ removed: boolean }> {
    const { rowCount } = await this.deps.pool.query(`DELETE FROM user_phone_contacts WHERE user_id = $1`, [userId]);
    if ((rowCount ?? 0) > 0) {
      await this.deps.pool.query(`UPDATE user_notification_preferences SET whatsapp_enabled = false WHERE user_id = $1`, [userId]);
      await this.deps.notifications.notify({
        userId,
        eventType: 'phone_changed',
        title: 'Phone number removed',
        body: 'The phone number used for WhatsApp notifications was removed from your account. WhatsApp messages will stop.',
        data: { link: '/settings' },
        dedupeKey: `phone_removed:${userId}:${this.now().getTime()}`,
      }).catch(() => ({ created: false }));
    }
    return { removed: (rowCount ?? 0) > 0 };
  }

  async setWhatsAppConsent(userId: string, optedIn: boolean): Promise<WhatsappStatus> {
    const row = await this.contact(userId);
    if (optedIn) {
      if (!row?.verified_at) throw new PhoneVerificationError('not_verified', 'Verify your phone number before turning on WhatsApp notifications');
      await this.deps.pool.query(
        `UPDATE user_phone_contacts SET whatsapp_opted_in = true, whatsapp_opted_in_at = now(), whatsapp_opted_out_at = NULL WHERE user_id = $1`,
        [userId],
      );
      await this.deps.pool.query(
        `INSERT INTO user_notification_preferences (user_id, whatsapp_enabled) VALUES ($1, true)
          ON CONFLICT (user_id) DO UPDATE SET whatsapp_enabled = true`,
        [userId],
      );
    } else {
      if (!row) return this.status(userId);
      await this.deps.pool.query(
        `UPDATE user_phone_contacts
            SET whatsapp_opted_in = false, whatsapp_opted_out_at = now(),
                marketing_opted_in = false, marketing_opted_in_at = NULL
          WHERE user_id = $1`,
        [userId],
      );
      await this.deps.pool.query(
        `INSERT INTO user_notification_preferences (user_id, whatsapp_enabled) VALUES ($1, false)
          ON CONFLICT (user_id) DO UPDATE SET whatsapp_enabled = false`,
        [userId],
      );
    }
    return this.status(userId);
  }

  async setMarketingConsent(userId: string, optedIn: boolean): Promise<WhatsappStatus> {
    const row = await this.contact(userId);
    if (optedIn) {
      if (!row?.verified_at) throw new PhoneVerificationError('not_verified', 'Verify your phone number first');
      if (!row.whatsapp_opted_in) throw new PhoneVerificationError('not_verified', 'Turn on WhatsApp notifications before marketing messages');
    }
    await this.deps.pool.query(
      `UPDATE user_phone_contacts SET marketing_opted_in = $2, marketing_opted_in_at = CASE WHEN $2 THEN now() ELSE NULL END WHERE user_id = $1`,
      [userId, optedIn],
    );
    return this.status(userId);
  }

  /** Consent check used by the dispatcher at SEND time (fail-closed). */
  async maySendWhatsApp(userId: string, template: string, recipient: string, codeHash?: string | null): Promise<boolean> {
    const row = await this.contact(userId);
    if (!row || row.phone_e164 !== recipient) return false;
    if (template === PHONE_VERIFICATION_TEMPLATE) {
      // Only the user's CURRENT, unexpired code may be sent: the job's digest
      // must match the stored one, so a superseded code is never delivered.
      if (!row.verification_code_hash || !row.verification_expires_at) return false;
      if (row.verification_expires_at.getTime() <= this.now().getTime()) return false;
      if (typeof codeHash !== 'string' || !/^[0-9a-f]{64}$/.test(codeHash)) return false;
      return safeEqualHex(codeHash, row.verification_code_hash);
    }
    return Boolean(row.verified_at && row.whatsapp_opted_in);
  }

  private hash(userId: string, phone: string, code: string): string {
    return createHash('sha256').update(`${this.deps.pepper}|${userId}|${phone}|${code}`).digest('hex');
  }

  private async clearCode(userId: string): Promise<void> {
    await this.deps.pool.query(`UPDATE user_phone_contacts SET verification_code_hash = NULL, verification_expires_at = NULL, verification_attempts = 0 WHERE user_id = $1`, [userId]);
  }

  private async contact(userId: string): Promise<ContactRow | null> {
    const { rows } = await this.deps.pool.query<ContactRow>(`SELECT * FROM user_phone_contacts WHERE user_id = $1`, [userId]);
    return rows[0] ?? null;
  }
}

function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function defaultRandomCode(): string {
  let code = '';
  for (let i = 0; i < PHONE_VERIFICATION_CODE_LENGTH; i += 1) code += String(randomInt(0, 10));
  return code;
}

export class UserNotificationSettingsService {
  constructor(
    private readonly pool: SettingsQueryable,
    private readonly phones: PhoneVerificationService,
    private readonly availability: { whatsapp: () => boolean; email: () => boolean },
  ) {}

  async get(userId: string): Promise<UserNotificationSettings> {
    const { rows } = await this.pool.query<{
      in_app_enabled: boolean;
      email_enabled: boolean;
      whatsapp_enabled: boolean;
      strategy_enabled: boolean;
      billing_enabled: boolean;
      platform_enabled: boolean;
    }>(`SELECT * FROM user_notification_preferences WHERE user_id = $1`, [userId]);
    const row = rows[0];
    const whatsapp = await this.phones.status(userId);
    return {
      channels: {
        inApp: row?.in_app_enabled ?? true,
        email: row?.email_enabled ?? true,
        // The channel is "on" only when the switch is on AND consent stands.
        whatsapp: (row?.whatsapp_enabled ?? false) && whatsapp.optedIn && whatsapp.verified,
      },
      categories: {
        account: true,
        security: true,
        strategy: row?.strategy_enabled ?? true,
        billing: row?.billing_enabled ?? true,
        platform: row?.platform_enabled ?? true,
      },
      lockedCategories: ['account', 'security'],
      whatsapp,
      whatsappAvailable: this.availability.whatsapp(),
      emailAvailable: this.availability.email(),
    };
  }

  /**
   * Only user-controlled switches are accepted (the request schema has no field
   * for essential categories — passing one is a validation error, not a silent
   * ignore). Turning WhatsApp on requires a verified number and opt-in.
   */
  async update(userId: string, input: UserNotificationSettingsRequest): Promise<UserNotificationSettings> {
    const whatsapp = await this.phones.status(userId);
    const channels = input.channels ?? {};
    if (channels.whatsapp === true && !(whatsapp.verified && whatsapp.optedIn)) {
      throw new PhoneVerificationError('not_verified', 'Verify your phone number and opt in to WhatsApp before enabling the channel', 409);
    }
    const categories = input.categories ?? {};
    for (const key of Object.keys(categories)) {
      if (isEssentialUserNotificationCategory(key as UserNotificationCategory)) {
        throw new PhoneVerificationError('invalid_request', 'Essential categories cannot be changed', 400);
      }
    }
    await this.pool.query(
      `INSERT INTO user_notification_preferences
         (user_id, in_app_enabled, email_enabled, whatsapp_enabled, strategy_enabled, billing_enabled, platform_enabled)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (user_id) DO UPDATE SET
         in_app_enabled   = COALESCE($8,  user_notification_preferences.in_app_enabled),
         email_enabled    = COALESCE($9,  user_notification_preferences.email_enabled),
         whatsapp_enabled = COALESCE($10, user_notification_preferences.whatsapp_enabled),
         strategy_enabled = COALESCE($11, user_notification_preferences.strategy_enabled),
         billing_enabled  = COALESCE($12, user_notification_preferences.billing_enabled),
         platform_enabled = COALESCE($13, user_notification_preferences.platform_enabled)`,
      [
        userId,
        channels.inApp ?? true,
        channels.email ?? true,
        channels.whatsapp ?? false,
        categories.strategy ?? true,
        categories.billing ?? true,
        categories.platform ?? true,
        channels.inApp ?? null,
        channels.email ?? null,
        channels.whatsapp ?? null,
        categories.strategy ?? null,
        categories.billing ?? null,
        categories.platform ?? null,
      ],
    );
    return this.get(userId);
  }
}

export { isEssentialUserNotificationCategory };
