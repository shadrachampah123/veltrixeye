import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  ASSET_CLASSES,
  DEFAULT_DATABASE_STARTUP_TIMEOUT_MS,
  DEFAULT_NOTIFICATION_BASE_BACKOFF_MS,
  DEFAULT_NOTIFICATION_BATCH_SIZE,
  DEFAULT_NOTIFICATION_JITTER_MS,
  DEFAULT_NOTIFICATION_LEASE_MS,
  DEFAULT_NOTIFICATION_MAX_ATTEMPTS,
  DEFAULT_NOTIFICATION_MAX_BACKOFF_MS,
  DEFAULT_NOTIFICATION_TIMEOUT_MS,
  DEFAULT_NOTIFICATION_WORKER_INTERVAL_MS,
  DEFAULT_SCANNER_LEASE_MS,
  DEFAULT_SCANNER_RUN_RETENTION_DAYS,
  MAX_SCANNER_RUN_RETENTION_DAYS,
  MIN_SCANNER_RUN_RETENTION_DAYS,
  MAX_NOTIFICATION_BATCH_SIZE,
  MAX_SCANNER_LEASE_MS,
  MIN_SCANNER_LEASE_MS,
} from '@veltrixeye/contracts';
import type { SmtpEmailConfig as SmtpEmailConfigShape } from '@veltrixeye/core';
import {
  BILLING_FX_POLICY,
  DEFAULT_SCHEDULED_MAX_REQUESTS_PER_CYCLE,
  DEFAULT_SCHEDULED_MIN_INTERVAL_MS,
  validateExecutionTransportConfig,
} from '@veltrixeye/core';
import { DEFAULT_TRUSTED_PROXIES, parseTrustedProxies } from './trust-proxy.js';
import {
  parsePaystackWebhookAllowList,
  type WebhookAllowListEntry,
} from './webhook-allowlist.js';

/**
 * Integer environment value with a range. An EMPTY string is treated as
 * "not set" (platform dashboards often write an empty value for a secret the
 * operator skipped), so it falls back to the default instead of failing the
 * boot with `NaN`.
 */
function intEnv(min: number, max: number, fallback: number) {
  return z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.coerce.number().int().min(min).max(max).default(fallback),
  );
}

/** Strict boolean: only the exact strings `true` / `false` are accepted. */
function boolEnv(fallback: boolean) {
  return z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z
      .enum(['true', 'false'])
      .default(fallback ? 'true' : 'false')
      .transform((value) => value === 'true'),
  );
}

const mt5BridgeSymbolMapSchema = z.record(
  z.string().regex(/^[A-Z0-9][A-Z0-9._:-]{0,31}$/),
  z.object({
    brokerSymbol: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$/),
    assetClass: z.enum(ASSET_CLASSES),
  }).strict(),
);

/**
 * Shape rule for the client-IP signing secrets (value already trimmed): empty
 * means the feature is off; anything else must be ≥ 32 printable, non-space
 * ASCII characters — `openssl rand -hex 32` / `-base64 32` both qualify, and a
 * pasted value with an embedded newline does not.
 */
export function isAcceptableClientIpSecret(value: string): boolean {
  if (value === '') return true;
  return value.length >= 32 && /^[\x21-\x7e]+$/.test(value);
}

/**
 * Minimal .env loader (no dependency): reads the repo-root .env and fills
 * process.env for keys that are not already set. Real environment variables
 * always win.
 */
export function loadDotEnv(): void {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  let text: string;
  try {
    text = readFileSync(path.join(root, '.env'), 'utf8');
  } catch {
    return; // no .env — everything must come from the real environment
  }
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

/**
 * Environment configuration (fail-fast at boot).
 *
 * Secrets policy: this service needs two secrets — the DATABASE_URL
 * credentials (the database account itself) and the market-data provider key
 * (TWELVE_DATA_API_KEY; server-side only, never sent to browsers).
 * Session tokens are server-side (random per session, stored hashed) — no
 * JWT secret is required. See docs/environment.md and docs/security.md.
 */
const baseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  /** Port the API listens on. */
  PORT: z.coerce.number().int().positive().max(65535).default(4000),
  HOST: z.string().min(1).default('0.0.0.0'),
  /** Postgres connection string. */
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  /** TLS for the database connection. */
  DATABASE_SSL_MODE: z.enum(['disable', 'require', 'verify-full']).default('disable'),
  /** Max pool size for the database. */
  DATABASE_POOL_MAX: z.coerce.number().int().positive().max(50).default(10),
  /**
   * Overall wall-clock budget (ms) for the boot-time database readiness wait.
   * Each per-attempt probe timeout and retry sleep is clamped so the whole
   * database phase cannot overrun the deployment startup deadline. Bounds
   * keep it well under any platform startup budget.
   */
  DATABASE_STARTUP_TIMEOUT_MS: intEnv(1_000, 300_000, DEFAULT_DATABASE_STARTUP_TIMEOUT_MS),
  /** Session cookie name (renaming requires re-login). */
  SESSION_COOKIE_NAME: z.string().min(3).max(64).default('ve_session'),
  /**
   * Cookie Secure flag:
   *  - 'auto'   secure only in production (default)
   *  - 'always' always secure
   *  - 'never'  never secure (local http testing only)
   */
  COOKIE_SECURE: z.enum(['auto', 'always', 'never']).default('auto'),
  /** Session lifetime in days. */
  SESSION_TTL_DAYS: z.coerce.number().int().positive().max(90).default(30),
  /** fastify log level. */
  LOG_LEVEL: z.string().min(1).default('info'),
  /**
   * Proxy addresses allowed to speak for the client in `X-Forwarded-For`
   * (comma- or whitespace-separated CIDRs / IPs, plus proxy-addr's named
   * ranges `loopback`, `linklocal`, `uniquelocal`).
   *
   * This is a SECURITY boundary, not a convenience flag: it decides which IP
   * every rate limit is keyed on and which IP lands in `audit_events.ip`. The
   * default pins exactly the infrastructure in front of this service on Render
   * (Cloudflare's published edge ranges + Render's internal load-balancer
   * hops), so a client-supplied `X-Forwarded-For` can never choose its own
   * bucket. Widen it only for a hop you actually operate — e.g. add Vercel's
   * Static IP egress addresses to attribute web-proxied traffic per browser.
   * A `/0` entry is rejected at boot. See apps/api/src/trust-proxy.ts.
   */
  TRUSTED_PROXY_CIDRS: z.string().min(1).default(DEFAULT_TRUSTED_PROXIES.join(',')),
  /**
   * HMAC-SHA256 secret the API uses to VERIFY the signed client identity the
   * web app attaches to `/api/*` rewrites (`X-VeltrixEye-Client`, see
   * apps/api/src/client-identity.ts). Empty (the default) = feature off: signed
   * headers are ignored and rate limits key on `req.ip` exactly as before —
   * the web-proxied path then keeps sharing the Vercel-egress bucket
   * (trust-proxy.ts, "known limit"). Must be the SAME value as the web app's
   * `CLIENT_IP_SIGNING_SECRET`; server-side only, never logged. A present
   * value shorter than 32 characters or containing whitespace fails the boot
   * (a weak key would make the attestation forgeable). Generate with
   * `openssl rand -hex 32`; rotation/rollout: docs/environment.md.
   */
  CLIENT_IP_SIGNING_SECRET: z
    .string()
    .trim()
    .max(512)
    .refine(isAcceptableClientIpSecret, {
      message: 'CLIENT_IP_SIGNING_SECRET must be empty (feature off) or at least 32 characters of printable ASCII without whitespace',
    })
    .default(''),
  /**
   * Previous HMAC secret, accepted for VERIFICATION ONLY during a rotation so
   * tokens minted moments before the switch are not rejected. Empty = none.
   * Clear it once every web deployment has signed with the new secret for
   * longer than the token validity window (2 minutes).
   */
  CLIENT_IP_SIGNING_SECRET_PREVIOUS: z
    .string()
    .trim()
    .max(512)
    .refine(isAcceptableClientIpSecret, {
      message:
        'CLIENT_IP_SIGNING_SECRET_PREVIOUS must be empty or at least 32 characters of printable ASCII without whitespace',
    })
    .default(''),
  /**
   * Twelve Data API key (M2 primary provider). Empty = no market data: the
   * API boots and market routes answer 502. Server-side only — the vendor
   * takes it in query strings, so it must never reach logs or browsers.
   * Production user-facing display requires a Business (Venture+) plan —
   * see docs/provider-licensing.md.
   */
  TWELVE_DATA_API_KEY: z.string().max(128).default(''),
  /** Provider REST base (override for tests only). */
  TWELVE_DATA_BASE_URL: z.string().url().default('https://api.twelvedata.com'),
  /** Per-request upstream timeout. */
  TWELVE_DATA_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(15000),
  /** Client-side upstream cap — keep under the plan's credits/min. */
  TWELVE_DATA_MAX_RPM: z.coerce.number().int().min(1).max(10000).default(50),
  /** Pinned crypto venue (defines the stored series — don't change casually). */
  TWELVE_DATA_CRYPTO_EXCHANGE: z.string().min(1).max(32).default('Binance'),

  /* ---------------------------------------------------------------------- */
  /* M7.3 — alert notification delivery (outbox + worker + email provider)    */
  /* ---------------------------------------------------------------------- */

  /**
   * SMTP host for the email channel. EMPTY = email delivery is unavailable:
   * outbox jobs are still created, and the worker records them `unavailable`
   * instead of pretending to deliver. Server-side only, never logged.
   */
  SMTP_HOST: z.string().max(255).default(''),
  /** Resend API key. Preferred over SMTP for hosted deployments. */
  RESEND_API_KEY: z.string().max(512).default(''),
  /**
   * Resend API base URL. Empty = the real endpoint. Only the local end-to-end
   * harness points this at a stub; production boot refuses any other value so
   * a stray variable can never redirect mail (and the key) elsewhere.
   */
  RESEND_BASE_URL: z.string().trim().max(255).default(''),
  /** SMTP port (587 = submission + STARTTLS, 465 = implicit TLS). */
  SMTP_PORT: intEnv(1, 65535, 587),
  /** 'auto' = implicit TLS on port 465 only; STARTTLS is required otherwise. */
  SMTP_SECURE: z.enum(['auto', 'always', 'never']).default('auto'),
  /** SMTP username (often the vendor's API key). Empty = no AUTH. */
  SMTP_USER: z.string().max(255).default(''),
  /** SMTP password / API secret. NEVER logged, never returned by any route. */
  SMTP_PASS: z.string().max(512).default(''),
  /** From address of alert email, e.g. `VeltrixEye Alerts <alerts@…>`. */
  NOTIFICATION_FROM: z.string().max(320).default(''),
  /** Per-attempt provider budget (the worker's lease is the backstop). */
  NOTIFICATION_PROVIDER_TIMEOUT_MS: intEnv(1_000, 120_000, DEFAULT_NOTIFICATION_TIMEOUT_MS),
  /** Bound on send attempts per job (1–10, schema-bounded). */
  NOTIFICATION_MAX_ATTEMPTS: intEnv(1, 10, DEFAULT_NOTIFICATION_MAX_ATTEMPTS),
  /** Backoff base: attempt n waits `base * 2^(n-1)` ms, capped at the max. */
  NOTIFICATION_BACKOFF_BASE_MS: intEnv(1_000, 600_000, DEFAULT_NOTIFICATION_BASE_BACKOFF_MS),
  NOTIFICATION_BACKOFF_MAX_MS: intEnv(1_000, 21_600_000, DEFAULT_NOTIFICATION_MAX_BACKOFF_MS),
  /** Deterministic per-job jitter (0 disables) that spreads retry bursts. */
  NOTIFICATION_BACKOFF_JITTER_MS: intEnv(0, 60_000, DEFAULT_NOTIFICATION_JITTER_MS),
  /** How long a claimed job may stay `processing` before it is recovered. */
  NOTIFICATION_LEASE_MS: intEnv(5_000, 3_600_000, DEFAULT_NOTIFICATION_LEASE_MS),
  /**
   * Run the delivery worker inside the API process on an interval. The API is
   * a long-lived container, so this is the simplest correct invocation; an
   * external scheduler (Render Cron Job) can additionally call the
   * token-protected internal endpoint, and both are safe to run at once.
   */
  NOTIFICATION_WORKER_ENABLED: boolEnv(true),
  NOTIFICATION_WORKER_INTERVAL_MS: intEnv(5_000, 3_600_000, DEFAULT_NOTIFICATION_WORKER_INTERVAL_MS),
  NOTIFICATION_WORKER_BATCH_SIZE: intEnv(1, MAX_NOTIFICATION_BATCH_SIZE, DEFAULT_NOTIFICATION_BATCH_SIZE),
  /**
   * Shared secret for `POST /api/internal/notifications/deliveries/*`.
   * EMPTY = those routes do not exist (404), so an unconfigured deployment
   * exposes no administrative surface at all.
   */
  NOTIFICATION_WORKER_TOKEN: z.string().max(256).default(''),
  /** Explicit opt-in for the isolated, one-time SMTP diagnostic route. */
  NOTIFICATION_SMTP_TEST_ENABLED: boolEnv(false),
  /** Retention: how long terminal jobs are kept for auditing. */
  NOTIFICATION_RETENTION_DELIVERED_DAYS: intEnv(1, 3650, 30),
  NOTIFICATION_RETENTION_FAILED_DAYS: intEnv(1, 3650, 120),

  /* ---------------------------------------------------------------------- */
  /* M9.2 — push channel + secret hardening                                    */
  /* ---------------------------------------------------------------------- */

  /**
   * 32-byte base64-encoded key for AES-256-GCM encryption of webhook signing
   * secrets and push subscription keys at rest. Server-side only, never logged,
   * never returned. Production MUST fail closed if missing/invalid when
   * encryption is required — Render's encrypted env vars alone do NOT
   * constitute application-level database secret protection.
   * Generate with: openssl rand -base64 32
   */
  WEBHOOK_SECRET_ENCRYPTION_KEY: z.string().max(512).default(''),
  /** VAPID public key (base64url) for Web Push — safe to expose via authenticated endpoint */
  VAPID_PUBLIC_KEY: z.string().max(512).default(''),
  /** VAPID private key (base64url) — server-only, never logged, never returned */
  VAPID_PRIVATE_KEY: z.string().max(512).default(''),
  /** VAPID subject — mailto: or https:// */
  VAPID_SUBJECT: z.string().max(320).default(''),
  /** Enable push channel */
  PUSH_ENABLED: boolEnv(true),
  /** Push provider timeout */
  PUSH_PROVIDER_TIMEOUT_MS: intEnv(1_000, 120_000, 15_000),

  /* ---------------------------------------------------------------------- */
  /* 0041 — central notification system (WhatsApp, phone verification,       */
  /*        user inbox, administrative alerts)                                */
  /* ---------------------------------------------------------------------- */

  /**
   * Meta WhatsApp Business Platform (Cloud API) permanent access token with
   * whatsapp_business_messaging + whatsapp_business_management scope.
   * EMPTY = WhatsApp channel unavailable (deliveries recorded `unavailable`).
   * Server-side only, never logged, never returned.
   */
  WHATSAPP_TOKEN: z.string().max(1024).default(''),
  /** Phone number ID of the WhatsApp Business sender (from Meta App Dashboard). Not the display number. */
  WHATSAPP_PHONE_NUMBER_ID: z.string().max(64).default(''),
  /** Graph API version used for the messages endpoint. */
  WHATSAPP_API_VERSION: z.string().max(16).default('v20.0'),
  /** Approved Utility-category template (body `{{1}}: {{2}}`) for general notifications. */
  WHATSAPP_TEMPLATE_NAME: z.string().max(120).default('veltrixeye_notification'),
  WHATSAPP_TEMPLATE_LANGUAGE: z.string().max(16).default('en'),
  /** Approved Authentication-category template (body `{{1}}`) for verification codes. */
  WHATSAPP_VERIFICATION_TEMPLATE_NAME: z.string().max(120).default('veltrixeye_verification_code'),
  WHATSAPP_VERIFICATION_TEMPLATE_LANGUAGE: z.string().max(16).default('en'),
  /** Master switch for registering the WhatsApp adapter (default on; still needs token + id). */
  WHATSAPP_ENABLED: boolEnv(true),
  /**
   * Meta app secret used to verify inbound WhatsApp webhooks
   * (`X-Hub-Signature-256`). EMPTY = the webhook routes do not exist (404) AND
   * user-facing WhatsApp messaging stays disabled: Meta requires STOP opt-outs
   * to be honoured, which is only possible with the webhook. Administrative
   * alerts to the operator's own number are not affected.
   */
  WHATSAPP_APP_SECRET: z.string().max(512).default(''),
  /** Shared secret for Meta's webhook subscription handshake (`hub.verify_token`). */
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: z.string().max(256).default(''),
  /**
   * Server-side secret that salts verification-code digests (generate with
   * `openssl rand -hex 32`). EMPTY = phone verification endpoint unavailable.
   */
  PHONE_VERIFICATION_PEPPER: z.string().max(256).default(''),
  /** Operator e-mail for administrative alerts. EMPTY = no e-mail admin alerts. */
  ADMIN_ALERT_EMAIL: z.string().max(320).default(''),
  /** Operator WhatsApp number in E.164 for administrative alerts. EMPTY = no WhatsApp admin alerts. */
  ADMIN_ALERT_WHATSAPP: z.string().max(24).default(''),
  /** Minimum minutes between reminders for an alert that is still firing. */
  ADMIN_ALERT_REMINDER_MINUTES: intEnv(5, 1440, 360),
  /** Consecutive failing reports before an alert is labelled a repeated interruption. */
  ADMIN_ALERT_ESCALATION_AFTER: intEnv(1, 100, 3),
  /** Retention of terminal rows in the shared message outbox. */
  MESSAGE_RETENTION_DAYS: intEnv(1, 3650, 30),
  /** Retention of prober history (`monitoring_checks`). */
  MONITORING_RETENTION_DAYS: intEnv(1, 365, 14),
  /** Dev-only: include the verification code in the API response (never in production; refused there). */
  PHONE_VERIFICATION_EXPOSE_CODE_IN_DEV: boolEnv(false),

  /* ---------------------------------------------------------------------- */
  /* M7.5 — live scanner (production market-data and scanner pipeline)       */
  /* ---------------------------------------------------------------------- */

  /**
   * Run the live scanner inside the API process on an interval.
   * The scanner processes real production market data through the full
   * strategy pipeline and generates alerts. It uses advisory locking to
   * prevent overlapping scans and respects subscription entitlements.
   * Disabled by default in development (manual trigger via API).
   */
  SCANNER_ENABLED: boolEnv(false),
  SCANNER_INTERVAL_MS: intEnv(30_000, 3_600_000, 300_000), // 5 minutes default
  SCANNER_PROVIDER_TIMEOUT_MS: intEnv(1_000, 120_000, 15_000),
  SCANNER_MAX_RETRIES: intEnv(0, 10, 3),
  SCANNER_RETRY_BASE_MS: intEnv(100, 60_000, 1_000),
  SCANNER_RETRY_MAX_MS: intEnv(1_000, 120_000, 10_000),
  /** How long a running scanner run may stay `running` before it is recovered. */
  SCANNER_LEASE_MS: intEnv(MIN_SCANNER_LEASE_MS, MAX_SCANNER_LEASE_MS, DEFAULT_SCANNER_LEASE_MS),
  /**
   * Retention for terminal (completed/failed) `scanner_runs` rows, in days (F15).
   * Pruned by the scanner maintenance sweep; running runs and cursors are kept.
   */
  SCANNER_RUN_RETENTION_DAYS: intEnv(
    MIN_SCANNER_RUN_RETENTION_DAYS,
    MAX_SCANNER_RUN_RETENTION_DAYS,
    DEFAULT_SCANNER_RUN_RETENTION_DAYS,
  ),
  /**
   * Shared secret for `POST /api/internal/scanner/{run,maintenance}` (F3).
   * EMPTY = those routes do not exist (404), so an unconfigured deployment
   * exposes no administrative surface at all.
   */
  SCANNER_WORKER_TOKEN: z.string().max(256).default(''),

  /* ---------------------------------------------------------------------- */
  /* Billing FX source observations (read-only monitoring)                   */
  /* ---------------------------------------------------------------------- */

  /**
   * Run the read-only Bank of Ghana USD→GHS observation check inside the API
   * process on an interval. DISABLED by default: the publisher's page shape has
   * not been verified live from this environment, so enabling the schedule is a
   * deliberate operator decision taken after a probe, not a default.
   *
   * This observes what an approved publisher published and records it in an
   * append-only table. It never publishes a billing rate and never prices
   * anything.
   */
  FX_SOURCE_CHECK_ENABLED: boolEnv(false),
  /**
   * Interval between in-process observation checks. Central-bank figures are
   * published once per business day, so the default (6 hours) is already far
   * more frequent than the data changes; the dedup key makes a too-frequent
   * schedule harmless. Safe alongside an external scheduler: both paths
   * serialize through the pinned FX observation advisory lock.
   */
  FX_SOURCE_CHECK_INTERVAL_MS: intEnv(300_000, 86_400_000, 21_600_000),
  /**
   * Per-request timeout for the single outbound read of the publisher's page.
   * The read is ONE attempt with no retry; the next scheduled check is the
   * retry.
   */
  FX_SOURCE_PROVIDER_TIMEOUT_MS: intEnv(1_000, 120_000, 15_000),
  /**
   * Shared secret for `POST /api/internal/billing/fx/source-check`.
   * EMPTY = that route does not exist (404), so an unconfigured deployment
   * exposes no administrative surface at all.
   */
  FX_SOURCE_WORKER_TOKEN: z.string().max(256).default(''),

  /* ---------------------------------------------------------------------- */
  /* P1 — scheduled / pre-emptive candle ingestion                           */
  /* ---------------------------------------------------------------------- */

  /**
   * Run a cache-warm cycle before each scanner tick: pre-fetch candles for
   * the active instrument universe so the scanner's fetch-through reads
   * become pure cache hits. Disabled by default (fetch-through alone works).
   */
  INGESTION_SCHEDULE_ENABLED: boolEnv(false),
  /** Max candles per instrument × timeframe per warm cycle (bounds credits). */
  INGESTION_LOOKBACK_CANDLES: intEnv(50, 5000, 500),
  /** Actual provider historical-range requests allowed per warm cycle. */
  INGESTION_MAX_REQUESTS_PER_CYCLE: intEnv(1, 1000, DEFAULT_SCHEDULED_MAX_REQUESTS_PER_CYCLE),
  /** Minimum delay after the most recent scheduled warm-cycle attempt (zero disables it). */
  INGESTION_MIN_INTERVAL_MS: intEnv(0, 86_400_000, DEFAULT_SCHEDULED_MIN_INTERVAL_MS),

  /* ---------------------------------------------------------------------- */
  /* M10 Gate 9 — external Windows MT5 bridge (demo-only; explicit opt-in)   */
  /* ---------------------------------------------------------------------- */

  /** Read-only bridge health/data is off by default. This does not enable automation. */
  MT5_BRIDGE_ENABLED: boolEnv(false),
  /** Submit path has an independent off-by-default pin; all B1/B2 checks still apply. */
  MT5_BRIDGE_SUBMIT_ENABLED: boolEnv(false),
  MT5_BRIDGE_URL: z.string().max(2048).default(''),
  MT5_BRIDGE_CA_PEM: z.string().max(65_536).default(''),
  MT5_BRIDGE_CLIENT_CERT_PEM: z.string().max(65_536).default(''),
  MT5_BRIDGE_CLIENT_KEY_PEM: z.string().max(65_536).default(''),
  MT5_BRIDGE_HMAC_KEY: z.string().max(512).default(''),
  MT5_BRIDGE_ACCOUNT_REF: z.string().max(128).default(''),
  MT5_BRIDGE_BROKER: z.string().max(128).default(''),
  MT5_BRIDGE_SERVER: z.string().max(128).default(''),
  /** JSON map canonical symbol -> {brokerSymbol, assetClass}; no client symbol mapping accepted. */
  MT5_BRIDGE_SYMBOLS_JSON: z.string().max(16_384).default('{}'),
  MT5_BRIDGE_TIMEOUT_MS: intEnv(250, 30_000, 5_000),

  /* M8.6 — kill-switch & safety controls                                      */
  /* ---------------------------------------------------------------------- */

  /**
   * Deployment-level global kill switch. `true` pins the PLATFORM-wide switch
   * ON for every account regardless of database state — the operator's last-
   * resort brake (usable even when normal tooling/DB access is degraded).
   * It can only be cleared by changing the deployment environment; no API
   * route or profile row can un-pin it. Fail-closed default: absent/false.
   * Live execution is impossible in this platform either way — this stops
   * paper simulation and any future intake, nothing more.
   */
  EXECUTION_GLOBAL_KILL_SWITCH: boolEnv(false),

  /* ---------------------------------------------------------------------- */
  /* Billing PR3 — Paystack SANDBOX (GHS payment currency)                    */
  /* ---------------------------------------------------------------------- */
  /**
   * Paystack SANDBOX (test-mode) secret key for provider-backed billing.
   *
   *  - Empty ⇒ no billing provider is registered at all: no customer
   *    provisioning, no payment initialization, no charge path. Billing is
   *    simply unavailable (fail closed) — it is not an error state.
   *  - The key's PREFIX must match `PAYSTACK_MODE`: test mode accepts only
   *    `sk_test_…`, live mode accepts only `sk_live_…`, and the cross-check
   *    below fails BOOT on any mismatch (the issue is reported on
   *    PAYSTACK_SECRET_KEY). An empty key stays fail-closed/disabled in both
   *    modes: billing simply is not registered. A public key or any other
   *    shape is refused outright. Live mode is therefore never reachable by
   *    accident — it takes the explicit `PAYSTACK_MODE=live` AND a matching
   *    live key, together with the schema/application support this build ships.
   *  - Server-side only: the key never leaves the API process, is never logged
   *    (see the adapter's `describe()`), never reaches a browser and is never
   *    stored in the database.
   */
  PAYSTACK_SECRET_KEY: z
    .string()
    .max(256)
    .default('')
    .refine((value) => value === '' || value.startsWith('sk_test_') || value.startsWith('sk_live_'), {
      message:
        'must be empty or a Paystack key starting with "sk_test_" (test mode) or "sk_live_" (live mode) — public and malformed keys are refused',
    }),
  /**
   * Explicit provider domain: `test` (sandbox, the DEFAULT) or `live`.
   *
   * This is the ONLY switch that selects the domain, and it never works
   * alone: the key prefix must match it (checked below), every composition
   * path threads it explicitly (no layer outside configuration/composition
   * reads this variable), and all services default to `test` when no mode is
   * injected. Setting `PAYSTACK_MODE=live` is NOT a go-live procedure — see
   * docs/environment.md for the operational prerequisites.
   */
  PAYSTACK_MODE: z.enum(['test', 'live']).default('test'),
  /**
   * Billing Step 5.2 — webhook SOURCE-IP ALLOW-LIST for
   * `POST /api/billing/webhook` (comma- or whitespace-separated IPs/CIDRs).
   *
   * EMPTY (default) pins the provider's DOCUMENTED webhook source addresses
   * (52.31.139.75, 52.49.173.169, 52.214.14.220 — the same set in test and
   * live mode; docs/paystack-provider-contract.md §1): the receiver only
   * admits deliveries from addresses the provider documents. Set it to widen
   * or replace the list per deployment (e.g. loopback for local testing).
   * A `/0` entry is refused at boot — it would disable the allow-list while
   * pretending to have one. Defence in depth: the `x-paystack-signature`
   * HMAC-SHA512 check remains the authority.
   */
  PAYSTACK_WEBHOOK_ALLOWED_IPS: z.string().max(2048).default(''),
  /**
   * Per-IP deliveries per minute accepted on the webhook route. Well above
   * the provider's documented delivery/retry rate (hourly retries in test
   * mode), well below the global API limit — an unsigned flood stops here.
   */
  PAYSTACK_WEBHOOK_RATE_LIMIT_MAX: intEnv(1, 1000, 30),
  /** Public browser origin. Empty disables checkout; never inferred from a request. */
  PUBLIC_APPLICATION_ORIGIN: z.string().trim().max(2048).default('').refine((value) => {
    if (value === '') return true;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && url.username === '' && url.password === '' &&
        url.pathname === '/' && url.search === '' && url.hash === '';
    } catch { return false; }
  }, { message: 'must be empty or an HTTPS application origin without credentials, path, query or fragment' }),
  /** Per-request timeout for Paystack calls (ms). */
  PAYSTACK_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(15000),
});

/**
 * Cross-field boot checks. Mismatched mode/key combinations fail BOOT with the
 * issue reported on `PAYSTACK_SECRET_KEY` (the credential is the offending
 * value); an empty key is always allowed (billing stays disabled/fail-closed).
 */
const envSchema = baseEnvSchema.superRefine((values, ctx) => {
  if (values.MT5_BRIDGE_SUBMIT_ENABLED && !values.MT5_BRIDGE_ENABLED) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['MT5_BRIDGE_SUBMIT_ENABLED'], message: 'requires MT5_BRIDGE_ENABLED=true' });
  }
  if (values.MT5_BRIDGE_ENABLED) {
    let validUrl = false;
    try {
      const url = new URL(values.MT5_BRIDGE_URL);
      validUrl = url.protocol === 'https:' && url.username === '' && url.password === ''
        && url.pathname === '/' && url.search === '' && url.hash === '';
    } catch { validUrl = false; }
    if (!validUrl) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['MT5_BRIDGE_URL'], message: 'must be an HTTPS origin without credentials, path, query or fragment' });
    if (!values.MT5_BRIDGE_CA_PEM.includes('-----BEGIN CERTIFICATE-----')
      || !values.MT5_BRIDGE_CLIENT_CERT_PEM.includes('-----BEGIN CERTIFICATE-----')
      || !values.MT5_BRIDGE_CLIENT_KEY_PEM.includes('PRIVATE KEY-----')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['MT5_BRIDGE_CLIENT_CERT_PEM'], message: 'trusted CA, client certificate and private key PEM are required when the bridge is enabled' });
    }
    if (!values.MT5_BRIDGE_ACCOUNT_REF || !values.MT5_BRIDGE_BROKER || !values.MT5_BRIDGE_SERVER) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['MT5_BRIDGE_ACCOUNT_REF'], message: 'demo account, broker and server bindings are required when the bridge is enabled' });
    } else if (!/exness/i.test(values.MT5_BRIDGE_BROKER)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['MT5_BRIDGE_BROKER'], message: 'only an Exness demo broker binding is supported' });
    }
    let symbols: unknown = null;
    try { symbols = JSON.parse(values.MT5_BRIDGE_SYMBOLS_JSON); } catch { /* closed below */ }
    const symbolsParsed = mt5BridgeSymbolMapSchema.safeParse(symbols);
    if (!symbolsParsed.success || Object.keys(symbolsParsed.data ?? {}).length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['MT5_BRIDGE_SYMBOLS_JSON'], message: 'must be a non-empty strict canonical-to-broker symbol map when the bridge is enabled' });
    }
  }
  if (values.MT5_BRIDGE_ENABLED
    && (values.MT5_BRIDGE_HMAC_KEY.length < 32 || !/^[\x21-\x7e]+$/.test(values.MT5_BRIDGE_HMAC_KEY))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['MT5_BRIDGE_HMAC_KEY'], message: 'must be at least 32 printable non-space ASCII bytes when the bridge is enabled' });
  }

  const key = values.PAYSTACK_SECRET_KEY;
  if (values.PAYSTACK_MODE === 'test' && key.startsWith('sk_live_')) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['PAYSTACK_SECRET_KEY'],
      message:
        'must not be a live key ("sk_live_") while PAYSTACK_MODE is "test" — set PAYSTACK_MODE=live explicitly to run in live mode',
    });
  }
  if (values.PAYSTACK_MODE === 'live' && key.startsWith('sk_test_')) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['PAYSTACK_SECRET_KEY'],
      message:
        'must be a live key ("sk_live_") when PAYSTACK_MODE is "live" — a sandbox test key is refused in live mode',
    });
  }
  // Batch 2: a non-default Resend base URL exists only for the local stub.
  // Production refuses it, so mail (and the API key) can never be redirected.
  if (values.RESEND_BASE_URL !== '' && !/^https?:\/\/[^\s/]+$/.test(values.RESEND_BASE_URL)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['RESEND_BASE_URL'],
      message: 'must be an http(s) origin without a path (e.g. http://127.0.0.1:4102)',
    });
  }
  if (values.NODE_ENV === 'production' && values.RESEND_BASE_URL !== '' && values.RESEND_BASE_URL !== 'https://api.resend.com') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['RESEND_BASE_URL'],
      message: 'must be empty in production — a custom Resend base URL is only for local test stubs',
    });
  }
});

/** Email-channel configuration passed to the SMTP provider adapters. */
export type NotificationEmailConfig = SmtpEmailConfigShape & { timeoutMs: number };
export interface NotificationResendConfig { apiKey: string; from: string; baseUrl?: string; }

export interface NotificationPushConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
  enabled: boolean;
  timeoutMs: number;
}

export interface NotificationSecretConfig {
  encryptionKey: string;
}

/** Everything the delivery pipeline needs, derived once at boot. */
export interface NotificationConfig {
  email: NotificationEmailConfig;
  resend: NotificationResendConfig;
  push: NotificationPushConfig;
  secret: NotificationSecretConfig;
  retry: {
    maxAttempts: number;
    baseBackoffMs: number;
    maxBackoffMs: number;
    jitterMs: number;
    leaseMs: number;
    batchSize: number;
    timeoutMs: number;
  };
  /** Explicit feature gate; defaults off and never enables the shared queue. */
  smtpTestEnabled: boolean;
  worker: {
    enabled: boolean;
    intervalMs: number;
    batchSize: number;
    /** Empty ⇒ the internal worker routes are not registered (404). */
    token: string;
  };
  retention: { deliveredRetentionDays: number; failedRetentionDays: number };
  /** 0041 — Meta WhatsApp Business Platform (Cloud API). */
  whatsapp: {
    enabled: boolean;
    token: string;
    phoneNumberId: string;
    apiVersion: string;
    templateName: string;
    templateLanguage: string;
    verificationTemplateName: string;
    verificationTemplateLanguage: string;
    /** EMPTY = inbound webhook (STOP opt-out, delivery status) not available. */
    appSecret: string;
    webhookVerifyToken: string;
  };
  phoneVerification: {
    /** Empty ⇒ the phone verification endpoint is unavailable (503). */
    pepper: string;
    /** Dev/test only; forced false in production. */
    exposeCodesInDev: boolean;
  };
  /** 0041 — administrative alert recipients and flood-control policy. */
  adminAlerts: {
    email: string;
    whatsapp: string;
    reminderMs: number;
    escalationThreshold: number;
  };
  messageRetentionDays: number;
  monitoringRetentionDays: number;
}

/**
 * Billing configuration (PR3). Derived once at boot and handed to the billing
 * composition, which registers the provider ONLY when it is usable.
 *
 * Note what is deliberately NOT here: an FX rate, a price, a provider plan id
 * or a provider base URL. Rates and plan mappings are server-side DATA with
 * their own authority (migration 0032), the catalogue is code, and the
 * provider host is a constant in the adapter — a deployment cannot choose any
 * of them. The `mode` IS here (and only here): it pairs with the key at boot
 * and is passed down explicitly by composition.
 */
export interface BillingConfig {
  /** The only billing provider (`paystack`). */
  provider: 'paystack';
  /**
   * The configured provider domain (`PAYSTACK_MODE`): `test` (sandbox, the
   * default) or `live`. Derived ONCE at boot from configuration and handed to
   * every composition path — never re-read from the environment anywhere else.
   */
  mode: 'test' | 'live';
  /** True only in test/sandbox mode (display + legacy checks). */
  sandbox: boolean;
  /** True only in live mode; still never an execution path. */
  live: boolean;
  /** True when a usable key for the configured mode is present. */
  enabled: boolean;
  /** Per-request timeout for provider calls (ms). */
  timeoutMs: number;
  /** Commercial (catalogue) currency. Always USD. */
  commercialCurrency: 'USD';
  /** Payment currency customers are charged in (Ghana). */
  paymentCurrency: 'GHS';
  /** Approved maximum FX rate age at pricing time, in seconds. */
  fxMaxAgeSeconds: number;
  /** Step 5.2 — webhook receiver transport settings. */
  webhook: {
    /** Parsed source-IP allow-list (documented provider IPs by default). */
    allowedIps: WebhookAllowListEntry[];
    /** Per-IP deliveries per minute accepted on the webhook route. */
    rateLimitMax: number;
  };
}

export interface ScannerConfig {
  enabled: boolean;
  intervalMs: number;
  providerTimeoutMs: number;
  maxRetries: number;
  retryBaseMs: number;
  retryMaxMs: number;
  leaseMs: number;
  /** Terminal scanner-run retention in days (F15). */
  runRetentionDays: number;
  /** Empty ⇒ the internal scanner worker routes are not registered (404). */
  workerToken: string;
}

/**
 * Billing FX **source observation** configuration (read-only monitoring).
 *
 * Note what is deliberately NOT here: no publisher URL, no host, no source id
 * and no rate. The approved publisher and its URL are constants in
 * `@veltrixeye/contracts`, the schema pins the URL as a CHECK, and no
 * deployment may choose who the platform treats as an authority. What IS here
 * is only how often an operator wants the check to run, how long the read may
 * take, and whether a token-protected internal route exists.
 */
export interface FxSourceConfig {
  /** Run the observation check on an interval inside this process. */
  enabled: boolean;
  intervalMs: number;
  /** Timeout for the single outbound read of the publisher's page. */
  timeoutMs: number;
  /** Empty ⇒ the internal FX source route is not registered (404). */
  workerToken: string;
}

/**
 * P1 — Scheduled/pre-emptive candle ingestion.
 *
 * When enabled, the scanner worker runs a cache-warm cycle before each scan,
 * pre-fetching candles for the active universe so the scanner's fetch-through
 * reads become pure cache hits (zero provider calls during the scan itself
 * for already-cached ranges).
 */
export interface ScheduledIngestionConfig {
  /** Enable scheduled ingestion before each scanner cycle. */
  enabled: boolean;
  /** Max candles to fetch per instrument × timeframe per warm cycle. */
  lookbackCandles: number;
  /** Maximum actual provider requests allowed per warm cycle. */
  maxRequestsPerCycle: number;
  /** Minimum milliseconds between scheduled warm-cycle attempts (any outcome). */
  minIntervalMs: number;
}

/**
 * Validated environment plus the derived values the app needs at boot.
 * `trustedProxies` is `TRUSTED_PROXY_CIDRS` parsed, validated and normalised
 * (see apps/api/src/trust-proxy.ts) — the list handed to Fastify's
 * `trustProxy`, which is what makes `req.ip` non-client-controlled.
 * `notification` is the M7.3 delivery configuration (email credentials,
 * retry policy, worker invocation, retention).
 * `scanner` is the M7.5 live scanner configuration.
 */
export type AppConfig = z.infer<typeof envSchema> & {
  trustedProxies: string[];
  notification: NotificationConfig;
  scanner: ScannerConfig;
  fxSource: FxSourceConfig;
  scheduledIngestion: ScheduledIngestionConfig;
  billing: BillingConfig;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // M10 validates opt-in transport settings without enabling or registering a transport.
  validateExecutionTransportConfig(env);
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    // Deliberately loud: a misconfigured environment must fail at boot, not at runtime.
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  let trustedProxies: string[];
  try {
    trustedProxies = parseTrustedProxies(result.data.TRUSTED_PROXY_CIDRS);
  } catch (err) {
    // Same fail-fast contract as the schema above: a malformed trust list must
    // stop the boot rather than silently change who may speak for the client.
    throw new Error(`Invalid environment configuration:\n  - TRUSTED_PROXY_CIDRS: ${(err as Error).message}`);
  }
  let webhookAllowedIps: WebhookAllowListEntry[];
  try {
    webhookAllowedIps = parsePaystackWebhookAllowList(result.data.PAYSTACK_WEBHOOK_ALLOWED_IPS);
  } catch (err) {
    // Same fail-fast contract: a malformed webhook allow-list must stop the
    // boot rather than silently widen or narrow who may deliver events.
    throw new Error(`Invalid environment configuration:\n  - PAYSTACK_WEBHOOK_ALLOWED_IPS: ${(err as Error).message}`);
  }

  const values = result.data;
  return {
    ...values,
    trustedProxies,
    notification: {
      email: {
        host: values.SMTP_HOST,
        port: values.SMTP_PORT,
        // 'auto': implicit TLS on the submission-over-TLS port, STARTTLS otherwise.
        secure:
          values.SMTP_SECURE === 'always'
            ? true
            : values.SMTP_SECURE === 'never'
              ? false
              : values.SMTP_PORT === 465,
        user: values.SMTP_USER,
        pass: values.SMTP_PASS,
        from: values.NOTIFICATION_FROM,
        timeoutMs: values.NOTIFICATION_PROVIDER_TIMEOUT_MS,
      },
      resend: {
        apiKey: values.RESEND_API_KEY,
        from: values.NOTIFICATION_FROM,
        baseUrl: values.RESEND_BASE_URL,
      },
      push: {
        publicKey: values.VAPID_PUBLIC_KEY,
        privateKey: values.VAPID_PRIVATE_KEY,
        subject: values.VAPID_SUBJECT,
        enabled: values.PUSH_ENABLED,
        timeoutMs: values.PUSH_PROVIDER_TIMEOUT_MS,
      },
      secret: {
        encryptionKey: values.WEBHOOK_SECRET_ENCRYPTION_KEY,
      },
      retry: {
        maxAttempts: values.NOTIFICATION_MAX_ATTEMPTS,
        baseBackoffMs: values.NOTIFICATION_BACKOFF_BASE_MS,
        maxBackoffMs: values.NOTIFICATION_BACKOFF_MAX_MS,
        jitterMs: values.NOTIFICATION_BACKOFF_JITTER_MS,
        leaseMs: values.NOTIFICATION_LEASE_MS,
        batchSize: values.NOTIFICATION_WORKER_BATCH_SIZE,
        timeoutMs: values.NOTIFICATION_PROVIDER_TIMEOUT_MS,
      },
      whatsapp: {
        enabled: values.WHATSAPP_ENABLED,
        token: values.WHATSAPP_TOKEN,
        phoneNumberId: values.WHATSAPP_PHONE_NUMBER_ID,
        apiVersion: values.WHATSAPP_API_VERSION,
        templateName: values.WHATSAPP_TEMPLATE_NAME,
        templateLanguage: values.WHATSAPP_TEMPLATE_LANGUAGE,
        verificationTemplateName: values.WHATSAPP_VERIFICATION_TEMPLATE_NAME,
        verificationTemplateLanguage: values.WHATSAPP_VERIFICATION_TEMPLATE_LANGUAGE,
        appSecret: values.WHATSAPP_APP_SECRET,
        webhookVerifyToken: values.WHATSAPP_WEBHOOK_VERIFY_TOKEN,
      },
      phoneVerification: {
        pepper: values.PHONE_VERIFICATION_PEPPER,
        exposeCodesInDev: values.PHONE_VERIFICATION_EXPOSE_CODE_IN_DEV && values.NODE_ENV !== 'production',
      },
      adminAlerts: {
        email: values.ADMIN_ALERT_EMAIL,
        whatsapp: values.ADMIN_ALERT_WHATSAPP,
        reminderMs: values.ADMIN_ALERT_REMINDER_MINUTES * 60_000,
        escalationThreshold: values.ADMIN_ALERT_ESCALATION_AFTER,
      },
      messageRetentionDays: values.MESSAGE_RETENTION_DAYS,
      monitoringRetentionDays: values.MONITORING_RETENTION_DAYS,
      smtpTestEnabled: values.NOTIFICATION_SMTP_TEST_ENABLED,
      worker: {
        enabled: values.NOTIFICATION_WORKER_ENABLED,
        intervalMs: values.NOTIFICATION_WORKER_INTERVAL_MS,
        batchSize: values.NOTIFICATION_WORKER_BATCH_SIZE,
        token: values.NOTIFICATION_WORKER_TOKEN,
      },
      retention: {
        deliveredRetentionDays: values.NOTIFICATION_RETENTION_DELIVERED_DAYS,
        failedRetentionDays: values.NOTIFICATION_RETENTION_FAILED_DAYS,
      },
    },
    scanner: {
      enabled: values.SCANNER_ENABLED,
      intervalMs: values.SCANNER_INTERVAL_MS,
      providerTimeoutMs: values.SCANNER_PROVIDER_TIMEOUT_MS,
      maxRetries: values.SCANNER_MAX_RETRIES,
      retryBaseMs: values.SCANNER_RETRY_BASE_MS,
      retryMaxMs: values.SCANNER_RETRY_MAX_MS,
      leaseMs: values.SCANNER_LEASE_MS,
      runRetentionDays: values.SCANNER_RUN_RETENTION_DAYS,
      workerToken: values.SCANNER_WORKER_TOKEN,
    },
    fxSource: {
      enabled: values.FX_SOURCE_CHECK_ENABLED,
      intervalMs: values.FX_SOURCE_CHECK_INTERVAL_MS,
      timeoutMs: values.FX_SOURCE_PROVIDER_TIMEOUT_MS,
      workerToken: values.FX_SOURCE_WORKER_TOKEN,
    },
    scheduledIngestion: {
      enabled: values.INGESTION_SCHEDULE_ENABLED,
      lookbackCandles: values.INGESTION_LOOKBACK_CANDLES,
      maxRequestsPerCycle: values.INGESTION_MAX_REQUESTS_PER_CYCLE,
      minIntervalMs: values.INGESTION_MIN_INTERVAL_MS,
    },
    billing: {
      provider: 'paystack',
      mode: values.PAYSTACK_MODE,
      sandbox: values.PAYSTACK_MODE === 'test',
      live: values.PAYSTACK_MODE === 'live',
      enabled: values.PAYSTACK_SECRET_KEY !== '',
      timeoutMs: values.PAYSTACK_TIMEOUT_MS,
      commercialCurrency: 'USD',
      paymentCurrency: 'GHS',
      fxMaxAgeSeconds: BILLING_FX_POLICY.maxAgeSeconds,
      webhook: {
        allowedIps: webhookAllowedIps,
        rateLimitMax: values.PAYSTACK_WEBHOOK_RATE_LIMIT_MAX,
      },
    },
  };
}

export function isProduction(config: AppConfig): boolean {
  return config.NODE_ENV === 'production';
}
