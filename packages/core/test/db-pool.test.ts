/**
 * Unit tests for the database connection-pool SSL-mode configuration.
 *
 * These tests exercise `createPool()` purely as a configuration factory: they
 * inspect the options handed to `pg.Pool` and never open a real database
 * connection. The pool constructor is lazy, so `pool.options.ssl` reflects
 * exactly the SSL configuration derived from `DatabaseConfig` without any
 * network activity.
 *
 * Covered behavior:
 *  - `disable`      -> no SSL option at all.
 *  - `require`      -> `rejectUnauthorized: false` (unchanged).
 *  - `verify-full`  -> `rejectUnauthorized: true`.
 *  - `verify-full`  -> supplied CA certificate is passed through.
 *  - missing CA     -> `ca` is omitted entirely (no `ca: undefined`).
 *  - defaults        -> pool size / application_name / connection string
 *                       remain unchanged.
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';

import type pg from 'pg';
import type { ConnectionOptions } from 'node:tls';
import {
  createPool,
  logIdleClientError,
  DEFAULT_CONNECTION_TIMEOUT_MS,
  type DatabaseConfig,
} from '../src/db/pool.js';

// A deliberately unreachable address: the pool is lazy and never connects in
// these tests, so this is never dialed. It guards against accidental real
// connections if pool construction ever became eager.
const UNUSED_URL = 'postgres://unused:unused@127.0.0.1:1/unused';

const CA_PEM = '-----BEGIN CERTIFICATE-----\nFAKECA\n-----END CERTIFICATE-----\n';

/** Pools created during the suite, ended once after all tests run. */
const created: pg.Pool[] = [];

function makePool(config: Partial<DatabaseConfig> = {}): pg.Pool {
  const pool = createPool({ databaseUrl: UNUSED_URL, ...config });
  created.push(pool);
  return pool;
}

/**
 * Return the pool's ssl object, asserting it is a TLS connection-options
 * object (i.e. not `undefined` and not a boolean).
 */
function sslObject(pool: pg.Pool): ConnectionOptions {
  const ssl = pool.options.ssl;
  assert.ok(
    ssl !== undefined && typeof ssl !== 'boolean',
    'expected a TLS connection-options object for the configured ssl mode',
  );
  return ssl as ConnectionOptions;
}

after(async () => {
  await Promise.all(created.map((pool) => pool.end()));
});

describe('createPool SSL-mode configuration', () => {
  test('disable produces no SSL option', () => {
    const pool = makePool({ sslMode: 'disable' });
    assert.equal(pool.options.ssl, undefined);
  });

  test('require retains rejectUnauthorized: false', () => {
    const pool = makePool({ sslMode: 'require' });
    const ssl = sslObject(pool);
    assert.equal(ssl.rejectUnauthorized, false);
  });

  test('verify-full produces rejectUnauthorized: true', () => {
    const pool = makePool({ sslMode: 'verify-full' });
    const ssl = sslObject(pool);
    assert.equal(ssl.rejectUnauthorized, true);
  });

  test('verify-full passes through a supplied CA certificate (string)', () => {
    const pool = makePool({ sslMode: 'verify-full', ca: CA_PEM });
    const ssl = sslObject(pool);
    assert.equal(ssl.ca, CA_PEM);
  });

  test('verify-full passes through a supplied CA certificate (Buffer)', () => {
    const ca = Buffer.from(CA_PEM, 'utf8');
    const pool = makePool({ sslMode: 'verify-full', ca });
    const ssl = sslObject(pool);
    assert.equal(ssl.ca, ca);
  });

  test('verify-full passes through a supplied CA certificate (array)', () => {
    const ca = [
      CA_PEM,
      Buffer.from('-----BEGIN CERTIFICATE-----\nOTHER\n-----END CERTIFICATE-----\n'),
    ];
    const pool = makePool({ sslMode: 'verify-full', ca });
    const ssl = sslObject(pool);
    assert.equal(ssl.ca, ca);
  });

  test('missing CA does not produce a ca key', () => {
    const pool = makePool({ sslMode: 'verify-full' });
    const ssl = sslObject(pool);
    // `ca` must be omitted entirely, not present as `undefined`.
    assert.equal('ca' in ssl, false);
    assert.equal(ssl.ca, undefined);
  });

  test('existing defaults and options remain unchanged', () => {
    const pool = makePool({ sslMode: 'disable', max: 4 });
    assert.equal(pool.options.connectionString, UNUSED_URL);
    assert.equal(pool.options.application_name, 'veltrixeye');
    assert.equal(pool.options.max, 4);

    // Default pool size is 10 when max is omitted.
    const defaultPool = makePool({ sslMode: 'disable' });
    assert.equal(defaultPool.options.max, 10);

    // require mode still omits ca (CA is only applied for verify-full).
    const requirePool = makePool({ sslMode: 'require', ca: CA_PEM });
    const requireSsl = sslObject(requirePool);
    assert.equal(requireSsl.rejectUnauthorized, false);
    assert.equal('ca' in requireSsl, false);
  });
});

// ---------------------------------------------------------------------------
// Idle-connection error handling and bounded acquisition.
//
// pg-pool re-emits an IDLE client's error on the Pool itself; with no
// `'error'` listener Node throws it as an uncaught exception and the process
// dies. A managed/pooled Postgres terminates idle backends routinely (Neon
// compute suspend, PgBouncer), so the listener is a production-crash guard.
// The real backend-termination scenario is reproduced in
// `db-pool-idle-error.test.ts`; these cases pin the factory's wiring.
// ---------------------------------------------------------------------------

describe('createPool idle-connection error handling', () => {
  test("installs the Pool 'error' listener — without it an idle backend error is an uncaught exception", () => {
    const pool = makePool();
    assert.equal(pool.listenerCount('error'), 1, 'exactly one handler, so an idle-client error is never thrown');
  });

  test('routes an idle-client error to a custom hook with the error and the detached client', () => {
    const seen: { error: Error; client: unknown }[] = [];
    const pool = makePool({
      onIdleClientError: (error, client) => {
        seen.push({ error, client });
      },
    });
    const error = new Error('Connection terminated unexpectedly');
    const client = { detached: true } as unknown as pg.PoolClient;
    pool.emit('error', error, client);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.error, error);
    assert.equal(seen[0]?.client, client);
  });

  test('a hook that throws never propagates — the listener is a crash guard, not a crash source', () => {
    const pool = makePool({
      onIdleClientError: () => {
        throw new Error('broken diagnostic hook');
      },
    });
    assert.doesNotThrow(() => pool.emit('error', new Error('Connection terminated unexpectedly')));
  });

  test('the default hook logs one secret-free line (connection strings redacted, message bounded)', () => {
    const lines: string[] = [];
    const original = console.error;
    console.error = ((line: string) => {
      lines.push(String(line));
    }) as typeof console.error;
    try {
      const error = new Error('connection to postgres://neon_user:s3cret@ep-example.eu-central-1.aws.neon.tech/neondb terminated') as Error & { code?: string };
      error.code = '57P01';
      logIdleClientError(error);
    } finally {
      console.error = original;
    }
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? '', /^\[db\] idle pooled connection error \(continuing\): 57P01 /);
    assert.ok(!(lines[0] ?? '').includes('s3cret'), 'the password inside a connection string is never logged');
    assert.ok((lines[0] ?? '').includes('[redacted-url]'));
    assert.ok((lines[0] ?? '').length < 300, 'the logged line is bounded');
  });
});

describe('createPool bounded acquisition', () => {
  test('waiting to acquire a connection is bounded by default and overridable', () => {
    assert.equal(DEFAULT_CONNECTION_TIMEOUT_MS, 10_000);
    assert.equal(makePool().options.connectionTimeoutMillis, DEFAULT_CONNECTION_TIMEOUT_MS, 'default: 10 s, not the driver\'s wait-forever (0)');
    assert.equal(makePool({ connectionTimeoutMillis: 2_500 }).options.connectionTimeoutMillis, 2_500);
  });

  test('TCP keepalive is enabled so silently dropped idle sessions are detected', () => {
    assert.equal(makePool().options.keepAlive, true);
  });
});
