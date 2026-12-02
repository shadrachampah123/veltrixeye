/**
 * Idle pooled-connection errors must be handled, never fatal.
 *
 * `node-postgres` re-emits an error raised by an IDLE pooled client on the
 * Pool itself (pg-pool's `idleListener` removes the client and then calls
 * `pool.emit('error', err, client)`). An `'error'` event with no listener is
 * thrown as an uncaught exception — the driver's README says to treat the
 * pool error event "in the same way you would treat
 * process.on('uncaughtException')". On a managed or pooled PostgreSQL (Neon
 * compute suspend, a PgBouncer front end, a failover) idle backends are
 * terminated as a matter of routine, so a deployment without this listener
 * loses its API process every time it happens.
 *
 * This file reproduces the scenario for real against embedded PostgreSQL: a
 * client is returned to a `max: 1` pool (idle), its backend is terminated
 * from a second connection, and the suite asserts that (a) the configured
 * hook ran exactly once, (b) nothing was thrown, (c) the dead client is no
 * longer offered, and (d) the pool serves a fresh connection next.
 *
 * The crash itself (no listener) is pinned two ways: `db-pool.test.ts` asserts
 * the listener is installed, and running this file with the listener removed
 * fails on an uncaught `ERR_UNHANDLED_ERROR`/connection error.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';
import { createPool } from '../src/db/pool.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DB_PORT = 5537; // unique across the suite
const DB_USER = 'test';
const DB_NAME = 'veltrixeye_test_pool_idle_error';

let stopDb: (() => Promise<void>) | undefined;
let dbUrl = '';
let admin: pg.Pool | undefined;

before(async () => {
  const dataDir = path.join(REPO_ROOT, '.test', 'pg-pool-idle-error');
  rmSync(dataDir, { recursive: true, force: true });
  const db = await startEmbeddedPostgres({
    dataDir,
    port: DB_PORT,
    user: DB_USER,
    password: randomBytes(16).toString('hex'),
    database: DB_NAME,
  });
  stopDb = db.stop;
  dbUrl = db.dbUrl;
  // A second, independent pool plays "the server": it terminates the backend
  // the first pool is holding idle, exactly as a suspended compute or a
  // pooler resetting its sessions would.
  admin = new pg.Pool({ connectionString: dbUrl, max: 1 });
}, { timeout: 180_000 });

after(async () => {
  await admin?.end();
  await stopDb?.();
});

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met before timeout');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('an idle backend terminated by the server reaches the configured hook once, and the pool recovers', async () => {
  const idleErrors: Error[] = [];
  const pool = createPool({
    databaseUrl: dbUrl,
    max: 1,
    onIdleClientError: (error) => {
      idleErrors.push(error);
    },
  });
  try {
    const client = await pool.connect();
    const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const pid = rows[0]?.pid;
    assert.ok(pid, 'backend pid');
    // Back to the pool: the client is now IDLE, the exact state pg-pool reports errors for.
    client.release();
    assert.equal(pool.idleCount, 1);

    assert.ok(admin, 'admin pool started');
    await admin.query('SELECT pg_terminate_backend($1)', [pid]);
    await waitFor(() => idleErrors.length >= 1);

    assert.equal(idleErrors.length, 1, 'exactly one idle-client error is reported');
    assert.ok(idleErrors[0] instanceof Error);
    assert.equal(pool.idleCount, 0, 'the dead client is no longer offered by the pool');

    // Recovery: the next query opens a fresh connection instead of failing.
    const again = await pool.query<{ ok: number }>('SELECT 1 AS ok');
    assert.equal(again.rows[0]?.ok, 1);
    assert.equal(pool.totalCount, 1, 'a single live connection after recovery');
  } finally {
    await pool.end();
  }
});
