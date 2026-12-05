import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { QueryResult } from 'pg';
import {
  ESSENTIAL_NOTIFICATION_CATEGORIES,
  MAX_USER_NOTIFICATION_DATA_BYTES,
  userNotificationCategoryOf,
  userNotificationDataSchema,
  userNotificationSeverityOf,
  type UserNotificationCategory,
  type UserNotificationData,
  type UserNotificationEventType,
  type UserNotificationItem,
  type UserNotificationListQuery,
  type UserNotificationListResponse,
  type UserNotificationSeverity,
} from '@veltrixeye/contracts';
import type { MessagePayloadJson } from './message-dispatcher.js';

/**
 * The user inbox (`notifications`) and its outbound copies.
 *
 *   trusted server code → notify() ──► notifications row (always; the record)
 *                                    ├─► message_deliveries (email)   if enabled
 *                                    └─► message_deliveries (whatsapp) if enabled + verified + opted in
 *
 * Everything below is written INSIDE one transaction with the caller's change
 * where possible (`q`), so a notification can never exist for a change that
 * rolled back. Rendering is server-side: callers pass facts (`data`) and at
 * most a title/body for broadcasts; clients never supply delivered text for
 * events they trigger.
 *
 * Idempotency: `(user_id, dedupe_key)` is unique — replays of the same event
 * (webhook redelivery, retried job, double click) return the existing row and
 * enqueue nothing. Delivery idempotency keys are derived from the notification
 * id + channel, so even a retry of the enqueue cannot create a second job.
 */

export type UserNotificationQueryable = Pick<pg.Pool, 'query'>;
/** The service's own pool: used for a per-notification transaction when present. */
export type UserNotificationPool = Pick<pg.Pool, 'query'> & Partial<Pick<pg.Pool, 'connect'>>;

/** Default deep-link origin when the deployment does not configure one. */
export const DEFAULT_APP_ORIGIN = 'https://www.veltrixeye.com';

export interface NotifyInput {
  userId: string;
  eventType: UserNotificationEventType;
  /** Server-rendered override (broadcasts). Facts-driven events use the default template. */
  title?: string;
  body?: string;
  severity?: UserNotificationSeverity;
  data?: UserNotificationData | null;
  dedupeKey?: string | null;
  /**
   * Restrict which outbound copies are queued. Strategy alerts, for example,
   * already send e-mail through the alert outbox (`notification_deliveries`),
   * so their inbox copy only queues WhatsApp here. Omit = all enabled channels.
   */
  channels?: Array<'email' | 'whatsapp'>;
}

export interface NotifyResult {
  created: boolean;
  notification: { id: string; createdAt: string };
  channels: Array<'email' | 'whatsapp'>;
}

export interface UserNotificationChannels {
  email: { enabled: boolean; configured: boolean };
  whatsapp: { enabled: boolean; configured: boolean };
}

export interface UserNotificationServiceOptions {
  channels: UserNotificationChannels;
  /**
   * Public web origin used for deep links in e-mail/WhatsApp text
   * (`PUBLIC_APPLICATION_ORIGIN`). Never inferred from a request.
   */
  appOrigin?: string;
  /** When in-app is switched off, items are recorded already-read (no unread badge). */
  now?: () => Date;
}

interface PreferenceRow {
  in_app_enabled: boolean;
  email_enabled: boolean;
  whatsapp_enabled: boolean;
  strategy_enabled: boolean;
  billing_enabled: boolean;
  platform_enabled: boolean;
}

const DEFAULT_PREFERENCE: PreferenceRow = {
  in_app_enabled: true,
  email_enabled: true,
  whatsapp_enabled: false,
  strategy_enabled: true,
  billing_enabled: true,
  platform_enabled: true,
};

const HISTORY_PER_USER = 500;

export class UserNotificationService {
  private readonly appOrigin: string;

  constructor(
    private readonly pool: UserNotificationPool,
    private readonly options: UserNotificationServiceOptions,
  ) {
    const origin = (options.appOrigin ?? DEFAULT_APP_ORIGIN).trim().replace(/\/+$/, '');
    this.appOrigin = /^https:\/\/[^\s/]+$/.test(origin) ? origin : DEFAULT_APP_ORIGIN;
  }

  /**
   * Create one notification for one user (idempotent on `dedupeKey`) and queue
   * its outbound copies. Safe to call repeatedly; returns what was enqueued.
   */
  async notify(input: NotifyInput, q: UserNotificationQueryable = this.pool): Promise<NotifyResult> {
    // Crash-safe by construction: the inbox row and every outbound job are
    // written in ONE transaction, so a replay that finds the inbox row already
    // present knows its outbound copies were committed with it. Callers that
    // pass their own queryable (already transaction-owned) skip the wrapper.
    if (q === this.pool && typeof this.pool.connect === 'function') {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        const result = await this.createAndEnqueue(input, client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    }
    return this.createAndEnqueue(input, q);
  }

  private async createAndEnqueue(input: NotifyInput, q: UserNotificationQueryable): Promise<NotifyResult> {
    // `data` is server-supplied only; still refuse anything outside the strict,
    // bounded shape (and the declared byte cap) rather than storing it blindly.
    if (input.data) {
      const dataJson = JSON.stringify(input.data);
      if (Buffer.byteLength(dataJson, 'utf8') > MAX_USER_NOTIFICATION_DATA_BYTES) {
        throw new Error(`notification data exceeds ${MAX_USER_NOTIFICATION_DATA_BYTES} bytes`);
      }
      if (!userNotificationDataSchema.safeParse(input.data).success) {
        throw new Error('notification data does not match the user notification data schema');
      }
    }
    const category = userNotificationCategoryOf(input.eventType);
    const severity = input.severity ?? userNotificationSeverityOf(input.eventType);
    const rendered = renderUserNotification(input, this.appOrigin);
    const dedupeKey = input.dedupeKey ?? null;

    const inserted = await q.query<{ id: string; created_at: Date }>(
      `INSERT INTO notifications (user_id, category, event_type, severity, title, body, data, dedupe_key, read_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, NULL)
       ON CONFLICT (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
       RETURNING id, created_at`,
      [input.userId, category, input.eventType, severity, rendered.title, rendered.body, JSON.stringify(input.data ?? null), dedupeKey],
    );

    let notificationId: string;
    let createdAt: Date;
    let created: boolean;
    if (inserted.rowCount === 1 && inserted.rows[0]) {
      ({ id: notificationId, created_at: createdAt } = inserted.rows[0]);
      created = true;
    } else if (dedupeKey) {
      const existing = await q.query<{ id: string; created_at: Date }>(
        `SELECT id, created_at FROM notifications WHERE user_id = $1 AND dedupe_key = $2`,
        [input.userId, dedupeKey],
      );
      if (existing.rowCount !== 1 || !existing.rows[0]) {
        // No row and no conflict is only possible without a dedupe key; with one,
        // treat as a race the caller can retry.
        throw new Error('notification insert did not return a row');
      }
      ({ id: notificationId, created_at: createdAt } = existing.rows[0]);
      created = false;
    } else {
      throw new Error('notification insert did not return a row');
    }

    if (!created) return { created: false, notification: { id: notificationId, createdAt: createdAt.toISOString() }, channels: [] };

    const preferences = await this.preferences(input.userId, q);
    const user = await q.query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [input.userId]);
    const email = user.rows[0]?.email;
    const channels: Array<'email' | 'whatsapp'> = [];

    if (inAppSuppressed(preferences, category)) {
      await q.query(`UPDATE notifications SET read_at = now() WHERE id = $1`, [notificationId]);
    }

    const payload: MessagePayloadJson = {
      template: rendered.template,
      subject: rendered.subject,
      text: rendered.text,
      data: (input.data ?? {}) as Record<string, unknown>,
      whatsapp: { kind: 'template', parameters: [rendered.title, rendered.text] },
    };

    const wanted = input.channels ?? ['email', 'whatsapp'];
    if (wanted.includes('email') && this.options.channels.email.enabled && categoryEnabled(preferences, category, 'email') && email) {
      await this.enqueue(q, {
        scope: 'user',
        userId: input.userId,
        notificationId,
        alertKey: null,
        channel: 'email',
        template: rendered.template,
        recipient: email,
        payload,
      });
      channels.push('email');
    }

    // A deployment without a ready WhatsApp channel (provider or its opt-out
    // webhook prerequisite missing) queues NO WhatsApp copy at all.
    if (
      wanted.includes('whatsapp') &&
      this.options.channels.whatsapp.enabled &&
      this.options.channels.whatsapp.configured &&
      categoryEnabled(preferences, category, 'whatsapp')
    ) {
      const phone = await q.query<{ phone_e164: string }>(
        `SELECT phone_e164 FROM user_phone_contacts
          WHERE user_id = $1 AND verified_at IS NOT NULL AND whatsapp_opted_in = true`,
        [input.userId],
      );
      const recipient = phone.rows[0]?.phone_e164;
      if (recipient) {
        await this.enqueue(q, {
          scope: 'user',
          userId: input.userId,
          notificationId,
          alertKey: null,
          channel: 'whatsapp',
          template: rendered.template,
          recipient,
          payload,
        });
        channels.push('whatsapp');
      }
    }

    return { created: true, notification: { id: notificationId, createdAt: createdAt.toISOString() }, channels };
  }

  /**
   * Fan-out to every user whose category switch is on (announcements, service
   * status, scan completion). Batched; each user's row is idempotent on
   * `${eventType}:${dedupeSuffix}`. Returns the number created.
   */
  async notifyAll(
    input: Omit<NotifyInput, 'userId'> & { dedupeSuffix: string },
    options: { batchSize?: number; maxRecipients?: number; q?: UserNotificationQueryable } = {},
  ): Promise<number> {
    const category = userNotificationCategoryOf(input.eventType);
    const column = categoryPreferenceColumn(category);
    if (!column) return 0; // essential categories are never broadcast
    const batchSize = Math.max(1, Math.min(1000, options.batchSize ?? 200));
    const maxRecipients = Math.max(0, options.maxRecipients ?? 10_000);
    const q = options.q ?? this.pool;
    let created = 0;
    let lastId: string | null = null;
    for (;;) {
      const page: QueryResult<{ id: string }> = await q.query<{ id: string }>(
        `SELECT u.id FROM users u
           LEFT JOIN user_notification_preferences p ON p.user_id = u.id
          WHERE u.deleted_at IS NULL
            AND COALESCE(p.${column}, true) = true
            AND ($1::uuid IS NULL OR u.id > $1::uuid)
          ORDER BY u.id ASC
          LIMIT $2`,
        [lastId, batchSize],
      );
      if (page.rowCount === 0) break;
      for (const row of page.rows) {
        const result = await this.notify(
          { ...input, userId: row.id, dedupeKey: `${input.eventType}:${input.dedupeSuffix}` },
          q,
        );
        if (result.created) created += 1;
        lastId = row.id;
      }
      if (created >= maxRecipients || (page.rowCount ?? 0) < batchSize) break;
    }
    return created;
  }

  async list(userId: string, query: UserNotificationListQuery, q: UserNotificationQueryable = this.pool): Promise<UserNotificationListResponse> {
    const limit = Math.max(1, Math.min(100, query.limit));
    const params: unknown[] = [userId];
    const where: string[] = ['n.user_id = $1'];
    if (query.unread) where.push('n.read_at IS NULL');
    if (query.category) {
      params.push(query.category);
      where.push(`n.category = $${params.length}`);
    }
    if (query.before) {
      // Composite keyset cursor with full microsecond precision (see the
      // contract): strictly "older than (created_at, id)", never a truncated
      // timestamp — that would skip or repeat same-millisecond rows.
      const [cursorAt, cursorId] = query.before.split('|');
      params.push(cursorAt, cursorId);
      where.push(`(n.created_at, n.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
    }
    params.push(limit + 1);
    const { rows } = await q.query<NotificationRow>(
      `SELECT n.*, to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_us
         FROM notifications n WHERE ${where.join(' AND ')}
        ORDER BY n.created_at DESC, n.id DESC LIMIT $${params.length}`,
      params,
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const items = await this.attachDeliveries(page, q);
    const unread = await q.query<{ n: string }>(`SELECT count(*)::text AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL`, [userId]);
    const last = page.at(-1);
    return {
      notifications: items,
      unreadCount: Number(unread.rows[0]?.n ?? 0),
      nextBefore: hasMore && last ? `${last.created_at_us}|${last.id}` : null,
    };
  }

  async unreadCount(userId: string, q: UserNotificationQueryable = this.pool): Promise<number> {
    const { rows } = await q.query<{ n: string }>(`SELECT count(*)::text AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL`, [userId]);
    return Number(rows[0]?.n ?? 0);
  }

  /** Owner-scoped. Returns `not_found` for foreign/unknown ids (masked, no existence leak). */
  async markRead(userId: string, notificationId: string): Promise<{ updated: boolean }> {
    const { rowCount } = await this.pool.query(
      `UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE user_id = $1 AND id = $2`,
      [userId, notificationId],
    );
    if (rowCount === 0) {
      const exists = await this.pool.query(`SELECT 1 FROM notifications WHERE user_id = $1 AND id = $2`, [userId, notificationId]);
      if ((exists.rowCount ?? 0) === 0) return { updated: false };
    }
    return { updated: true };
  }

  async markAllRead(userId: string): Promise<{ updated: number }> {
    const { rowCount } = await this.pool.query(
      `UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL`,
      [userId],
    );
    return { updated: rowCount ?? 0 };
  }

  /** Bounded history: keep the newest HISTORY_PER_USER items per user. */
  async enforceHistoryCap(q: UserNotificationQueryable = this.pool): Promise<number> {
    const { rowCount } = await q.query(
      `DELETE FROM notifications n
        USING (
          SELECT id FROM (
            SELECT id, row_number() OVER (PARTITION BY user_id ORDER BY created_at DESC, id DESC) AS rn
              FROM notifications
          ) ranked WHERE rn > $1
        ) old WHERE n.id = old.id`,
      [HISTORY_PER_USER],
    );
    return rowCount ?? 0;
  }

  private async preferences(userId: string, q: UserNotificationQueryable): Promise<PreferenceRow> {
    const { rows } = await q.query<PreferenceRow>(`SELECT * FROM user_notification_preferences WHERE user_id = $1`, [userId]);
    return { ...DEFAULT_PREFERENCE, ...(rows[0] ?? {}) };
  }

  private async enqueue(
    q: UserNotificationQueryable,
    job: {
      scope: 'user' | 'admin';
      userId: string | null;
      notificationId: string | null;
      alertKey: string | null;
      channel: 'email' | 'whatsapp';
      template: string;
      recipient: string;
      payload: MessagePayloadJson;
      /** Distinguishes otherwise identical jobs (each new verification code). */
      nonce?: string;
    },
  ): Promise<boolean> {
    const idempotencyKey = createHash('sha256')
      .update(
        `${job.scope}:${job.userId ?? job.alertKey}:${job.notificationId ?? ''}:${job.channel}:${job.template}:${job.recipient}:${job.nonce ?? ''}`,
      )
      .digest('hex');
    const { rowCount } = await q.query(
      `INSERT INTO message_deliveries
         (scope, user_id, notification_id, alert_key, channel, template, idempotency_key, payload, recipient)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        job.scope,
        job.userId,
        job.notificationId,
        job.alertKey,
        job.channel,
        job.template,
        idempotencyKey,
        JSON.stringify(job.payload),
        job.recipient,
      ],
    );
    return rowCount === 1;
  }

  /** Shared with the admin alert service: one enqueue implementation. */
  enqueueDelivery(job: Parameters<UserNotificationService['enqueue']>[1], q: UserNotificationQueryable = this.pool): Promise<boolean> {
    return this.enqueue(q, job);
  }

  private async attachDeliveries(rows: NotificationRow[], q: UserNotificationQueryable): Promise<UserNotificationItem[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const { rows: deliveries } = await q.query<{
      notification_id: string;
      channel: 'email' | 'whatsapp';
      status: string;
      failure_category: string;
      updated_at: Date;
    }>(
      `SELECT notification_id, channel, status, failure_category, updated_at FROM message_deliveries
        WHERE notification_id = ANY($1::uuid[]) AND scope = 'user'`,
      [ids],
    );
    return rows.map((row) => ({
      id: row.id,
      category: row.category as UserNotificationCategory,
      eventType: row.event_type as UserNotificationEventType,
      severity: row.severity as UserNotificationSeverity,
      title: row.title,
      body: row.body,
      data: (row.data as UserNotificationData | null) ?? null,
      readAt: row.read_at ? new Date(row.read_at).toISOString() : null,
      createdAt: new Date(row.created_at).toISOString(),
      deliveries: deliveries
        .filter((d) => d.notification_id === row.id)
        .map((d) => ({
          channel: d.channel,
          status: d.status as 'pending' | 'processing' | 'delivered' | 'failed' | 'unavailable' | 'skipped',
          failureCategory: d.failure_category as 'none' | 'configuration' | 'transient' | 'permanent' | 'timeout' | 'stale' | 'unknown' | 'consent',
          lastAttemptAt: new Date(d.updated_at).toISOString(),
        })),
    }));
  }
}

interface NotificationRow {
  id: string;
  /** Microsecond-precise UTC rendering of `created_at` (cursor material). */
  created_at_us: string;
  category: string;
  event_type: string;
  severity: string;
  title: string;
  body: string;
  data: UserNotificationData | null;
  read_at: Date | null;
  created_at: Date;
}

function inAppSuppressed(preferences: PreferenceRow, category: UserNotificationCategory): boolean {
  if (isEssential(category)) return false;
  return !preferences.in_app_enabled;
}

function categoryEnabled(preferences: PreferenceRow, category: UserNotificationCategory, channel: 'email' | 'whatsapp'): boolean {
  if (!isEssential(category)) {
    const column = categoryPreferenceColumn(category);
    if (column && preferences[column] === false) return false;
  }
  if (channel === 'email') return isEssential(category) || preferences.email_enabled;
  return preferences.whatsapp_enabled;
}

function isEssential(category: UserNotificationCategory): boolean {
  return (ESSENTIAL_NOTIFICATION_CATEGORIES as readonly string[]).includes(category);
}

function categoryPreferenceColumn(category: UserNotificationCategory): keyof PreferenceRow | null {
  switch (category) {
    case 'strategy':
      return 'strategy_enabled';
    case 'billing':
      return 'billing_enabled';
    case 'platform':
      return 'platform_enabled';
    default:
      return null;
  }
}

/**
 * Server-side rendering. Facts only; no PII beyond what the user already
 * knows (their own plan, their own strategy id). Templates are versioned in
 * the `template` field (`user.<event>.v1`) so the idempotency key changes if
 * the wording ever changes in a way that should re-deliver.
 */
export function renderUserNotification(
  input: NotifyInput,
  appOrigin: string = DEFAULT_APP_ORIGIN,
): { template: string; title: string; body: string; subject: string; text: string } {
  const data = input.data ?? {};
  const link = data.link ? ` Open: ${appOrigin}${data.link}` : '';
  const base = `user.${input.eventType}.v1`;
  const text = (title: string, body: string, subject = `${title} — VeltrixEye`) => ({ template: base, title, subject, body, text: `${title}\n\n${body}${link}` });

  if (input.title && input.body) return text(input.title, input.body);
  switch (input.eventType) {
    case 'welcome':
      return text('Welcome to VeltrixEye', 'Your account is ready. Review your notification settings to choose how strategy, billing and security updates reach you.', 'Welcome to VeltrixEye');
    case 'account_verified':
      return text('Account verified', 'Your account contact details have been verified.');
    case 'security_alert':
      return text('Security alert', 'A security-relevant change was made to your account. If this was not you, change your password immediately and review active sessions.');
    case 'password_changed':
      return text('Your password was changed', 'Your VeltrixEye password was changed just now. If this was not you, reset it immediately and review your active sessions.');
    case 'phone_changed':
      return text('Phone number for WhatsApp updated', data.link ? `Your WhatsApp notification number was updated.${link}` : 'Your WhatsApp notification number was updated.');
    case 'scan_completed':
      return text('Strategy scan completed', `A market scan finished${typeof data.setupsDetected === 'number' ? ` and detected ${data.setupsDetected} setup(s)` : ''}. Open the scanner for the full results.`);
    case 'strategy_alert':
      return text('Strategy alert', `A strategy produced an alert${data.strategyId ? ` (${data.strategyId})` : ''}. Review the setup, levels and quality score before acting.`);
    case 'strategy_update':
      return text('Strategy update', 'One of your strategies has an update. Open the strategy to review the latest version.');
    case 'strategy_notice':
      return text('Strategy notice', 'An important notice about one of your strategies is available.');
    case 'subscription_activated':
      return text('Subscription activated', `Your ${data.plan ?? 'paid'} plan${data.interval ? ` (${data.interval})` : ''} is now active. Thank you.`);
    case 'subscription_status_changed':
      return text('Subscription status changed', 'The status of your subscription changed. Open Billing to review it.');
    case 'payment_receipt':
      return text(
        'Payment received',
        `We received your payment${typeof data.amountMinor === 'number' && data.currency ? ` of ${(data.amountMinor / 100).toFixed(2)} ${data.currency}` : ''}. Your receipt is available under Billing.`,
      );
    case 'subscription_expiring':
      return text('Your subscription is expiring', `Your subscription ends${data.expiresAt ? ` on ${data.expiresAt.slice(0, 10)}` : ' soon'}. Renew to keep your plan benefits.`);
    case 'announcement':
      return text('Announcement', 'VeltrixEye has an announcement for you.');
    case 'service_status':
      return text('Service status update', 'VeltrixEye is experiencing a service interruption or has maintenance scheduled. Details will follow as they change.');
    default:
      return text('VeltrixEye notification', 'You have a new notification.');
  }
}
