import type pg from 'pg';
import type { UserNotificationService } from '../notifications/user-notifications.js';

/**
 * "Your subscription is expiring" reminders — generated from the persisted
 * subscription record (trusted server-side state), never from a client call.
 *
 * One reminder per subscription per UTC day while `current_period_end` is
 * within `daysAhead`, which the dedupe key (`subscription_expiring:<id>:<day>`)
 * guarantees even if the maintenance pass runs twice or is retried.
 */

export interface SubscriptionExpiryReminderDeps {
  pool: Pick<pg.Pool, 'query'>;
  notifications: Pick<UserNotificationService, 'notify'>;
  now?: () => Date;
  daysAhead?: number;
  limit?: number;
}

export interface SubscriptionExpiryReminderResult {
  scanned: number;
  notified: number;
}

export async function runSubscriptionExpiryReminders(deps: SubscriptionExpiryReminderDeps): Promise<SubscriptionExpiryReminderResult> {
  const now = deps.now?.() ?? new Date();
  const daysAhead = Math.max(1, Math.min(60, deps.daysAhead ?? 7));
  const limit = Math.max(1, Math.min(1000, deps.limit ?? 200));
  const { rows } = await deps.pool.query<{ id: string; user_id: string; plan: string; current_period_end: Date }>(
    `SELECT s.id, s.user_id, s.plan, s.current_period_end
       FROM subscriptions s
       JOIN users u ON u.id = s.user_id AND u.deleted_at IS NULL
      WHERE s.status = 'active'
        AND s.plan <> 'free'
        AND s.current_period_end IS NOT NULL
        AND s.current_period_end > $1
        AND s.current_period_end <= $1 + ($2 || ' days')::interval
      ORDER BY s.current_period_end ASC
      LIMIT $3`,
    [now.toISOString(), String(daysAhead), limit],
  );
  const dayKey = now.toISOString().slice(0, 10);
  let notified = 0;
  for (const row of rows) {
    const result = await deps.notifications.notify({
      userId: row.user_id,
      eventType: 'subscription_expiring',
      data: { plan: row.plan, expiresAt: new Date(row.current_period_end).toISOString(), link: '/settings' },
      dedupeKey: `subscription_expiring:${row.id}:${dayKey}`,
    });
    if (result.created) notified += 1;
  }
  return { scanned: rows.length, notified };
}
