import pg from 'pg';

/**
 * Default wait to ACQUIRE a pooled connection before the request fails. Every
 * other database wait in this codebase is bounded (startup probe, migration
 * lock); with the driver default of `0` a request would wait forever on an
 * exhausted pool or a server that accepts TCP but never completes the handshake.
 */
export const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;

export interface DatabaseConfig {
  /** Postgres connection string, e.g. postgres://user:pass@host:5432/dbname */
  databaseUrl: string;
  /** Max pool size. */
  max?: number;
  /**
   * SSL mode for the connection:
   *  - 'disable'      no TLS (local dev / trusted network)
   *  - 'require'      TLS, host verification off (typical for managed Postgres)
   *  - 'verify-full'  TLS with full certificate verification
   */
  sslMode?: 'disable' | 'require' | 'verify-full';
  /**
   * PEM-encoded CA certificate(s) used to verify the server certificate when
   * `sslMode` is `'verify-full'`. Compatible with the PostgreSQL driver's TLS
   * CA configuration. Omitted entirely from the SSL options when not supplied.
   */
  ca?: string | Buffer | Array<string | Buffer>;
  /**
   * Max milliseconds a request waits to acquire a pooled connection
   * (default {@link DEFAULT_CONNECTION_TIMEOUT_MS}). Bounds acquisition only;
   * it is not a statement timeout.
   */
  connectionTimeoutMillis?: number;
  /**
   * Called when an IDLE pooled connection errors: the server shut down or
   * restarted, a network partition, or a pooled/managed Postgres (Neon compute
   * suspend, PgBouncer) dropped an idle backend. `node-postgres` re-emits
   * such errors on the Pool itself and its documentation says to treat them
   * like `process.on('uncaughtException')` — an `'error'` event with no
   * listener is thrown and kills the process. The default logs one sanitized
   * line and continues: the driver has already detached the client, and the
   * next acquire opens a fresh connection. A custom hook must never throw.
   */
  onIdleClientError?: (error: Error, client: pg.PoolClient) => void;
}

/** Redact any embedded connection string before an error message reaches a log. */
function redactConnectionStrings(message: string): string {
  return message.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[redacted-url]');
}

/** Default idle-connection error hook: one secret-free line on stderr. */
export function logIdleClientError(error: Error): void {
  const code = (error as { code?: unknown }).code;
  const prefix = typeof code === 'string' || typeof code === 'number' ? `${code} ` : '';
  const message = redactConnectionStrings(String(error?.message ?? error)).slice(0, 200);
  console.error(`[db] idle pooled connection error (continuing): ${prefix}${message}`);
}

/**
 * Create a pg Pool from environment-derived configuration.
 * The rest of the application never touches connection details directly.
 *
 * Besides the connection options, this installs the Pool's `'error'` listener
 * (see {@link DatabaseConfig.onIdleClientError}) so an idle backend dropped by
 * the server or the network is logged instead of crashing the process.
 */
export function createPool(config: DatabaseConfig): pg.Pool {
  const ssl =
    config.sslMode === 'require'
      ? { rejectUnauthorized: false }
      : config.sslMode === 'verify-full'
        ? {
            rejectUnauthorized: true,
            ...(config.ca ? { ca: config.ca } : {}),
          }
        : undefined;
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.max ?? 10,
    ssl,
    application_name: 'veltrixeye',
    connectionTimeoutMillis: config.connectionTimeoutMillis ?? DEFAULT_CONNECTION_TIMEOUT_MS,
    // Idle TCP sessions through NAT / managed-Postgres front ends are dropped
    // silently without keepalives; this is the driver's recommended setting
    // for cloud databases.
    keepAlive: true,
  });
  pool.on('error', (error: Error, client: pg.PoolClient) => {
    const handler = config.onIdleClientError ?? logIdleClientError;
    try {
      handler(error, client);
    } catch {
      // A logging/diagnostic hook must never take the process down.
    }
  });
  return pool;
}

export type { pg };
