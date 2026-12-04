import type pg from 'pg';
import { backoffDelayMs, type DeliveryRetryPolicy, type DeliveryWorkerLogger } from './worker.js';
import type { NotificationProviderRegistry } from './provider.js';
import type { MessageSendRequest } from './message-types.js';

/**
 * The shared outbox dispatcher for `message_deliveries`.
 *
 * One engine, two audiences:
 *   scope = 'user'  → a user's email/WhatsApp copy of a `notifications` row.
 *                     The recipient is re-authorised at SEND time: if the user
 *                     withdrew consent (or the number is no longer verified)
 *                     while the job was queued, the job is `skipped`, not sent.
 *   scope = 'admin' → an operator alert. No consent check (the operator
 *                     configured the destination), same retries and ledger.
 *
 * Reliability rules (mirrors the M7.3 alert outbox):
 *   - claim with `FOR UPDATE SKIP LOCKED` under a lease, so the in-process
 *     ticker and the token-protected internal endpoint never double-send;
 *   - a crashed worker's stale `processing` rows return to `pending`;
 *   - transient failures retry with the same bounded exponential backoff and
 *     deterministic jitter; permanent failures and exhausted budgets dead-letter;
 *   - a job whose channel has no configured provider is `unavailable` (honest,
 *     never `delivered`) and is re-queued once a provider exists;
 *   - every attempt records provider, upstream id, HTTP code and a redacted,
 *     bounded error string. Recipients and provider bodies never reach logs.
 */

export type MessageQueryable = Pick<pg.Pool, 'query'>;

export interface MessageJobRow {
  id: string;
  scope: 'user' | 'admin';
  user_id: string | null;
  notification_id: string | null;
  alert_key: string | null;
  channel: 'email' | 'whatsapp';
  template: string;
  idempotency_key: string;
  payload: MessagePayloadJson;
  recipient: string;
  status: string;
  attempts: number;
  max_attempts: number;
  locked_by: string | null;
  created_at: Date;
}

export interface MessagePayloadJson {
  template: string;
  subject: string;
  text: string;
  data?: Record<string, unknown>;
  whatsapp?: MessageSendRequest['payload']['whatsapp'];
}

export interface MessageRunResult {
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
  unavailable: number;
  skipped: number;
  recovered: number;
  requeued: number;
}

export interface MessageMaintenanceResult {
  recovered: number;
  requeued: number;
  deleted: number;
  monitoringDeleted: number;
  depth: Record<'pending' | 'processing' | 'delivered' | 'failed' | 'unavailable' | 'skipped', number>;
}

export interface MessageDispatcherOptions {
  policy: DeliveryRetryPolicy;
  /** True when the user-scope WhatsApp job may still be sent (consent + verified). */
  maySendUserWhatsApp?: (job: MessageJobRow) => Promise<boolean>;
  logger?: DeliveryWorkerLogger;
  redact?: (text: string) => string;
  /** Overridable for tests. */
  now?: () => Date;
}

const NOOP_LOGGER: DeliveryWorkerLogger = { info() {}, warn() {}, error() {} };

export class MessageDispatcher {
  private readonly workerId = `msg-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;

  constructor(
    private readonly pool: MessageQueryable,
    private readonly providers: NotificationProviderRegistry,
    private readonly options: MessageDispatcherOptions,
  ) {}

  /** One batch: recover stale → re-queue unavailable whose provider now exists → claim → send. */
  async runOnce(batchSize?: number): Promise<MessageRunResult> {
    const limit = Math.max(1, Math.min(200, Math.trunc(batchSize ?? this.options.policy.batchSize)));
    const result: MessageRunResult = {
      claimed: 0, delivered: 0, retried: 0, failed: 0, unavailable: 0, skipped: 0, recovered: 0, requeued: 0,
    };
    result.recovered = await this.recoverStale();
    result.requeued = await this.requeueUnavailable();

    const jobs = await this.claim(limit);
    result.claimed = jobs.length;
    for (const job of jobs) {
      const provider = this.providers.get(job.channel);
      if (!provider || !provider.configured) {
        await this.finish(job, { status: 'unavailable', category: 'configuration', error: provider ? 'provider not configured' : 'no provider registered' });
        result.unavailable += 1;
        continue;
      }
      if (job.scope === 'user' && job.channel === 'whatsapp' && this.options.maySendUserWhatsApp) {
        const allowed = await this.options
          .maySendUserWhatsApp(job)
          .catch(() => false); // fail closed: a consent lookup error never sends
        if (!allowed) {
          await this.finish(job, { status: 'skipped', category: 'consent', error: 'recipient consent withdrawn or number unverified' });
          result.skipped += 1;
          continue;
        }
      }
      const request: MessageSendRequest = {
        jobId: job.id,
        idempotencyKey: job.idempotency_key,
        channel: job.channel,
        recipient: job.recipient,
        template: job.template,
        payload: {
          template: job.payload.template,
          subject: job.payload.subject,
          text: job.payload.text,
          data: job.payload.data ?? {},
          whatsapp: job.payload.whatsapp,
        },
        // `job.attempts` already counts the claim that is being executed.
        attempt: job.attempts,
        timeoutMs: this.options.policy.timeoutMs,
      };
      let outcome;
      try {
        outcome = await provider.send(request);
      } catch (err) {
        outcome = { outcome: 'retryable' as const, failureCategory: 'unknown' as const, error: 'provider threw' };
        void err;
      }
      const error = outcome.error ? this.scrub(outcome.error) : null;
      switch (outcome.outcome) {
        case 'delivered':
          await this.finish(job, { status: 'delivered', category: 'none', error: null, provider, outcome, delivered: true });
          result.delivered += 1;
          break;
        case 'permanent':
          await this.finish(job, { status: 'failed', category: outcome.failureCategory ?? 'permanent', error, provider, outcome });
          result.failed += 1;
          break;
        case 'unavailable':
          await this.finish(job, { status: 'unavailable', category: 'configuration', error, provider, outcome });
          result.unavailable += 1;
          break;
        default: {
          // retryable / timeout / unknown — `job.attempts` includes this try.
          const attempts = job.attempts;
          if (attempts >= job.max_attempts) {
            await this.finish(job, { status: 'failed', category: outcome.failureCategory ?? 'unknown', error, provider, outcome });
            result.failed += 1;
          } else {
            const delay = backoffDelayMs({ attempts, policy: this.options.policy, idempotencyKey: job.idempotency_key });
            await this.finish(job, { status: 'pending', category: outcome.failureCategory ?? 'unknown', error, provider, outcome, nextAttemptInMs: delay });
            result.retried += 1;
          }
        }
      }
    }
    return result;
  }

  async runMaintenance(options: { retentionDays: number; monitoringRetentionDays: number }): Promise<MessageMaintenanceResult> {
    const recovered = await this.recoverStale();
    const requeued = await this.requeueUnavailable();
    const deleted = await this.pool
      .query(
        `DELETE FROM message_deliveries
          WHERE status IN ('delivered', 'failed', 'skipped', 'unavailable')
            AND updated_at < now() - ($1 || ' days')::interval`,
        [String(Math.max(1, Math.trunc(options.retentionDays)))],
      )
      .then((r) => r.rowCount ?? 0);
    const monitoringDeleted = await this.pool
      .query(`DELETE FROM monitoring_checks WHERE checked_at < now() - ($1 || ' days')::interval`, [
        String(Math.max(1, Math.trunc(options.monitoringRetentionDays))),
      ])
      .then((r) => r.rowCount ?? 0);
    return { recovered, requeued, deleted, monitoringDeleted, depth: await this.depth() };
  }

  async depth(): Promise<MessageMaintenanceResult['depth']> {
    const { rows } = await this.pool.query<{ status: string; n: string }>(
      `SELECT status, count(*)::text AS n FROM message_deliveries GROUP BY status`,
    );
    const depth = { pending: 0, processing: 0, delivered: 0, failed: 0, unavailable: 0, skipped: 0 };
    for (const row of rows) {
      if (row.status in depth) depth[row.status as keyof typeof depth] = Number(row.n);
    }
    return depth;
  }

  private async recoverStale(): Promise<number> {
    const { rowCount } = await this.pool.query(
      `UPDATE message_deliveries
          SET status = 'pending',
              locked_at = NULL,
              locked_by = NULL,
              failure_category = 'stale',
              next_attempt_at = now()
        WHERE status = 'processing'
          AND locked_at < now() - ($1 || ' milliseconds')::interval`,
      [String(Math.max(1_000, Math.trunc(this.options.policy.leaseMs)))],
    );
    return rowCount ?? 0;
  }

  private async requeueUnavailable(): Promise<number> {
    const configured = this.providers.configuredChannels().filter((c): c is 'email' | 'whatsapp' => c === 'email' || c === 'whatsapp');
    if (configured.length === 0) return 0;
    const { rowCount } = await this.pool.query(
      `UPDATE message_deliveries
          SET status = 'pending', next_attempt_at = now()
        WHERE status = 'unavailable' AND channel = ANY($1::text[])`,
      [configured],
    );
    return rowCount ?? 0;
  }

  private async claim(limit: number): Promise<MessageJobRow[]> {
    const { rows } = await this.pool.query<MessageJobRow>(
      `SELECT id, scope, user_id, notification_id, alert_key, channel, template, idempotency_key,
              payload, recipient, status, attempts, max_attempts, locked_by, created_at
         FROM message_deliveries
        WHERE status = 'pending' AND next_attempt_at <= now()
        ORDER BY next_attempt_at ASC, created_at ASC
        LIMIT $1
        FOR UPDATE SKIP LOCKED`,
      [limit],
    );
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    await this.pool.query(
      `UPDATE message_deliveries
          SET status = 'processing', locked_at = now(), locked_by = $2, attempts = attempts + 1
        WHERE id = ANY($1::uuid[]) AND status = 'pending'`,
      [ids, this.workerId],
    );
    return rows.map((row) => ({ ...row, attempts: row.attempts + 1 }));
  }

  private async finish(
    job: MessageJobRow,
    args: {
      status: 'delivered' | 'failed' | 'unavailable' | 'skipped' | 'pending';
      category: string;
      error: string | null;
      provider?: { name: string };
      outcome?: { providerMessageId?: string | null; providerResponseCode?: string | null };
      nextAttemptInMs?: number;
      delivered?: boolean;
    },
  ): Promise<void> {
    // `attempts` was already incremented by the claim; the lease owner check
    // makes a lost lease a no-op instead of overwriting another worker's result.
    const { rowCount } = await this.pool.query(
      `UPDATE message_deliveries
          SET status = $2,
              failure_category = $3,
              last_error = $4,
              provider = COALESCE($5, provider),
              provider_message_id = COALESCE($6, provider_message_id),
              provider_response_code = COALESCE($7, provider_response_code),
              next_attempt_at = CASE WHEN $2 = 'pending' THEN now() + ($8 || ' milliseconds')::interval ELSE next_attempt_at END,
              delivered_at = CASE WHEN $9 THEN now() ELSE delivered_at END,
              locked_at = NULL,
              locked_by = NULL
        WHERE id = $1 AND locked_by = $10`,
      [
        job.id,
        args.status,
        args.category,
        args.error ? args.error.slice(0, 600) : null,
        args.provider?.name ?? null,
        args.outcome?.providerMessageId ?? null,
        args.outcome?.providerResponseCode ?? null,
        String(Math.max(0, Math.trunc(args.nextAttemptInMs ?? 0))),
        args.delivered === true,
        this.workerId,
      ],
    );
    if (rowCount === 0) return; // lease lost: another worker recovered and owns this job
    if (args.status === 'failed') {
      this.logger().warn('message delivery dead-lettered', {
        jobId: job.id,
        scope: job.scope,
        channel: job.channel,
        template: job.template,
        category: args.category,
      });
    }
  }

  private scrub(text: string): string {
    const base = text.slice(0, 600);
    return this.options.redact ? this.options.redact(base) : base;
  }

  private logger(): DeliveryWorkerLogger {
    return this.options.logger ?? NOOP_LOGGER;
  }
}

