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
 *   - claim with ONE atomic `UPDATE … FROM (SELECT … FOR UPDATE SKIP LOCKED)`
 *     statement, so the in-process ticker, the token-protected internal
 *     endpoint and sibling API instances can never double-send: a row is only
 *     returned as claimed if THIS call moved it to `processing`;
 *   - the lease is re-asserted immediately before every send and the send is
 *     skipped if the lease was lost, so a slow batch (or a slow provider) can
 *     never race a stale-row recovery into a second delivery;
 *   - a crashed worker's stale `processing` rows return to `pending` — unless
 *     their attempt budget is exhausted, in which case they dead-letter as
 *     `failed`/`stale`: the claim only ever takes rows with attempts left, so
 *     the `attempts <= max_attempts` CHECK can never abort a batch and one
 *     exhausted job can never block the queue;
 *   - transient failures retry with the same bounded exponential backoff and
 *     deterministic jitter; permanent failures and exhausted budgets dead-letter
 *     and can be replayed explicitly (`replayFailed`) by an operator;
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
  /**
   * Expired / exhausted rows moved straight to `failed` by the recovery pass
   * (lease lost on the final attempt, or channel unavailable on every attempt).
   */
  deadLettered: number;
  /** Claimed rows whose lease had already been taken over by another worker. */
  leaseLost: number;
}

export interface MessageReplayOptions {
  /** Only rows of this scope/channel (default: both). */
  scope?: 'user' | 'admin';
  channel?: 'email' | 'whatsapp';
  limit?: number;
}

export interface MessageReplayResult {
  /** Dead-lettered rows reset to `pending` with a fresh attempt budget. */
  replayed: number;
}

export interface MessageMaintenanceResult {
  recovered: number;
  requeued: number;
  deadLettered: number;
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

/** Operator-facing, PII-free explanations for rows dead-lettered by recovery. */
const STALE_EXHAUSTED_ERROR =
  'Lease expired with no attempts left: the worker that held this job never recorded an outcome. Dead-lettered; replay after fixing the cause.';
const LINGERING_EXHAUSTED_ERROR =
  'Attempt budget already exhausted while pending. Dead-lettered; replay after fixing the cause.';
const UNAVAILABLE_EXHAUSTED_ERROR =
  'Channel unavailable on every attempt (no configured provider at send time). Dead-lettered; replay once the provider is configured.';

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
      claimed: 0, delivered: 0, retried: 0, failed: 0, unavailable: 0, skipped: 0, recovered: 0, requeued: 0, deadLettered: 0, leaseLost: 0,
    };
    const recovery = await this.recoverStale();
    result.recovered = recovery.recovered;
    result.deadLettered += recovery.deadLettered;
    const requeue = await this.requeueUnavailable();
    result.requeued = requeue.requeued;
    result.deadLettered += requeue.deadLettered;

    const jobs = await this.claim(limit);
    result.claimed = jobs.length;
    for (const job of jobs) {
      const provider = this.providers.get(job.channel);
      if (!provider || !provider.configured) {
        await this.settle(job, result, { status: 'unavailable', category: 'configuration', error: provider ? 'provider not configured' : 'no provider registered' }, 'unavailable');
        continue;
      }
      if (job.scope === 'user' && job.channel === 'whatsapp' && this.options.maySendUserWhatsApp) {
        const allowed = await this.options
          .maySendUserWhatsApp(job)
          .catch(() => false); // fail closed: a consent lookup error never sends
        if (!allowed) {
          await this.settle(job, result, { status: 'skipped', category: 'consent', error: 'recipient consent withdrawn or number unverified' }, 'skipped');
          continue;
        }
      }
      // Re-assert the lease immediately before the (potentially slow) send. The
      // per-job timeout is far shorter than the lease, so once this succeeds no
      // other worker can recover the row while the provider call is in flight.
      if (!(await this.renewLease(job))) {
        result.leaseLost += 1;
        continue;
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
          await this.settle(job, result, { status: 'delivered', category: 'none', error: null, provider, outcome, delivered: true }, 'delivered');
          break;
        case 'permanent':
          await this.settle(job, result, { status: 'failed', category: outcome.failureCategory ?? 'permanent', error, provider, outcome }, 'failed');
          break;
        case 'unavailable':
          await this.settle(job, result, { status: 'unavailable', category: 'configuration', error, provider, outcome }, 'unavailable');
          break;
        default: {
          // retryable / timeout / unknown — `job.attempts` includes this try.
          const attempts = job.attempts;
          if (attempts >= job.max_attempts) {
            await this.settle(job, result, { status: 'failed', category: outcome.failureCategory ?? 'unknown', error, provider, outcome }, 'failed');
          } else {
            const delay = backoffDelayMs({ attempts, policy: this.options.policy, idempotencyKey: job.idempotency_key });
            await this.settle(job, result, { status: 'pending', category: outcome.failureCategory ?? 'unknown', error, provider, outcome, nextAttemptInMs: delay }, 'retried');
          }
        }
      }
    }
    return result;
  }

  async runMaintenance(options: { retentionDays: number; monitoringRetentionDays: number }): Promise<MessageMaintenanceResult> {
    const recovery = await this.recoverStale();
    const requeue = await this.requeueUnavailable();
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
    return {
      recovered: recovery.recovered,
      requeued: requeue.requeued,
      deadLettered: recovery.deadLettered + requeue.deadLettered,
      deleted,
      monitoringDeleted,
      depth: await this.depth(),
    };
  }

  /**
   * Operator replay for dead-lettered rows whose failure is recoverable
   * (timeout, transient, unknown, stale, configuration — e.g. after a provider
   * credential rotation). Permanent rejections (bad recipient, unapproved
   * template) are NOT replayed: the same request would fail again.
   */
  async replayFailed(options: MessageReplayOptions = {}): Promise<MessageReplayResult> {
    const limit = Math.max(1, Math.min(1000, Math.trunc(options.limit ?? 500)));
    const params: unknown[] = [];
    const where = ["status = 'failed'", "failure_category IN ('timeout', 'transient', 'unknown', 'stale', 'configuration')"];
    if (options.scope) { params.push(options.scope); where.push(`scope = $${params.length}`); }
    if (options.channel) { params.push(options.channel); where.push(`channel = $${params.length}`); }
    params.push(limit);
    const { rowCount } = await this.pool.query(
      `UPDATE message_deliveries
          SET status = 'pending', attempts = 0, failure_category = 'none', last_error = NULL,
              next_attempt_at = now(), locked_at = NULL, locked_by = NULL
        WHERE id IN (
          SELECT id FROM message_deliveries WHERE ${where.join(' AND ')}
          ORDER BY created_at ASC LIMIT $${params.length}
        )`,
      params,
    );
    return { replayed: rowCount ?? 0 };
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

  /**
   * Lease expiry, for any worker's stale rows:
   *  1. `processing` past the lease with attempts left → back to `pending`;
   *  2. `processing` past the lease with NO attempts left → `failed`/`stale`.
   *     Returning these to `pending` would make the next claim write
   *     `attempts + 1 > max_attempts`, which the table CHECK rejects — and that
   *     one row would abort every subsequent batch (reproduced in review);
   *  3. `pending` with no attempts left (only older code could leave these) →
   *     `failed`/`stale`, so they cannot linger unclaimable forever.
   * Dead-lettered rows keep a `stale` category and are replayable.
   */
  private async recoverStale(): Promise<{ recovered: number; deadLettered: number }> {
    const lease = String(Math.max(1_000, Math.trunc(this.options.policy.leaseMs)));
    const { rowCount } = await this.pool.query(
      `UPDATE message_deliveries
          SET status = 'pending',
              locked_at = NULL,
              locked_by = NULL,
              failure_category = 'stale',
              next_attempt_at = now()
        WHERE status = 'processing'
          AND locked_at < now() - ($1 || ' milliseconds')::interval
          AND attempts < max_attempts`,
      [lease],
    );
    const expired = await this.pool.query(
      `UPDATE message_deliveries
          SET status = 'failed',
              failure_category = 'stale',
              last_error = $2,
              locked_at = NULL,
              locked_by = NULL
        WHERE status = 'processing'
          AND locked_at < now() - ($1 || ' milliseconds')::interval
          AND attempts >= max_attempts`,
      [lease, STALE_EXHAUSTED_ERROR],
    );
    const lingering = await this.pool.query(
      `UPDATE message_deliveries
          SET status = 'failed',
              failure_category = 'stale',
              last_error = $1,
              locked_at = NULL,
              locked_by = NULL
        WHERE status = 'pending'
          AND attempts >= max_attempts`,
      [LINGERING_EXHAUSTED_ERROR],
    );
    const deadLettered = (expired.rowCount ?? 0) + (lingering.rowCount ?? 0);
    if (deadLettered > 0) {
      this.logger().warn('message delivery dead-lettered (attempt budget exhausted before an outcome was recorded)', {
        expired: expired.rowCount ?? 0,
        lingering: lingering.rowCount ?? 0,
      });
    }
    return { recovered: rowCount ?? 0, deadLettered };
  }

  /**
   * A channel that was missing at send time (`unavailable`) is store-and-
   * forward: once a provider exists the rows go back to `pending` — but only
   * while they have attempts left. Rows that spent their whole budget finding
   * no provider dead-letter as `failed`/`configuration` (replayable) instead of
   * becoming unclaimable `pending` rows.
   */
  private async requeueUnavailable(): Promise<{ requeued: number; deadLettered: number }> {
    const configured = this.providers.configuredChannels().filter((c): c is 'email' | 'whatsapp' => c === 'email' || c === 'whatsapp');
    if (configured.length === 0) return { requeued: 0, deadLettered: 0 };
    const { rowCount } = await this.pool.query(
      `UPDATE message_deliveries
          SET status = 'pending', next_attempt_at = now()
        WHERE status = 'unavailable' AND channel = ANY($1::text[]) AND attempts < max_attempts`,
      [configured],
    );
    const exhausted = await this.pool.query(
      `UPDATE message_deliveries
          SET status = 'failed',
              failure_category = 'configuration',
              last_error = $2,
              locked_at = NULL,
              locked_by = NULL
        WHERE status = 'unavailable' AND channel = ANY($1::text[]) AND attempts >= max_attempts`,
      [configured, UNAVAILABLE_EXHAUSTED_ERROR],
    );
    return { requeued: rowCount ?? 0, deadLettered: exhausted.rowCount ?? 0 };
  }

  private async claim(limit: number): Promise<MessageJobRow[]> {
    // ONE statement: the rows the CTE locks are the rows this UPDATE moves to
    // `processing`, and RETURNING only yields rows THIS call claimed. A second
    // worker running the same statement concurrently either skips the locked
    // rows or finds them already `processing` — it never receives them.
    const { rows } = await this.pool.query<MessageJobRow>(
      `WITH picked AS (
         SELECT id FROM message_deliveries
          WHERE status = 'pending' AND next_attempt_at <= now()
            -- Never push attempts past max_attempts (table CHECK): an
            -- exhausted row would abort this whole statement.
            AND attempts < max_attempts
          ORDER BY next_attempt_at ASC, created_at ASC
          LIMIT $1
          FOR UPDATE SKIP LOCKED
       )
       UPDATE message_deliveries m
          SET status = 'processing', locked_at = now(), locked_by = $2, attempts = m.attempts + 1
         FROM picked
        WHERE m.id = picked.id
       RETURNING m.id, m.scope, m.user_id, m.notification_id, m.alert_key, m.channel, m.template,
                 m.idempotency_key, m.payload, m.recipient, m.status, m.attempts, m.max_attempts,
                 m.locked_by, m.created_at`,
      [limit, this.workerId],
    );
    return rows;
  }

  /** Lease re-assertion: true only while this worker still owns the row. */
  private async renewLease(job: MessageJobRow): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE message_deliveries SET locked_at = now()
        WHERE id = $1 AND locked_by = $2 AND status = 'processing'`,
      [job.id, this.workerId],
    );
    return rowCount === 1;
  }

  /**
   * Write the outcome and count it — but only if this worker still owns the
   * row. A finish that lost its lease is a no-op and is counted as `leaseLost`
   * so worker metrics never report an outcome that was not recorded.
   */
  private async settle(
    job: MessageJobRow,
    result: MessageRunResult,
    args: Parameters<MessageDispatcher['finish']>[1],
    counter: 'delivered' | 'retried' | 'failed' | 'unavailable' | 'skipped',
  ): Promise<void> {
    if (await this.finish(job, args)) result[counter] += 1;
    else result.leaseLost += 1;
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
  ): Promise<boolean> {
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
              -- Verification codes are useless once the job is terminal: never
              -- keep the plaintext code (template parameters AND body text) in
              -- the outbox payload for retention.
              payload = CASE
                WHEN $2 IN ('delivered', 'failed', 'skipped', 'unavailable')
                 AND payload->'whatsapp'->>'templateRole' = 'verification'
                THEN jsonb_set(
                       jsonb_set(payload, '{whatsapp,parameters}', '["[redacted]"]'::jsonb, true),
                       '{text}', '"[redacted]"'::jsonb, true)
                ELSE payload END,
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
    if (rowCount === 0) return false; // lease lost: another worker recovered and owns this job
    if (args.status === 'failed') {
      this.logger().warn('message delivery dead-lettered', {
        jobId: job.id,
        scope: job.scope,
        channel: job.channel,
        template: job.template,
        category: args.category,
      });
    }
    return true;
  }

  private scrub(text: string): string {
    const base = text.slice(0, 600);
    return this.options.redact ? this.options.redact(base) : base;
  }

  private logger(): DeliveryWorkerLogger {
    return this.options.logger ?? NOOP_LOGGER;
  }
}

