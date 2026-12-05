/**
 * Review follow-up for PR #168 — outbox concurrency and atomicity guarantees.
 * Deterministic: every interleaving is driven by explicit promises (a parked
 * provider call), never by sleeps.
 *
 * H1  The claim is ONE statement (`WITH picked AS (… FOR UPDATE SKIP LOCKED)
 *     UPDATE … FROM picked … RETURNING`), so two dispatchers never both
 *     receive a row: while worker A holds a row in `processing`, worker B's
 *     batch claims nothing; and two batches started at the same instant split
 *     the queue with no overlap.
 * M4  A worker whose send outlives its lease cannot finish the row: once
 *     another dispatcher recovered it, the stale worker's `finish()` is a
 *     no-op (owner-scoped UPDATE) and the lease re-assertion before the send
 *     refuses a row that was already taken over (counted as `leaseLost`).
 * L1  Verification codes are redacted from the stored payload on terminal
 *     states — and NOT on a retry (the code must still be sendable).
 * L6  A superseded verification code is refused at send time by the consent
 *     gate (digest mismatch), never delivered.
 * L10 `replayFailed` re-enqueues recoverable failures only, honouring the
 *     scope/channel/limit filters; permanent rejections are left alone.
 * R1  (second review) A row whose lease expires on its FINAL attempt must not
 *     return to `pending`: the claim would push `attempts` past
 *     `max_attempts`, the table CHECK rejects the whole statement and every
 *     later batch fails. Such rows dead-letter as `failed`/`stale`, the claim
 *     only takes rows with attempts left, and one exhausted job can never
 *     block the queue.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { startEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';
import {
  MessageDispatcher,
  PhoneVerificationService,
  UserNotificationService,
  createNotificationProviderRegistry,
  createPool,
  runMigrations,
  MIGRATIONS_DIR,
  DEFAULT_DELIVERY_RETRY_POLICY,
  type NotificationProvider,
  type NotificationSendRequest,
  type NotificationSendResult,
} from '../src/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const port = 5487;
let stop: () => Promise<void>;
let pool: pg.Pool;

type Behaviour = (req: NotificationSendRequest) => NotificationSendResult | Promise<NotificationSendResult>;

function fakeProvider(channel: 'email' | 'whatsapp', behaviour: Behaviour): NotificationProvider & { sent: NotificationSendRequest[] } {
  const sent: NotificationSendRequest[] = [];
  return {
    channel,
    name: `fake-${channel}`,
    configured: true,
    sent,
    describe: () => ({ channel, fake: true }),
    async send(request) {
      sent.push(request);
      return behaviour(request);
    },
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const hex64 = () => randomBytes(32).toString('hex');

interface RawJob {
  scope?: 'admin' | 'user';
  userId?: string | null;
  channel?: 'email' | 'whatsapp';
  template?: string;
  recipient?: string;
  payload?: Record<string, unknown>;
  status?: 'pending' | 'processing' | 'delivered' | 'failed' | 'unavailable' | 'skipped';
  attempts?: number;
  failureCategory?: string;
  lockedBy?: string;
  createdAt?: Date;
}

async function enqueueRaw(job: RawJob = {}): Promise<string> {
  const scope = job.scope ?? 'admin';
  const status = job.status ?? 'pending';
  const attempts = job.attempts ?? (status === 'pending' ? 0 : 5);
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO message_deliveries
       (scope, user_id, notification_id, alert_key, channel, template, idempotency_key, payload, recipient,
        status, attempts, max_attempts, failure_category, locked_by, locked_at, created_at)
     VALUES ($1, $2, NULL, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, 5, $11, $12,
             CASE WHEN $12::text IS NULL THEN NULL ELSE now() END, COALESCE($13, now()))
     RETURNING id`,
    [
      scope,
      scope === 'user' ? (job.userId ?? null) : null,
      `test-${hex64().slice(0, 8)}`,
      job.channel ?? 'email',
      job.template ?? 'test.template.v1',
      hex64(),
      JSON.stringify(job.payload ?? { template: 'test.template.v1', subject: 's', text: 'b', data: {} }),
      job.recipient ?? `ops-${hex64().slice(0, 8)}@example.test`,
      status,
      attempts,
      job.failureCategory ?? (status === 'failed' ? 'timeout' : 'none'),
      job.lockedBy ?? null,
      job.createdAt ?? new Date(),
    ],
  );
  return rows[0]!.id;
}

async function makeUser(): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', 'Racer') RETURNING id`,
    [`${hex64().slice(0, 12)}@example.test`],
  );
  return rows[0]!.id;
}

async function row(id: string) {
  const { rows } = await pool.query<{ status: string; attempts: number; locked_by: string | null; failure_category: string; last_error: string | null; payload: { whatsapp?: { parameters?: string[]; templateRole?: string } } }>(
    `SELECT status, attempts, locked_by, failure_category, last_error, payload FROM message_deliveries WHERE id = $1`,
    [id],
  );
  return rows[0]!;
}

function dispatcher(registry: ReturnType<typeof createNotificationProviderRegistry>, options: { leaseMs?: number; maySendUserWhatsApp?: (job: { id: string; user_id: string | null; template: string; recipient: string; payload: { whatsapp?: { kind: string; codeHash?: string } } }) => Promise<boolean> } = {}) {
  return new MessageDispatcher(pool, registry, {
    policy: { ...DEFAULT_DELIVERY_RETRY_POLICY, ...(options.leaseMs ? { leaseMs: options.leaseMs } : {}) },
    maySendUserWhatsApp: options.maySendUserWhatsApp as never,
  });
}

describe('review follow-up — outbox concurrency and atomicity', () => {
  let drain: ReturnType<typeof createNotificationProviderRegistry>;

  before(async () => {
    const dataDir = path.join(REPO_ROOT, '.test', 'pg-dispatcher-race');
    rmSync(dataDir, { recursive: true, force: true });
    const db = await startEmbeddedPostgres({ dataDir, port, user: 'test', password: randomBytes(16).toString('hex'), database: 'veltrixeye_dispatcher' });
    stop = db.stop;
    pool = createPool({ databaseUrl: db.dbUrl });
    await runMigrations(pool, MIGRATIONS_DIR);
    drain = createNotificationProviderRegistry();
    drain.register(fakeProvider('email', () => ({ outcome: 'delivered' })));
    drain.register(fakeProvider('whatsapp', () => ({ outcome: 'delivered' })));
  }, { timeout: 180_000 });

  after(async () => {
    await pool?.end();
    await stop?.();
  });

  test('H1: a row held in `processing` by worker A is invisible to worker B; it is sent exactly once', async () => {
    const id = await enqueueRaw();
    const parked = deferred();
    const release = deferred();
    const provider = fakeProvider('email', async (req) => {
      if (req.jobId === id) {
        parked.resolve();
        await release.promise;
      }
      return { outcome: 'delivered', providerMessageId: `m-${req.jobId}` };
    });
    const registry = createNotificationProviderRegistry();
    registry.register(provider);
    const a = dispatcher(registry);
    const b = dispatcher(registry);

    const runA = a.runOnce(25);
    await parked.promise; // A has claimed the row and is inside the provider call
    assert.equal((await row(id)).status, 'processing');
    const resultB = await b.runOnce(25);
    assert.equal(resultB.claimed, 0, 'B must not claim a row A holds');
    assert.equal(resultB.leaseLost, 0);
    assert.equal(provider.sent.length, 1, 'no second send while A is in flight');
    release.resolve();
    const resultA = await runA;
    assert.equal(resultA.claimed, 1);
    assert.equal(resultA.delivered, 1);
    assert.equal(resultA.leaseLost, 0);
    assert.equal(provider.sent.length, 1, 'exactly one send for the row');
    const final = await row(id);
    assert.equal(final.status, 'delivered');
    assert.equal(final.attempts, 1, 'claimed once');
    assert.equal(final.locked_by, null);
  });

  test('H1: two batches started at the same instant split the queue with no overlap and no duplicates', async () => {
    const ids = new Set<string>();
    for (let i = 0; i < 12; i += 1) ids.add(await enqueueRaw());
    // Alternate providers so each worker's sends are attributable.
    const sentA: string[] = [];
    const sentB: string[] = [];
    const registryA = createNotificationProviderRegistry();
    registryA.register(fakeProvider('email', (req) => {
      sentA.push(req.jobId);
      return { outcome: 'delivered' };
    }));
    const registryB = createNotificationProviderRegistry();
    registryB.register(fakeProvider('email', (req) => {
      sentB.push(req.jobId);
      return { outcome: 'delivered' };
    }));
    const [resultA, resultB] = await Promise.all([dispatcher(registryA).runOnce(12), dispatcher(registryB).runOnce(12)]);
    assert.equal(resultA.claimed + resultB.claimed, ids.size, 'every row is claimed by exactly one worker');
    const all = [...sentA, ...sentB];
    assert.equal(all.length, ids.size, 'every row is sent exactly once');
    assert.equal(new Set(all).size, ids.size, 'no row was sent by both workers');
    for (const id of ids) {
      const r = await row(id);
      assert.equal(r.status, 'delivered');
      assert.equal(r.attempts, 1, `row ${id} was claimed exactly once`);
    }
  });

  test('M4: a send that outlives the lease is recovered by another worker, and the stale worker cannot overwrite the outcome', async () => {
    const id = await enqueueRaw();
    const parked = deferred();
    const release = deferred();
    let calls = 0;
    const provider = fakeProvider('email', async (req) => {
      calls += 1;
      if (calls === 1) {
        parked.resolve();
        await release.promise;
        return { outcome: 'permanent', failureCategory: 'permanent', error: 'stale worker: late provider rejection' };
      }
      return { outcome: 'delivered', providerMessageId: `fresh-${req.jobId}` };
    });
    const registry = createNotificationProviderRegistry();
    registry.register(provider);
    const a = dispatcher(registry, { leaseMs: 1_000 });
    const b = dispatcher(registry, { leaseMs: 1_000 });

    const runA = a.runOnce(25);
    await parked.promise; // A holds the row; its lease clock is running
    // Time passes beyond the lease while the provider call is still pending.
    await pool.query(`UPDATE message_deliveries SET locked_at = now() - interval '1 hour' WHERE id = $1`, [id]);
    const resultB = await b.runOnce(25);
    assert.equal(resultB.recovered, 1, 'B recovers the stale row first');
    assert.equal(resultB.claimed, 1);
    assert.equal(resultB.delivered, 1);
    assert.equal((await row(id)).status, 'delivered');
    assert.equal((await row(id)).attempts, 2, 'A\'s claim + B\'s claim');
    release.resolve();
    const resultA = await runA;
    assert.equal(resultA.delivered + resultA.failed, 0, 'A\'s late outcome is not recorded');
    assert.equal(resultA.leaseLost, 1, 'A reports the lost lease instead of a fake outcome');
    const final = await row(id);
    assert.equal(final.status, 'delivered', 'A\'s finish() is a no-op: B owns the outcome');
    assert.equal(final.failure_category, 'none');
    assert.equal(final.locked_by, null);
    assert.equal(calls, 2, 'at-least-once: the provider was called by both workers (documented semantics)');
  });

  test('M4: a lease taken over between claim and send is detected by the pre-send re-assertion (leaseLost, no send)', async () => {
    const user = await makeUser();
    const id = await enqueueRaw({ scope: 'user', userId: user, channel: 'whatsapp', template: 'user.announcement.v1', recipient: '+15555550123' });
    const provider = fakeProvider('whatsapp', () => ({ outcome: 'delivered' }));
    const registry = createNotificationProviderRegistry();
    registry.register(provider);
    const b = dispatcher(registry, { leaseMs: 1_000 });
    let gateCalls = 0;
    const a = dispatcher(registry, {
      leaseMs: 1_000,
      maySendUserWhatsApp: async () => {
        gateCalls += 1;
        // Between A's claim and A's pre-send lease re-assertion, the lease
        // expires and B recovers + delivers the row.
        await pool.query(`UPDATE message_deliveries SET locked_at = now() - interval '1 hour' WHERE id = $1`, [id]);
        const resultB = await b.runOnce(25);
        assert.equal(resultB.recovered, 1);
        assert.equal(resultB.delivered, 1);
        return true;
      },
    });
    const resultA = await a.runOnce(25);
    assert.equal(gateCalls, 1);
    assert.equal(resultA.claimed, 1);
    assert.equal(resultA.leaseLost, 1, 'A notices it no longer owns the row');
    assert.equal(resultA.delivered, 0);
    assert.equal(resultA.skipped, 0);
    assert.equal(provider.sent.length, 1, 'only B sent');
    const final = await row(id);
    assert.equal(final.status, 'delivered');
    assert.equal(final.attempts, 2);
    assert.equal(final.locked_by, null);
  });

  test('R1: a lease lost on the final attempt dead-letters instead of blocking the queue; the dispatcher keeps working and the row stays replayable', async () => {
    await drainQueue();
    // A worker claimed this row on its last attempt (attempts 4 → 5) and died
    // before recording an outcome; its lease has long expired.
    const exhausted = await enqueueRaw({ status: 'processing', attempts: 5, lockedBy: 'dead-worker' });
    await pool.query(`UPDATE message_deliveries SET locked_at = now() - interval '1 hour' WHERE id = $1`, [exhausted]);
    // An unrelated, perfectly healthy notification.
    const healthy = await enqueueRaw();
    const provider = fakeProvider('email', () => ({ outcome: 'delivered' }));
    const registry = createNotificationProviderRegistry();
    registry.register(provider);
    const d = dispatcher(registry);

    // Before the fix this call threw 23514 (attempts <= max_attempts) on every run.
    const first = await d.runOnce(25);
    assert.deepEqual(first, { claimed: 1, delivered: 1, retried: 0, failed: 0, unavailable: 0, skipped: 0, recovered: 0, requeued: 0, deadLettered: 1, leaseLost: 0 });
    const dead = await row(exhausted);
    assert.equal(dead.status, 'failed');
    assert.equal(dead.failure_category, 'stale');
    assert.equal(dead.attempts, 5, 'the budget is not exceeded');
    assert.equal(dead.locked_by, null);
    assert.match(dead.last_error ?? '', /Lease expired with no attempts left/);
    assert.equal(JSON.stringify(dead).includes('dead-worker'), false, 'no worker id in the ledger');
    assert.equal((await row(healthy)).status, 'delivered', 'the healthy notification is delivered in the same run');
    assert.equal(provider.sent.length, 1);

    // The queue keeps working: nothing to do, and nothing throws.
    const second = await d.runOnce(25);
    assert.equal(second.claimed, 0);
    assert.equal(second.deadLettered, 0);
    assert.equal(second.recovered, 0);
    const depth = await d.depth();
    assert.equal(depth.pending + depth.processing + depth.unavailable, 0, 'nothing is left in flight');
    assert.equal(depth.delivered >= 1 && depth.failed >= 1, true);

    // The dead-lettered row is not lost: an operator can replay it (category
    // `stale` is recoverable) and the next batch delivers it.
    assert.deepEqual(await d.replayFailed({ scope: 'admin', channel: 'email' }), { replayed: 1 });
    const third = await d.runOnce(25);
    assert.equal(third.claimed, 1);
    assert.equal(third.delivered, 1);
    assert.equal((await row(exhausted)).status, 'delivered');
    assert.equal((await row(exhausted)).attempts, 1, 'fresh budget after the replay');
  });

  test('R1: an expired row with attempts left is still recovered to pending and delivered (ordinary stale recovery unchanged)', async () => {
    await drainQueue();
    const stale = await enqueueRaw({ status: 'processing', attempts: 2, lockedBy: 'slow-worker' });
    await pool.query(`UPDATE message_deliveries SET locked_at = now() - interval '1 hour' WHERE id = $1`, [stale]);
    const healthy = await enqueueRaw();
    const registry = createNotificationProviderRegistry();
    registry.register(fakeProvider('email', () => ({ outcome: 'delivered' })));
    const result = await dispatcher(registry).runOnce(25);
    assert.equal(result.recovered, 1, 'back to pending, then claimed in the same run');
    assert.equal(result.deadLettered, 0);
    assert.equal(result.claimed, 2);
    assert.equal(result.delivered, 2);
    const r = await row(stale);
    assert.equal(r.status, 'delivered');
    assert.equal(r.attempts, 3, 'the lost attempt still counts');
    assert.equal(r.failure_category, 'none');
    assert.equal((await row(healthy)).status, 'delivered');
  });

  test('R1: a pending row with no attempts left (legacy data) is swept to failed/stale and never claimed; the claim guard alone never aborts a batch', async () => {
    await drainQueue();
    // Only older code could leave this state; the guard in claim() skips it and
    // the recovery pass gives it a terminal, replayable status.
    const lingering = await enqueueRaw({ status: 'pending', attempts: 5 });
    const healthy = await enqueueRaw();
    const registry = createNotificationProviderRegistry();
    registry.register(fakeProvider('email', () => ({ outcome: 'delivered' })));
    const result = await dispatcher(registry).runOnce(25);
    assert.equal(result.claimed, 1, 'the exhausted row is not claimable');
    assert.equal(result.delivered, 1);
    assert.equal(result.deadLettered, 1);
    const r = await row(lingering);
    assert.equal(r.status, 'failed');
    assert.equal(r.failure_category, 'stale');
    assert.equal(r.attempts, 5);
    assert.match(r.last_error ?? '', /exhausted while pending/);
    assert.equal((await row(healthy)).status, 'delivered');
  });

  test('R1: requeueUnavailable only re-queues rows with attempts left; an unavailable row that spent its budget dead-letters as configuration', async () => {
    await drainQueue();
    const exhausted = await enqueueRaw({ status: 'unavailable', attempts: 5, failureCategory: 'configuration' });
    const waiting = await enqueueRaw({ status: 'unavailable', attempts: 1, failureCategory: 'configuration' });
    const healthy = await enqueueRaw();
    const registry = createNotificationProviderRegistry();
    registry.register(fakeProvider('email', () => ({ outcome: 'delivered' })));
    const result = await dispatcher(registry).runOnce(25);
    assert.equal(result.requeued, 1, 'the row with attempts left goes back to pending');
    assert.equal(result.deadLettered, 1);
    assert.equal(result.claimed, 2, 're-queued row + healthy row');
    assert.equal(result.delivered, 2);
    const dead = await row(exhausted);
    assert.equal(dead.status, 'failed');
    assert.equal(dead.failure_category, 'configuration', 'replayable once the provider exists');
    assert.equal(dead.attempts, 5);
    assert.match(dead.last_error ?? '', /unavailable on every attempt/);
    assert.equal((await row(waiting)).status, 'delivered');
    assert.equal((await row(healthy)).status, 'delivered');
    const again = await dispatcher(registry).runOnce(25);
    assert.equal(again.claimed, 0);
    assert.equal(again.requeued, 0);
    assert.equal(again.deadLettered, 0);
    const maintenance = await dispatcher(registry).runMaintenance({ retentionDays: 30, monitoringRetentionDays: 30 });
    assert.equal(maintenance.deadLettered, 0);
    assert.equal(maintenance.recovered, 0);
  });

  test('L1: the plaintext verification code is redacted from the payload on terminal states but kept for a retry', async () => {
    const verificationPayload = {
      template: 'phone.verification.whatsapp.v1',
      subject: 'VeltrixEye verification code',
      text: '135790 is your VeltrixEye verification code.',
      data: {},
      whatsapp: { kind: 'template', templateRole: 'verification', parameters: ['135790'], codeHash: hex64() },
    };
    const deliveredId = await enqueueRaw({ scope: 'user', userId: await makeUser(), channel: 'whatsapp', template: 'phone.verification.whatsapp.v1', recipient: '+15555550123', payload: verificationPayload });
    const retriedId = await enqueueRaw({ scope: 'user', userId: await makeUser(), channel: 'whatsapp', template: 'phone.verification.whatsapp.v1', recipient: '+15555550124', payload: verificationPayload });
    const failedId = await enqueueRaw({ scope: 'user', userId: await makeUser(), channel: 'whatsapp', template: 'phone.verification.whatsapp.v1', recipient: '+15555550125', payload: verificationPayload });
    const unavailableId = await enqueueRaw({ scope: 'user', userId: await makeUser(), channel: 'whatsapp', template: 'phone.verification.whatsapp.v1', recipient: '+15555550126', payload: verificationPayload });
    const skippedId = await enqueueRaw({ scope: 'user', userId: await makeUser(), channel: 'whatsapp', template: 'phone.announcement.v1', recipient: '+15555550127', payload: { ...verificationPayload, whatsapp: { kind: 'template', templateRole: 'verification', parameters: ['135790'] } } });

    const provider = fakeProvider('whatsapp', (req) => {
      if (req.jobId === retriedId) return { outcome: 'retryable', failureCategory: 'transient', error: 'HTTP 503' };
      if (req.jobId === failedId) return { outcome: 'permanent', failureCategory: 'permanent', error: 'rejected' };
      if (req.jobId === unavailableId) return { outcome: 'unavailable', failureCategory: 'configuration', error: 'no token' };
      if (req.jobId === skippedId) return { outcome: 'permanent', failureCategory: 'permanent', error: 'rejected' };
      return { outcome: 'delivered' };
    });
    const registry = createNotificationProviderRegistry();
    registry.register(provider);
    // Only the rows under test are due; anything earlier tests left behind is
    // already terminal.
    const result = await dispatcher(registry).runOnce(25);
    assert.equal(result.claimed, 5);
    assert.equal(result.delivered, 1);
    assert.equal(result.retried, 1);
    assert.equal(result.failed, 2);
    assert.equal(result.unavailable, 1);
    for (const id of [deliveredId, failedId, unavailableId, skippedId]) {
      assert.deepEqual((await row(id)).payload.whatsapp?.parameters, ['[redacted]'], `${id}: code redacted`);
      assert.equal(JSON.stringify((await row(id)).payload).includes('135790'), false, `${id}: no trace of the code in the payload`);
    }
    const retryRow = await row(retriedId);
    assert.equal(retryRow.status, 'pending');
    assert.deepEqual(retryRow.payload.whatsapp?.parameters, ['135790'], 'a retry must still be able to send the code');
  });

  async function drainQueue(): Promise<void> {
    for (let i = 0; i < 5; i += 1) {
      await pool.query(`UPDATE message_deliveries SET next_attempt_at = now() WHERE status = 'pending'`);
      const r = await dispatcher(drain).runOnce(500);
      if (r.claimed === 0 && r.requeued === 0) return;
    }
    assert.fail('queue could not be drained');
  }

  test('L6: a superseded verification code is refused at send time (digest mismatch) and the current code is delivered', async () => {
    await drainQueue();
    const notifications = new UserNotificationService(pool, { channels: { email: { enabled: true, configured: true }, whatsapp: { enabled: true, configured: true } } });
    let now = new Date('2026-12-04T12:00:00Z');
    const codes = ['135790', '246810'];
    const phones = new PhoneVerificationService({
      pool,
      pepper: 'test-pepper',
      notifications,
      whatsappConfigured: () => true,
      emailConfigured: () => true,
      randomCode: () => codes.shift() ?? '000000',
      now: () => now,
    });
    const user = await makeUser();
    await phones.requestCode(user, '(020) 555-0101');
    now = new Date(now.getTime() + 61_000); // past the resend cooldown
    const second = await phones.requestCode(user, '(020) 555-0101');
    assert.equal(second.verificationPending, true);

    const provider = fakeProvider('whatsapp', () => ({ outcome: 'delivered' }));
    const registry = createNotificationProviderRegistry();
    registry.register(provider);
    const d = new MessageDispatcher(pool, registry, {
      policy: DEFAULT_DELIVERY_RETRY_POLICY,
      maySendUserWhatsApp: (job) =>
        phones.maySendWhatsApp(job.user_id!, job.template, job.recipient, job.payload.whatsapp?.kind === 'template' ? job.payload.whatsapp.codeHash ?? null : null),
    });
    const result = await d.runOnce(25);
    // Only this user's two verification jobs are pending at this point.
    const jobs = await pool.query<{ id: string; status: string; failure_category: string; attempts: number }>(
      `SELECT id, status, failure_category, attempts FROM message_deliveries WHERE user_id = $1 ORDER BY created_at ASC`,
      [user],
    );
    assert.equal(jobs.rows.length, 2);
    assert.equal(jobs.rows[0]!.status, 'skipped', 'the superseded code is never sent');
    assert.equal(jobs.rows[0]!.failure_category, 'consent');
    assert.equal(jobs.rows[1]!.status, 'delivered', 'the current code is delivered');
    assert.equal(result.skipped, 1);
    assert.equal(result.delivered, 1);
    const sentCodes = provider.sent.map((req) => (req.payload as { whatsapp?: { parameters?: string[] } }).whatsapp?.parameters?.[0]);
    assert.deepEqual(sentCodes, ['246810'], 'only the current code reached the provider');

    // After verification the stored digest is gone: a replayed job with the
    // old digest is refused as well.
    const verified = await phones.verify(user, '246810');
    assert.equal(verified.verified, true);
    assert.equal(await phones.maySendWhatsApp(user, 'phone.verification.whatsapp.v1', '+233205550101', createHash('sha256').update('x').digest('hex')), false);
    const deliveredPayload = await pool.query<{ payload: { text: string; whatsapp: { parameters: string[] } } }>(`SELECT payload FROM message_deliveries WHERE id = $1`, [jobs.rows[1]!.id]);
    assert.equal(deliveredPayload.rows[0]!.payload.whatsapp.parameters[0], '[redacted]', 'delivered code redacted from the template parameters');
    assert.equal(deliveredPayload.rows[0]!.payload.text, '[redacted]', 'delivered code redacted from the body text');
    const supersededPayload = await pool.query<{ payload: { text: string; whatsapp: { parameters: string[] } } }>(`SELECT payload FROM message_deliveries WHERE id = $1`, [jobs.rows[0]!.id]);
    assert.equal(supersededPayload.rows[0]!.payload.text, '[redacted]', 'superseded code redacted from the body text at request time');
  });

  test('L10: replayFailed re-enqueues only recoverable failures, oldest first, honouring scope/channel/limit', async () => {
    // Earlier tests deliberately leave dead-lettered rows behind (that is their
    // point): replay + drain them so the counts below are exact.
    await drainQueue();
    await dispatcher(drain).replayFailed();
    await drainQueue();
    const old = new Date('2026-12-01T00:00:00Z');
    const newer = new Date('2026-12-02T00:00:00Z');
    const timeoutOld = await enqueueRaw({ status: 'failed', failureCategory: 'timeout', createdAt: old, attempts: 5 });
    const configurationNew = await enqueueRaw({ status: 'failed', failureCategory: 'configuration', createdAt: newer, attempts: 5 });
    const permanent = await enqueueRaw({ status: 'failed', failureCategory: 'permanent', createdAt: old, attempts: 5 });
    const whatsappTimeout = await enqueueRaw({ status: 'failed', failureCategory: 'timeout', channel: 'whatsapp', createdAt: old, attempts: 5 });
    const delivered = await enqueueRaw({ status: 'delivered', attempts: 1 });
    const stillProcessing = await enqueueRaw({ status: 'processing', attempts: 1, lockedBy: 'someone' });
    const d = dispatcher(drain);

    const first = await d.replayFailed({ scope: 'admin', channel: 'email', limit: 1 });
    assert.equal(first.replayed, 1);
    assert.equal((await row(timeoutOld)).status, 'pending', 'oldest recoverable row first');
    assert.equal((await row(timeoutOld)).attempts, 0, 'fresh attempt budget');
    assert.equal((await row(timeoutOld)).failure_category, 'none');
    assert.equal((await row(timeoutOld)).locked_by, null);
    assert.equal((await row(configurationNew)).status, 'failed', 'limit honoured');

    const rest = await d.replayFailed({ scope: 'admin', channel: 'email' });
    assert.equal(rest.replayed, 1);
    assert.equal((await row(configurationNew)).status, 'pending');
    assert.equal((await row(whatsappTimeout)).status, 'failed', 'channel filter honoured');
    assert.equal((await row(permanent)).status, 'failed', 'permanent rejections are not replayed');
    assert.equal((await row(delivered)).status, 'delivered');
    assert.equal((await row(stillProcessing)).status, 'processing');

    const whatsappOnly = await d.replayFailed({ channel: 'whatsapp' });
    assert.equal(whatsappOnly.replayed, 1);
    assert.equal((await row(whatsappTimeout)).status, 'pending');

    // A replayed row is picked up and delivered by a normal batch.
    const result = await d.runOnce(25);
    assert.equal(result.claimed, 3);
    assert.equal(result.delivered, 3);
    for (const id of [timeoutOld, configurationNew, whatsappTimeout]) {
      const r = await row(id);
      assert.equal(r.status, 'delivered');
      assert.equal(r.attempts, 1, 'counted from the fresh budget');
    }
  });
});
