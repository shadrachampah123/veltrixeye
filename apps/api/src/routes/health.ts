import type { FastifyInstance } from 'fastify';
import { migrationStatus, MIGRATIONS_DIR, type MigrationStatus } from '@veltrixeye/core';
import type { AppContext } from '../app.js';
import { workerLivenessSnapshot } from '../worker-liveness.js';
import { retentionLivenessSnapshot } from '../retention-liveness.js';

/**
 * Health endpoints. Both are unauthenticated by design (load balancers and
 * uptime checks cannot hold a session) and expose no data beyond the state of
 * this process and its schema:
 *
 *  - `GET /api/health`        liveness — the process answers HTTP. Never
 *                             touches the database, so a database blip does
 *                             not restart a healthy process. It also reports
 *                             the `release` build (the platform-provided
 *                             commit SHA, e.g. Render's `RENDER_GIT_COMMIT`
 *                             when present, else `null`) so an operator can
 *                             record which commit is actually serving, and
 *                             the in-memory worker liveness registry (last
 *                             success/failure per scheduled worker, counts and
 *                             a machine code only), which is the ONLY way to
 *                             confirm that an external scheduler is actually
 *                             executing the scanner and delivery workers
 *                             without holding a worker token. Alongside it, the
 *                             retention block reports the scanner-run sweep
 *                             (F15): every attempt — including a zero-delete
 *                             one — moves `lastSweepAt`, so "the sweep ran and
 *                             had nothing to do" is distinguishable from "the
 *                             sweep never ran". Reading either block NEVER
 *                             triggers work; both are plain in-memory reads.
 *  - `GET /api/health/ready`  readiness — database reachable AND the schema
 *                             this build expects is applied. 503 otherwise,
 *                             so a platform health check refuses to put an
 *                             unmigrated instance into service.
 *
 * Migration state is read-only (`migrationStatus`); nothing here can change
 * the schema. The worker snapshot is process-local state read from memory — it
 * never queries the database, so `GET /api/health` keeps its "never touches the
 * database" contract.
 */
/**
 * The commit SHA the platform deployed, when the platform says so
 * (Render injects `RENDER_GIT_COMMIT` into Git-connected services at
 * runtime; it is documented by Render as "the commit SHA for a service or
 * deploy".)
 * Never synthesized and never fabricated: absent or malformed ⇒ `null`.
 * A 7–40 character hexadecimal string is the only accepted shape, so the
 * field can never carry a connection string or other secret text.
 */
function deployedReleaseSha(): string | null {
  const raw = process.env.RENDER_GIT_COMMIT;
  if (!raw) return null;
  const trimmed = raw.trim();
  return /^[0-9a-f]{7,40}$/i.test(trimmed) ? trimmed.toLowerCase() : null;
}

export async function healthRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get('/api/health', async () => ({
    status: 'ok',
    uptime: process.uptime(),
    /** Platform-reported deployed commit SHA, or `null` when the platform does not provide one. */
    release: deployedReleaseSha(),
    // Timestamps, counters and a short machine code per scheduled worker — no
    // tenant identifier, no queue contents, no provider text, no secret.
    workers: workerLivenessSnapshot(),
    // F15: terminal scanner-run retention sweep state. Counts, timings and the
    // effective window the sweep applied; never a row id, a tenant identifier,
    // SQL text or an error message. A moving `lastSweepAt` is the proof that
    // maintenance executes; a zero-delete sweep still moves it.
    retention: retentionLivenessSnapshot(),
  }));

  app.get('/api/health/ready', async (_req, reply) => {
    try {
      await ctx.pool.query('SELECT 1');
    } catch {
      return reply.code(503).send({ status: 'unavailable', database: 'down' });
    }

    let schema: MigrationStatus;
    try {
      schema = await migrationStatus(ctx.pool, MIGRATIONS_DIR);
    } catch {
      return reply.code(503).send({
        status: 'unavailable',
        database: 'up',
        schema: null,
        reason: 'migration state could not be read',
      });
    }

    const payload = {
      applied: schema.appliedCount,
      expected: schema.expectedCount,
      latest: schema.latestApplied,
      pending: schema.pending,
      checksumsMatch: schema.checksumsMatch,
    };

    if (schema.pending.length > 0) {
      return reply.code(503).send({
        status: 'unavailable',
        database: 'up',
        schema: payload,
        reason: 'pending migrations',
      });
    }
    if (!schema.checksumsMatch) {
      return reply.code(503).send({
        status: 'unavailable',
        database: 'up',
        schema: payload,
        reason: 'migration checksum mismatch',
      });
    }

    return { status: 'ready', database: 'up', schema: payload };
  });
}
