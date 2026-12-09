import type pg from 'pg';
import type { MonitoringCheck, MonitoringCheckStatus, UserNotificationSeverity } from '@veltrixeye/contracts';
import type { MessagePayloadJson } from './message-dispatcher.js';
import type { UserNotificationService } from './user-notifications.js';

/**
 * Administrative alerting — kept strictly apart from user notifications.
 *
 * The prober (GitHub Actions, stateless) only reports facts. THIS service is
 * the stateful brain: it owns `admin_alert_states`, decides whether a fact is
 * a new incident, a continuation (suppressed by the cooldown) or a recovery,
 * and writes operator deliveries into the SAME outbox (`scope = 'admin'`) so
 * retries, idempotency and the delivery ledger are implemented once.
 *
 * Flood control:
 *   - a firing alert is notified once on transition (ok → firing);
 *   - while it keeps firing, a reminder is sent at most every `reminderMs`;
 *   - `consecutiveFailures >= escalationThreshold` upgrades the severity to
 *     `critical` and labels the alert as a REPEATED interruption;
 *   - recovery (firing → ok) sends one RESOLVED notice, but only if the
 *     incident was ever notified, so blips the operator never saw stay quiet.
 *
 * Recipients come from the deployment environment (ADMIN_ALERT_EMAIL /
 * ADMIN_ALERT_WHATSAPP) and are never exposed through any endpoint.
 *
 * Atomicity: the state change (including `last_notified_at`) and the outbox
 * rows for the notification it triggers are written in the SAME transaction,
 * so the service never records "notified" without a committed delivery job —
 * the first page of an incident cannot be lost to a crash between the two.
 */

export type AdminAlertQueryable = Pick<pg.Pool, 'connect' | 'query'>;
/** A transaction-owned connection (the state row is locked on it). */
export type AdminAlertTxQueryable = Pick<pg.PoolClient, 'query'>;

export interface AdminAlertRecipients {
  email: string | null;
  whatsapp: string | null;
}

export interface AdminAlertChannelAvailability {
  email: boolean;
  whatsapp: boolean;
}

export interface AdminAlertPolicy {
  /** Minimum spacing between two notifications for one still-firing alert. */
  reminderMs: number;
  /**
   * Consecutive failing reports — or ok→firing incidents inside `flapWindowMs`
   * — before an alert is labelled "repeated". Incidents older than the window
   * no longer count, so a healthy service is not branded a flapper forever.
   */
  escalationThreshold: number;
  flapWindowMs: number;
}

export const DEFAULT_ADMIN_ALERT_POLICY: AdminAlertPolicy = { reminderMs: 6 * 3_600_000, escalationThreshold: 3, flapWindowMs: 24 * 3_600_000 };

export interface ApplyCheckResult {
  action: 'fired' | 'suppressed' | 'resolved' | 'unchanged' | 'ignored';
  deliveries: number;
  severity: UserNotificationSeverity | null;
}

interface StateRow {
  key: string;
  status: 'ok' | 'firing';
  severity: UserNotificationSeverity;
  title: string;
  detail: string;
  link: string | null;
  service: string;
  first_failed_at: Date | null;
  last_failed_at: Date | null;
  last_ok_at: Date | null;
  last_resolved_at: Date | null;
  last_notified_at: Date | null;
  consecutive_failures: number;
  incident_count: number;
}

export interface AdminAlertStateView {
  key: string;
  service: string;
  status: 'ok' | 'firing';
  severity: UserNotificationSeverity;
  title: string;
  detail: string;
  link: string | null;
  last_ok_at: Date | null;
  last_notified_at: Date | null;
  consecutive_failures: number;
  incidentCount: number;
  since: string | null;
  lastFailedAt: string | null;
}

const FAILING: ReadonlySet<MonitoringCheckStatus> = new Set(['fail', 'missed']);

export class AdminAlertService {
  constructor(
    private readonly pool: AdminAlertQueryable,
    private readonly deps: {
      notifications: Pick<UserNotificationService, 'enqueueDelivery'>;
      recipients: AdminAlertRecipients;
      availability: AdminAlertChannelAvailability;
      policy?: Partial<AdminAlertPolicy>;
      now?: () => Date;
    },
  ) {}

  get policy(): AdminAlertPolicy {
    return { ...DEFAULT_ADMIN_ALERT_POLICY, ...(this.deps.policy ?? {}) };
  }

  /** Apply one evaluated check to the alert state and notify as policy dictates. */
  async applyCheck(check: MonitoringCheck, options: { sourceUrl?: string | null } = {}): Promise<ApplyCheckResult> {
    const now = this.deps.now?.() ?? new Date();
    // The prober's own run (GitHub Actions) — an actionable link in the alert.
    const sourceUrl = typeof options.sourceUrl === 'string' && /^https?:\/\/\S{1,600}$/.test(options.sourceUrl) ? options.sourceUrl : null;
    // One dedicated client: BEGIN/SELECT FOR UPDATE/UPDATE/COMMIT must share
    // a single connection (a pooled `query` does not guarantee that).
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO admin_alert_states (key, service, status, severity, title, detail, link, last_ok_at)
         VALUES ($1, $2, 'ok', $3, $4, '', NULL, $5)
         ON CONFLICT (key) DO NOTHING`,
        [check.key, check.service, check.severity, check.title, now],
      );
      const { rows } = await client.query<StateRow>(`SELECT * FROM admin_alert_states WHERE key = $1 FOR UPDATE`, [check.key]);
      const state = rows[0];
      if (!state) throw new Error('alert state row missing after upsert');

      if (check.status === 'ok') {
        const resolved = state.status === 'firing';
        await client.query(
          `UPDATE admin_alert_states
              SET status = 'ok', severity = $2, title = $3, detail = '', link = $4, last_ok_at = $5,
                  last_resolved_at = CASE WHEN status = 'firing' THEN $5 ELSE last_resolved_at END,
                  consecutive_failures = 0
            WHERE key = $1`,
          [check.key, check.severity, check.title, check.link, now],
        );
        const notified = resolved && Boolean(state.last_notified_at);
        const deliveries = notified ? await this.enqueue(check, state, 'resolved', now, sourceUrl, client) : 0;
        await client.query('COMMIT');
        return notified ? { action: 'resolved', deliveries, severity: state.severity } : { action: 'unchanged', deliveries: 0, severity: null };
      }

      if (!FAILING.has(check.status)) {
        // `pending` (schedule window not reached) and `unknown` (prober could
        // not determine) never change incident state.
        await client.query('COMMIT');
        return { action: 'ignored', deliveries: 0, severity: null };
      }

      const consecutive = state.consecutive_failures + 1;
      const isNew = state.status !== 'firing';
      // "Repeated": either it keeps failing across many probes, or it has
      // broken again after recovering (flapping) at least N times within the
      // flap window. Incidents that predate the window are forgotten.
      const previousIncidents =
        state.last_resolved_at && now.getTime() - state.last_resolved_at.getTime() > this.policy.flapWindowMs
          ? 0
          : state.incident_count;
      const incidents = previousIncidents + (isNew ? 1 : 0);
      const repeated = consecutive >= this.policy.escalationThreshold || incidents >= this.policy.escalationThreshold;
      const severity: UserNotificationSeverity = repeated ? 'critical' : check.severity === 'info' ? 'warning' : check.severity;
      const isNewIncident = isNew;
      const dueReminder = !state.last_notified_at || now.getTime() - state.last_notified_at.getTime() >= this.policy.reminderMs;
      const shouldNotify = isNewIncident || dueReminder;

      await client.query(
        `UPDATE admin_alert_states
            SET status = 'firing', severity = $2, title = $3, detail = $4, link = $5,
                first_failed_at = CASE WHEN $9 THEN $6 ELSE COALESCE(first_failed_at, $6) END,
                last_failed_at = $6,
                consecutive_failures = $7,
                incident_count = $10,
                last_notified_at = CASE WHEN $8 THEN $6 ELSE last_notified_at END
          WHERE key = $1`,
        [check.key, severity, check.title, check.detail.slice(0, 1000), check.link, now, consecutive, shouldNotify, isNew, incidents],
      );
      const deliveries = shouldNotify
        // Carry the freshly computed severity into the enqueue so the email and
        // payload render the CURRENT incident severity — not the pre-update row's
        // stale one (the row may predate this fire with an `info` from an ok probe).
        ? await this.enqueue(check, { ...state, severity, consecutive_failures: consecutive, incident_count: incidents }, repeated ? 'repeated' : 'fired', now, sourceUrl, client)
        : 0;
      await client.query('COMMIT');

      return shouldNotify ? { action: 'fired', deliveries, severity } : { action: 'suppressed', deliveries: 0, severity };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async states(): Promise<AdminAlertStateView[]> {
    const { rows } = await this.pool.query<StateRow>(`SELECT * FROM admin_alert_states ORDER BY key ASC`);
    return rows.map((row) => ({
      key: row.key,
      service: row.service,
      status: row.status,
      severity: row.severity,
      title: row.title,
      detail: row.detail,
      link: row.link,
      last_ok_at: row.last_ok_at,
      last_notified_at: row.last_notified_at,
      consecutive_failures: row.consecutive_failures,
      incidentCount: row.incident_count,
      since: row.first_failed_at ? new Date(row.first_failed_at).toISOString() : null,
      lastFailedAt: row.last_failed_at ? new Date(row.last_failed_at).toISOString() : null,
    }));
  }

  private async enqueue(check: MonitoringCheck, state: StateRow, kind: 'fired' | 'repeated' | 'resolved', now: Date, sourceUrl: string | null, q: AdminAlertTxQueryable): Promise<number> {
    const status = kind === 'resolved' ? 'RESOLVED' : kind === 'repeated' ? 'REPEATED INTERRUPTION' : check.status === 'missed' ? 'MISSED' : 'DOWN';
    const severity = kind === 'resolved' ? 'info' : state.severity;
    const since = state.first_failed_at ? new Date(state.first_failed_at).toISOString() : now.toISOString();
    const title = `[${severity.toUpperCase()}][${status}] ${check.service}: ${check.title}`;
    const lines = [
      `Service: ${check.service}`,
      `Check: ${check.key}`,
      `Status: ${status.toLowerCase()} (${check.status})`,
      `Severity: ${severity}`,
      `Detected (UTC): ${now.toISOString()}`,
      `Incident since (UTC): ${since}`,
      `Consecutive failing reports: ${state.consecutive_failures}`,
      check.detail ? `Detail: ${check.detail}` : '',
      check.link ? `Link: ${check.link}` : '',
      sourceUrl ? `Monitoring run: ${sourceUrl}` : '',
      `Guidance: ${recoveryGuidance(check.key, kind)}`,
    ].filter(Boolean);
    const payload: MessagePayloadJson = {
      template: `admin.alert.${kind}.v1`,
      subject: title,
      text: lines.join('\n'),
      data: { key: check.key, kind, severity, service: check.service },
      whatsapp: { kind: 'template', parameters: [title, lines.slice(0, 6).join('\n')] },
    };
    let count = 0;
    const nonce = `${kind}:${now.getTime()}`;
    if (this.deps.recipients.email && this.deps.availability.email) {
      const ok = await this.deps.notifications.enqueueDelivery({
        scope: 'admin',
        userId: null,
        notificationId: null,
        alertKey: check.key,
        channel: 'email',
        template: payload.template,
        recipient: this.deps.recipients.email,
        payload,
        nonce,
      }, q);
      if (ok) count += 1;
    }
    if (this.deps.recipients.whatsapp && this.deps.availability.whatsapp) {
      const ok = await this.deps.notifications.enqueueDelivery({
        scope: 'admin',
        userId: null,
        notificationId: null,
        alertKey: check.key,
        channel: 'whatsapp',
        template: payload.template,
        recipient: this.deps.recipients.whatsapp,
        payload,
        nonce,
      }, q);
      if (ok) count += 1;
    }
    return count;
  }
}

/** Operator guidance per check — where to look first. */
export function recoveryGuidance(key: string, kind: 'fired' | 'repeated' | 'resolved'): string {
  if (kind === 'resolved') return 'The check is passing again. Review the incident window for repeated interruptions.';
  switch (key) {
    case 'website':
      return 'Check the Vercel deployment (vercel.com dashboard) and DNS for www.veltrixeye.com; look for a failed production deploy.';
    case 'api_ready':
      return 'Open the Render service (render.com dashboard) and read the API logs; /api/health/ready returns 503 when the database is unreachable or migrations are pending.';
    case 'backup_schedule':
      return 'No run of .github/workflows/neon-r2-backup.yml started in the expected 02:00 UTC window. Open Actions and trigger it manually (workflow_dispatch), then check whether schedules are disabled (60-day inactivity).';
    case 'backup_workflow':
      return 'Open the failed run in GitHub Actions and read the failed step log; fix the cause and re-run. Do not treat backups as operational until a run logs "Recovery rehearsal passed".';
    case 'backup_r2_upload':
      return 'The upload/download verification failed: check R2 bucket credentials (R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY), bucket name and endpoint in the run log.';
    case 'backup_rehearsal':
      return 'The restore rehearsal failed: the uploaded archive may not be restorable. Read the rehearsal step output; do not delete older backups until a new rehearsal passes.';
    default:
      return 'Open the linked dashboard or run for details.';
  }
}
