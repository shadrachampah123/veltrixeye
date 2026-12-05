import type pg from 'pg';
import type { UserNotificationService } from '../notifications/user-notifications.js';

/**
 * "Your subscription is expiring" reminders — generated from the persisted
 * subscription record (trusted server-side state), never from a client call.
 *
 * Cadence: at most THREE reminders per subscription period — 7, 3 and 1 day(s)
 * before `current_period_end` — instead of one per day (which would be seven
 * of each channel per cycle). The dedupe key
 * (`subscription_expiring:<id>:<period-end day>:<tier>`) makes each tier
 * fire exactly once per period even if the maintenance pass runs twice, is
 * retried, or skips a day (a missed day still gets the next tier).
 */

/** Days before expiry at which a reminder is sent (one per tier). */
export const SUBSCRIPTION_EXPIRY_REMINDER_DAYS: readonly number[] = [7, 3, 1];

/** Which reminder tier a subscription with `daysLeft` days remaining belongs to. */
export function subscriptionReminderTier(daysLeft: number, daysAhead = 7): number | null {
  if (!Number.isFinite(daysLeft)) return null;
  const ceiling = Math.min(daysAhead, SUBSCRIPTION_EXPIRY_REMINDER_DAYS[0]!);
  // Smallest threshold the remaining time still fits under: 6.5 days → the
  // 7-day tier, 3 days → the 3-day tier, 1 day → the final-day tier.
  for (const tier of [...SUBSCRIPTION_EXPIRY_REMINDER_DAYS].reverse()) {
    if (tier <= ceiling && daysLeft <= tier) return tier;
  }
  return null;
}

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
  let notified = 0;
  for (const row of rows) {
    const periodEnd = new Date(row.current_period_end);
    const tier = subscriptionReminderTier((periodEnd.getTime() - now.getTime()) / 86_400_000, daysAhead);
    if (tier === null) continue;
    const result = await deps.notifications.notify({
      userId: row.user_id,
      eventType: 'subscription_expiring',
      data: { plan: row.plan, expiresAt: periodEnd.toISOString(), link: '/settings' },
      dedupeKey: `subscription_expiring:${row.id}:${periodEnd.toISOString().slice(0, 10)}:${tier}`,
    });
    if (result.created) notified += 1;
  }
  return { scanned: rows.length, notified };
}
