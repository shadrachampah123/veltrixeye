# Security

M1 establishes the security baseline every later milestone builds on.
This is a *baseline*, not a claim of full production hardening —
remaining items are listed at the bottom.

## Authentication

- **Password hashing**: argon2id (`argon2` package). Only the hash is
  stored (`users.password_hash`). Weak passwords are rejected at
  register (zod rules in `packages/contracts/src/auth.ts`).
- **Sessions**: server-side, 30-day default TTL (configurable, max 90).
  The cookie carries a random token; the DB stores only its **sha256
  hash**, so a database leak does not leak active sessions.
- **Cookie**: `HttpOnly`, `SameSite=Strict`, path `/`, `Secure`
  automatically in production (`COOKIE_SECURE=auto` → secure when
  `NODE_ENV=production`).
- **Authorization boundary**: every strategy/version/setup read and
  write is owner-scoped in `StrategyService`; another user's resources
  return **404** (not 403) so existence is never disclosed.
- **No user enumeration**: register reports a conflict only for a
  *valid* email that already exists; login uses one generic
  `Invalid email or password` 401 for both wrong-password and
  unknown-user, with **dummy argon2 verification** on the unknown-user
  path so response timing doesn't distinguish the two.
- **Session hygiene (M7.2)**: expired sessions are removed at API boot
  (`runStartupHousekeeping` — the platform runs no scheduler by design, so
  boot is the cleanup point), bounding `sessions` growth; `GET
  /api/users/me` returns at most `MAX_SESSIONS_LISTED` (100) newest
  sessions plus the caller's current session whenever it would otherwise
  be cut off by the cap.

## Input validation

- Every HTTP route validates its body/query/params with the shared zod
  schemas from `@veltrixeye/contracts` *before* any service call.
- Strict objects: unknown fields are rejected (`strict()`), so clients
  can't smuggle extra keys into stored configs.
- JSON body limit 256 KB (`bodyLimit`).
- Malformed JSON and other framework parse errors are mapped to a
  structured 400 (`invalid_input`), never a 500.

## Transport & header hardening (helmet + app config)

- `Content-Security-Policy: default-src 'none'` — the API serves no
  browser content, so the CSP is deny-all.
- `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy:
  same-origin`, `Cross-Origin-Opener-Policy: same-origin`,
  `Origin-Agent-Cluster: ?1`, `X-Permitted-Cross-Domain-Policies: none`.
- `X-Powered-By` hidden.
- **No CORS headers are emitted at all** — there is no `@fastify/cors`
  registration and no `WEB_ORIGIN` variable. This is deliberate and
  *stricter* than an allowlist: without `Access-Control-Allow-Origin`,
  browsers refuse to read any cross-origin response from the API, and
  preflights are not answered. The web app never makes a cross-origin
  call — `next.config.mjs` rewrites same-origin `/api/*` to
  `API_INTERNAL_BASE` server-side — and the session cookie is
  `SameSite=Strict`, so it is not sent on cross-site requests either.
  If a future client needs direct cross-origin API access, add
  `@fastify/cors` with an explicit origin allowlist (never `*`) and
  document the variable here.

## Rate limiting

- Global: 300 req/min per IP.
- `POST /api/auth/login`: **10/min per IP** (brute-force).
- `POST /api/auth/register`: **5/hour per IP** (account spam).
- `POST /api/users/me/password`: **5/min per IP** (M7.2 — a credential
  endpoint: it verifies the current password, so it is limited like login
  and register; 5/min is far above legitimate use).
- `GET /api/market-data/candles`: **60/min per IP**.
- `POST /api/market-data/backfill`: **5/min per IP**.
- `POST …/versions/:versionId/evaluate`: **20/min per IP** (M3).
- `POST …/versions/:versionId/detect`: **20/min per IP** (M4).
- `POST /api/setups/:setupId/transitions`: **60/min per IP** (M4).
- `POST /api/setups/:setupId/score`: **20/min per IP** (M5).
- `POST /api/backtests`: **20/min per IP** (M6).
- `POST /api/setups/:setupId/alerts`: **20/min per IP** (M6 — generation
  writes an alert + a delivery-ledger row, so it gets the same ceiling as the
  other write-side engine endpoints).
- `POST /api/alerts/:id/acknowledge`: **60/min per IP** (M6 — idempotent
  bookkeeping, deliberately higher than generation but still bounded).
- `POST /api/internal/notifications/deliveries/run` and
  `…/maintenance`: **30/min per IP** (M7.3 — administrative, additionally
  gated by a shared secret; see below).
- `POST /api/execution/safety/kill-switch/activate` and `…/clear`: **15/min
  per IP**; `POST /api/execution/safety/emergency-stop`: **6/min per IP**
  (M8.6). These are fail-safe controls: the limits exist to bound abuse loops,
  never to make stopping harder than acting — arming and emergency stop are
  idempotent, and reads (`GET /api/execution/safety*`) are unlimited beyond
  the global cap.
- `POST /api/billing/webhook`: **30/min per IP** (Billing Step 5.2 —
  `PAYSTACK_WEBHOOK_RATE_LIMIT_MAX`). Far above the provider's documented
  delivery/retry cadence, far below the global cap, so an unsigned flood
  stops here before it spends any database work. The route additionally sits
  behind a source-IP allow-list and an HMAC signature check (see the billing
  webhook section below).
- All are per-IP limits configured in `apps/api/src/app.ts` (global) and
  the route modules (per-route overrides); the auth, evaluate, detect, alert
  generation and alert acknowledgement limits each have a dedicated 429
  regression test (the alert tests also assert the 20-then-429 and 60-then-429
  boundaries, and that a rate-limited request never writes a duplicate alert,
  delivery or audit event).
- 429 responses carry a structured body
  (`{error:{code:'rate_limited', message:'... Try again in Ns.'}}`).
- **"Per IP" means an IP the caller cannot choose** — see the next section.
  A limit keyed on a client-controlled header is not a limit.

## Client IP attribution (proxy trust)

Every per-IP limit, `audit_events.ip` and `sessions.ip` come from Fastify's
`req.ip`, which is derived from `X-Forwarded-For` by walking the chain from the
TCP peer outward and stopping at the **first address that is not in the trusted
proxy list**. The list is therefore a security boundary:

- The app is configured with an explicit list
  (`trustProxy: config.trustedProxies`, from `TRUSTED_PROXY_CIDRS`), never
  `true` and never a number — see `apps/api/src/trust-proxy.ts` for the
  topology and the reasoning.
- The default pins Render's internal hops (`loopback`, `linklocal`,
  `uniquelocal`) plus **Cloudflare's published edge ranges**, because all
  traffic to a Render public web service enters through Cloudflare. Direct
  callers to the API origin are attributed to their real address, and any
  `X-Forwarded-For` values they add sit to the left of the entry Cloudflare
  appended, so they are never reached.
- `trustProxy: true` (the pre-hardening value) trusted every hop, making
  `req.ip` the leftmost — i.e. caller-supplied — value: rotating that header
  minted a fresh bucket per request and bypassed all five limits.
- A number is **not** "trust N hops" in Fastify 5: it fails closed and trusts
  nothing, which would collapse every caller into a single shared bucket
  (safe against spoofing, but one abuser could lock out all logins). Fastify's
  own types reject a number here, so it cannot be set by accident.
- A `/0` entry, a malformed address, an unknown name or an empty list are
  **rejected at boot** (`Invalid environment configuration: -
  TRUSTED_PROXY_CIDRS: …`). "Trust everybody" is not expressible.
- Regressions are pinned by tests:
  `apps/api/test/trust-proxy.test.ts` (parsing, defaults, and side-by-side
  behaviour of the pinned list vs `true` vs a number) and the F1 blocks in
  `apps/api/test/api.test.ts` (rotating spoofed headers against the global,
  login and candles limits through a simulated Render chain).
- **Vercel-proxied traffic** resolves to Vercel's egress address on this path
  alone (Vercel publishes no egress range). Since Stage A PR 2 the web app's
  middleware signs the browser address it sees at Vercel's edge
  (`X-VeltrixEye-Client`, HMAC-SHA256 with `CLIENT_IP_SIGNING_SECRET`) and the
  API keys the limiter on the verified address — see
  [Signed client-IP forwarding](#signed-client-ip-forwarding-stage-a-pr-2--2026-12-06-checkpoint)
  below. The CIDR walk is unchanged and remains the fallback for every request
  without a valid token (direct traffic, health checks, webhooks, forged or
  expired tokens). Details and the operational checklist:
  [environment.md](./environment.md#signed-client-ip-forwarding-client_ip_signing_secret).

## Billing webhook receiver (Step 5.2)

`POST /api/billing/webhook` is the only network path into the billing event
normalizer, and it is unauthenticated by session **by design** — the provider
cannot hold a session. Its authentication is the signature, and it is layered:

- **Existence is the first gate.** The route is registered only when a sandbox
  key is configured; with no key the endpoint is a 404, never a half-configured
  surface. There is nothing to probe and nothing to brute-force.
- **Rate limit** (per non-spoofable `req.ip`, see above) bounds unsigned
  floods before they spend database work.
- **Source-IP allow-list** admits only the provider's documented delivery
  addresses by default (`PAYSTACK_WEBHOOK_ALLOWED_IPS` widens it per
  deployment; `/0` is refused at boot). Defence in depth — the signature is
  the authority.
- **Signature over the RAW body.** `x-paystack-signature` is hex HMAC-SHA512
  keyed by the sandbox secret key, verified against the exact received bytes
  with a constant-time compare, **before** the body is parsed. Missing,
  malformed and wrong signatures collapse to one identical 401 that echoes
  nothing.
- **Redaction at rest.** Only canonical identity fields and a SHA-256 payload
  hash are persisted (migration 0031); the raw payload is never stored or
  logged. Refusal reasons are sanitized to one line, bounded to 600 chars and
  replaced whole when credential-shaped (the column CHECK is the backstop).
- **Idempotent by construction.** A replayed delivery collapses onto the
  existing ledger row via the UNIQUE idempotency key; it is acknowledged, not
  re-applied. Receipt is **not** confirmation: the receiver writes
  `billing_provider_events` (`received`) and never touches `subscriptions`,
  entitlements or an execution gate.

The receiver lives in `apps/api/src/billing-webhook.ts` (transport) and
`packages/core/src/billing/webhook.ts` (signature → parse → normalize →
resolve → persist) — deliberately outside `packages/providers/paystack`,
which a pinned test keeps free of any receiver. Full detail:
[paystack-provider-contract.md](./paystack-provider-contract.md) §2.2.

## Audit log

`audit_events` (append-only, trigger-guarded) records: registration,
login, failed login, logout, session revocation, password change
(success + failure), strategy create/update/publish/deprecate/delete,
`market_data.backfill`, `strategy.evaluated`, `setup.detected`,
`setup.transitioned`, `setup.scored`, `backtest.created`/`backtest.replayed`/
`backtest.failed`, and the alert lifecycle — `alert.created`,
`alert.replayed`, `alert.delivery_recorded`, `alert.skipped` and
`alert.acknowledged` ([alerts.md](./alerts.md#6-audit-events)).
Rows carry user id, action, IP, user agent, and metadata.

Every row carries the acting request's IP and user agent (M7.2): the
service-layer strategy lifecycle events (`strategy.created`,
`strategy.updated`, `strategy.deleted`, `strategy.version_created`,
`strategy.version_updated`, `strategy.version_published`,
`strategy.version_deprecated`) now receive the request context from the
HTTP layer, so no audit event is left without attribution.

Alert audit events are written to mirror exactly what happened: a dedup replay
emits `alert.replayed` (never a second `alert.created`) and
`alert.delivery_recorded` is emitted only when a ledger row was actually
inserted, so the log cannot be misread as two deliveries. Generation is
explicitly invoked (no scheduler), so every alert in the log has a matching
user request.

## Emergency stop hierarchy (M8.6)

The M8.6 safety controls form one-way brakes: **every safety endpoint can make
the platform stop MORE, and none can make it run MORE.**

- Kill-switch `activate`/`clear`/`emergency-stop` refuse `scope=global` at
  the schema level (the user-facing enum omits it) and again in the service
  (`403`); the global switch is operator/environment territory only. Clearing
  requires a reason — an unexplained disarm is not possible through this API.
- `EXECUTION_GLOBAL_KILL_SWITCH=true` cannot be overridden from inside the
  app: `KillSwitchService` ORs the environment pin into every read, so no DB
  row or request can un-activate it, and `GET /api/execution/safety` reports
  `globalForcedByEnvironment` honestly.
- The loss-limit circuit breaker writes through the SAME audited path
  (`kill_switches` + `kill_switch_events` + `audit_events`, source
  `circuit_breaker`); `risk_policies.circuit_breaker_enabled` is
  platform-owned — user policy PATCHes cannot disable the breaker.
- Switch history is owner-scoped; cross-tenant arm/clear attempts observe a
  masked `404` identical to “nonexistent”. `audit_events` metadata for safety
  actions carries scope/target/reason — no secrets, ever.
- Deliberate asymmetry inherited from M8.1 and kept: position exits and
  reconciliation are NOT kill-switch-blocked (risk reduction stays available
  during an incident); only NEW entry is refused. Turning automation OFF is
  always allowed; turning it ON additionally refuses (409) while any switch is
  armed.

## Audit log additions

Safety actions emit `safety.kill_switch_activated`,
`safety.kill_switch_cleared`, `safety.emergency_stop` and
`safety.circuit_breaker_tripped` to `audit_events` (append-only, trigger-
guarded, ip + user-agent) — the emergency stop additionally mirrors a
`execution_events` row so the execution ledger alone answers “when did this
account stop?”. `kill_switch_events` is append-only by its own guard trigger.

## Alert delivery is stub-only (M6)

*(M7.3 note: the request path is unchanged — generation still writes only the
local stub ledger row. M7.3 added a durable outbox + worker that delivers
**outside** the request; see
[Alert notification delivery (M7.3)](#alert-notification-delivery-m73) below.)

- **No external delivery exists in this milestone.** The only delivery
  implementation is `StubAlertSender` (`channel: 'stub'`), which renders a
  deterministic sha256 payload hash locally and is recorded in the append-only
  `alert_deliveries` ledger. No email, webhook or push is sent; no vendor SDK,
  no outbound HTTP client, no SMTP, and no new secret or provider credential is
  introduced by alerts.
- **The guard is enforced in code, not by convention.** `AlertService` throws
  `NonStubSenderError` at construction for any sender whose channel is not
  `stub`, so real delivery cannot be switched on by configuration, environment
  variable or a one-line wiring change; it needs a reviewed change that also
  relaxes the guard. Regression tests (API + core) assert both the refusal and
  that a full generate → acknowledge flow performs **zero** network calls
  (fetch/http/https/TLS/DNS sockets are spied on; the only sockets observed are
  the local Postgres pool's, and the spy is proven live with a deliberate local
  probe).
- **Owner scoping and masked 404s are inherited, not re-implemented.** Alerts
  belong to the caller through the existing chain
  (`alerts.user_id` → `setups.strategy_version_id` → `strategies.user_id`).
  Foreign or unknown setups, alerts and acknowledgements all return a plain
  **404** with the same body as a genuinely missing resource, so alert
  existence is never disclosed. A test asserts a cross-user attempt leaves the
  victim's alert untouched (`pending`, no timestamp) and invisible in the
  attacker's list.
- **Generation is gated and cannot be coerced.** Only `confirmed`/`triggered`
  setups with an existing M5 score at the detection anchor, passing the
  version's `minQualityScore`, may generate; terminal setups are refused;
  dedup by `(setup_id, trigger_state)` plus a unique ledger key mean repeated
  or concurrent requests (verified with 8 parallel calls) produce exactly one
  alert and one ledger row.
- **Payloads are licensing-safe.** The alert body carries levels and score
  references only — never raw candles, provider symbols or vendor payloads.
- **Residual risk (accepted, documented).** Until a real channel is added, a
  user cannot be notified out-of-band: alerts are visible only through the
  authenticated API/UI. Real delivery must ship with an outbox + worker,
  per-channel redaction, retry/backoff and delivery-rate limits
  ([alerts.md](./alerts.md#10-future-channelprovider-architecture)).

## Webhook and push secret storage (M9.2 hardened)

Webhook signing secrets and push subscription keys are now encrypted at rest via AES-256-GCM using `WEBHOOK_SECRET_ENCRYPTION_KEY` (32-byte base64). See [webhook delivery security](./webhook-delivery.md).

- **Encrypted at rest:** `notification_preferences.signing_secret_encrypted`, `notification_webhook_deliveries.signing_secret_encrypted`, `notification_push_deliveries.signing_secret_encrypted` with `signing_secret_key_version`. Plaintext columns kept nullable for safe migration, new writes store encrypted and null plaintext. Reads prefer encrypted, fallback plaintext for existing rows.
- **Production fail-closed:** `createSecretManager` throws at boot in `NODE_ENV=production` if `WEBHOOK_SECRET_ENCRYPTION_KEY` missing/invalid — no silent fallback to NoopSecretManager. Dev/test may use Noop only via explicit fixture. Render's encrypted env vars alone do NOT constitute DB secret protection.
- **Never exposed:** secrets never in API responses, logs, audit metadata, errors, payloads, DTOs. Webhook secret input write-only (••••), push `p256dh`/`auth` never returned, VAPID private key server-only never in `describe()`, logs, errors, audit.
- **Redaction:** `redactSecrets` scrubs encryption key, VAPID private key, SMTP pass, push keys from `last_error` and log lines.
- **Push:** VAPID private key server-only, public key via authenticated `GET /api/notifications/push/vapid-public-key`. Subscription endpoint HTTPS-only, keys strictly validated base64url, outcome mapping 200/201 delivered, 404/410 permanent (expired), 429/5xx retryable, timeout retryable.

## Alert notification delivery (M9.2)

- **Three-way fairness:** lifetime `email_claims, webhook_claims, push_claims` in `notification_delivery_fairness` under advisory lock `611_231_008` + `FOR UPDATE`, durable across cleanup/cascade/retry/stale/restart, balanced round-robin from `last_channel`, capacity filling when a queue empty, worker identity cannot bias, concurrent workers cannot lose ledger updates, rollback cannot advance ledger.
- **Push provider:** Web Push with VAPID, endpoint HTTPS validation, strict subscription schema, private key never in responses/logs/describe/errors/audit, outcome handling as above.
- **Preferences UI:** Settings includes email/webhook/push, quiet hours, strategy routing, write-only secret inputs, permission states (unsupported/default/granted/denied), subscribe/unsubscribe flow, service worker `public/sw.js` handles push and notificationclick safely, no hard-coded branding.
- **M8.7 unchanged, M9.1 fairness preserved, automation OFF, live execution impossible.**

## Alert notification delivery (M7.3)

- **The request path still performs no external I/O.** Generating an alert
  writes the alert, its stub ledger row and **one** durable outbox job in a
  single transaction; delivery happens later, in the worker. Regression tests
  assert zero network calls during generation even with SMTP configured.
- **Administrative routes are invisible until configured.**
  `POST /api/internal/notifications/deliveries/{run,maintenance}` require the
  `x-veltrixeye-worker-token` header; when `NOTIFICATION_WORKER_TOKEN` is unset
  they return **404** (not 401), so an unconfigured deployment advertises no
  administrative surface. The token is compared in constant time over SHA-256
  digests, and the routes are additionally rate limited (30/min per IP).
- **The worker endpoints accept no content.** Their bodies accept only
  `batchSize` / retention days; ids, recipients, channels and payloads are
  rejected with 400. A caller can say "process a batch", never "send this".
- **Owner scoping of notification records.** `GET
  /api/alerts/:alertId/notifications` is session-authenticated and owner-scoped;
  foreign, unknown and malformed ids are masked **404**s. The DTO exposes
  status, attempts, failure category, provider and timestamps only — never the
  recipient, the rendered payload, the provider error or an upstream id.
- **Credentials stay server-side and out of logs.** SMTP settings are read from
  the API environment and held by the adapter; `describe()` (the boot log)
  publishes host/port/from/auth-mode only. Provider errors are redacted before
  they are stored in `last_error` or written to a log line, and the deployment
  also hands the worker a scrubber for the credentials it configured. Worker log
  lines carry job id, alert id, user id, channel, attempt, status, provider,
  response code and failure category — no recipient, no payload, no secret.
- **No fake delivery.** With no configured provider a job is recorded
  `unavailable` (never `delivered`), and it is terminal, so a misconfigured
  deployment cannot spin on retries. `unavailable` jobs are re-queued
  automatically — bounded by the batch size — once a configured provider exists.
- **Duplicates are prevented at four levels**: `UNIQUE (alert_id, channel)`,
  `UNIQUE (idempotency_key)`, `FOR UPDATE SKIP LOCKED` claiming, and a stable
  per-job `Message-ID` so a receiver can collapse a retry after a timeout.
- **Bounded retries.** `attempts <= max_attempts` is a `CHECK` constraint, the
  claim requires `attempts < max_attempts`, and staleness recovery dead-letters
  a job whose lease expired repeatedly — an infinite loop is not expressible.
- **Retention deletes only finished work**: aged `delivered` (30 d) and
  `failed` (120 d) rows; `pending`, `processing` and `unavailable` rows are
  never deleted.

## Live scanner external invocation (M7.5 / F3)

- **Administrative routes are invisible until configured.**
  `POST /api/internal/scanner/{run,maintenance}` require the
  `x-veltrixeye-worker-token` header; when `SCANNER_WORKER_TOKEN` is unset they
  return **404** (not 401), so an unconfigured deployment advertises no
  administrative surface. The token is compared in constant time over SHA-256
  digests, session cookies alone return **401**, and the routes are rate
  limited (30/min per IP).
- **Strict request contracts.** `POST /api/internal/scanner/run` accepts only
  `{ force?: boolean, leaseMs?: number }` and `POST /api/internal/scanner/maintenance`
  accepts only `{ leaseMs?: number }` (`.strict()`). Strategy IDs, user IDs,
  symbols and custom payloads are rejected with 400.
- **Bounded, redacted responses and logs.** Internal scanner responses strip
  tenant/strategy identifiers (`triggeredBy`, `strategyId`, `errors`) via
  `redactScannerRunForOperator` and sanitize error text (`sanitizeScannerError`,
  max 240 chars, scrubbing URLs, bearer tokens, key-value secrets, deployment
  secrets, and UUIDs) before persistence, logging, or HTTP serialization.

## Data integrity as security

- Strategy version immutability (0007 triggers) — published history
  cannot be silently rewritten by any code path, including "oops"
  admin scripts.
- Append-only guards on `setup_state_events` and `setup_scores` — engine
  output history is tamper-evident.
- Ownership + cascade rules mean a user's delete cannot touch another
  user's data.
- **Platform-managed reference data (M7.2)**: the shared `instruments`
  table is global, read-only reference data. A strategy version may only
  **reference** instruments that already exist; user input can neither
  mint new rows nor rewrite a platform instrument's `display_name`.
  Unknown symbols are rejected with a 400 at version write time. (The
  pre-M7.2 upsert let any user create symbols that then appeared in every
  other user's scope-`all` evaluations and market lists, and rename shared
  instruments for everyone.)

## Secrets & environment

- **No secrets in source control, none in the frontend.** `.env.example`
  is a template; `.env` (generated by `npm run setup` with a random local
  DB password) is git-ignored. Production credentials are supplied by the
  operator via the deployment environment — this repo never contains
  them, and the code contains no invented production values.
- `DATABASE_SSL_MODE` (`disable | require | verify-full`) is explicit per
  environment; production is expected to run `verify-full`.
- **Paystack key posture is mode-checked at boot.** `PAYSTACK_MODE` (absent =
  `test`, the fail-closed default) selects which key prefix is acceptable:
  `sk_test_` for test, `sk_live_` for live, a mismatch refuses startup and the
  rejected key is never echoed. An empty key stays disabled in either mode.
  Setting `PAYSTACK_MODE=live` is configuration only — not a go-live
  procedure (see `docs/billing.md` → *Live mode is configuration, not a
  go-live procedure*).
  Only the configuration/composition layer reads these variables; no provider,
  service or route reads the environment.
- The web app calls the API **same-origin** (Next rewrites `/api/*` to
  the internal API base, `API_INTERNAL_BASE`) — no cross-origin exposure,
  no browser-visible backend URL, cookies work without CORS acrobatics.

## Error handling

- Domain errors map to canonical shapes
  (`{error:{code, message, fields?}}`); unexpected errors return a
  generic 500 with a message that leaks nothing about internals.
- 404s for unknown *routes* return JSON (consistent client handling).

### Error logging (server side)

The response body is not the only place an error can leak. A raw exception
handed to the logger writes its **message** to the production log sink, and a
driver or provider error can carry a database password, a connection string or
a submitted API key inside that message.

- **No call site logs a raw exception.** Every failure path in `apps/api/src`
  goes through `logErrorSafely` (`apps/api/src/safe-error-log.ts`), which
  projects the thrown value to `{ type, message, code }`, substitutes every
  configured secret (`configuredSecrets(config)`), and truncates. This covers
  the central error handler in `errors.ts` — i.e. every unhandled exception
  API-wide — as well as the billing routes.
- **Only the route *pattern* is logged, never `req.url`.** The concrete URL can
  carry a token or an identifier in its query string.
- **Pino-level redaction is the backstop, not the primary control.**
  `LOGGER_REDACT_PATHS` (`apps/api/src/app.ts`) censors `err.stack`,
  `err.message`, `Authorization`/`Cookie` headers and any field named like a
  credential. So a future `req.log.error({ err })` is censored rather than
  leaked — but that path loses the message entirely, which is why routes log a
  scrubbed, truncated `error.message` instead.
- **Diagnostics are preserved, not suppressed.** An operator still gets the
  error type, the driver code, a redacted reason, the route pattern, the method
  and the request id.
- **Logging is off outside production**, so a logging regression is invisible to
  a normal test run. `apps/api/test/error-log-safety.test.ts` and the logging
  cases in `billing-portal.test.ts` assert on what a real Pino logger emits
  through a capture sink, and were proven by negative control.

Known limits: redaction is pattern- and known-value-based, so it cannot catch
an unknown secret embedded in an unmigrated call site's message; and Fastify
writes its own `incoming request` line at INFO level carrying the full URL —
safe today because no route reads a credential from the query string, which
`apps/api/test/request-url-logging.test.ts` enforces.

## Known remaining items (post-M1)

- No account email verification or password reset flow (intentionally
  out of M1 scope).
- CSRF: mitigated by `SameSite=Strict` cookies + no wildcard CORS; a
  dedicated CSRF scheme is not needed for the current API shape but
  should be revisited if cross-site forms are ever added.
- No request signing / API keys (single-client SaaS for now).
- Requests proxied by the web app share one rate-limit bucket **until
  `CLIENT_IP_SIGNING_SECRET` is configured on both the API and the web
  deployment** (Stage A PR 2 implemented the signed client-identity header; the
  owner controls activation) — see
  [Signed client-IP forwarding](#signed-client-ip-forwarding-stage-a-pr-2--2026-12-06-checkpoint).
  Direct API traffic is attributed per real client address.
- **Alert delivery is local-only in M6** (`stub` channel + ledger). Real
  email/webhook/push needs an outbox + worker and provider credentials, and is
  deliberately deferred — see [alerts.md](./alerts.md#10-future-channelprovider-architecture).
- Production deployment hardening (TLS termination, WAF, secret manager,
  least-privilege DB roles) is an operational task for deployment time — see
  [milestones.md](./milestones.md). Note that **server-side error-log redaction
  is now implemented** — see
  [Error logging (server side)](#error-logging-server-side). The scheduled
  ingestion path (`packages/core/src/market-data/scheduled.ts`) still logs
  unredacted `err.message` through a `console.*` worker logger; `pg` was
  confirmed not to echo the connection password in the connection-error cases
  tested, so this is low severity, but it is unhardened and tracked here.

## Risk engine (M8.2)

- **Server-authoritative.** A client `{ approved: true }` is not a risk
  decision. The execution gate requires a persisted `decisionId` and
  `engineVersion` issued by `RiskEngineService`.
- **Ceilings are unweakenable.** `PATCH /api/risk/policy` rejects values
  outside `PLATFORM_RISK_CEILINGS`; database CHECKs make a 50% risk
  setting unrepresentable. Owner-scoped reads (masked by session).
- **No P&L injection.** Daily/weekly/consecutive loss counters live in
  `risk_account_states` and have no public writer. Client-supplied P&L is
  not an argument to `evaluate`.
- **No secrets.** Risk tables have no credential columns; `[risk]` logs
  carry ids, outcome and rejection code only. See [risk.md](./risk.md).
- **No execution path.** There is still no order-placement endpoint.
  Automation remains OFF.

## Account recovery and e-mail verification (Batch 2, migration 0042) — 2026-12-06 checkpoint

The first "known remaining item" above (no e-mail verification / password
reset) is now implemented; the others are unchanged. Full description in
[account-recovery.md](./account-recovery.md). Security summary:

- **Tokens:** 256-bit CSPRNG, base64url (43 chars, shape pinned by the
  contracts), stored **only** as a SHA-256 digest (`account_tokens.token_hash`),
  30 min (reset) / 24 h (verification) TTL, single use via an atomic
  `UPDATE … WHERE consumed_at IS NULL … RETURNING`, superseded by any newer
  request, purpose- and address-bound. Never logged, never returned, never
  persisted in raw form (which is why account mail bypasses the outbox).
- **Enumeration:** `POST /api/auth/forgot-password` returns a byte-identical
  generic body for known, unknown and throttled addresses, and sends it
  **before** any account-specific work starts (the lookup, mint, audit row and
  mail run afterwards as tracked background work), so response timing cannot
  depend on account existence or on the mail provider. Verification endpoints
  answer generically and the resend throttle is only visible to the
  authenticated owner.
- **Brute force / abuse:** per-IP route limits (5/10/20/5 per 15 min per
  route, under the global 300/min) **and** per-account limits (1 / 60 s,
  5 / hour, serialised by a non-blocking advisory lock — a concurrent loser is
  refused at once instead of waiting on a pooled connection). A wrong reset
  token never reaches Argon2.
- **Links travel in the URL fragment** (`/reset-password#token=…`), never in
  the query string: fragments are not sent to servers, so the token stays out
  of hosting access logs, `Referer` headers and analytics; the page scrubs it
  from the address bar after reading it. A password **change** revokes every
  outstanding reset link (same transaction as the session revocation), so a
  link requested before a change is dead afterwards. Post-response mail sends
  are drained by `onClose` (`BackgroundTasks`) so a Render SIGTERM during a
  deploy does not drop a mail that was promised a moment earlier.
- **Reset:** one transaction — consume token, replace the Argon2id hash
  (existing `hashPassword`, existing `passwordSchema`), revoke **every**
  session, revoke sibling links; requester gets a fresh session. Exactly one
  of N concurrent presenters wins.
- **CSRF:** the new POST routes are anonymous (the link is the credential) or
  session-authenticated under the existing `SameSite=Strict` cookie policy;
  no cross-site form can forge a reset without possessing the token. The
  verify route is safe to trigger cross-site: it only marks the token owner's
  address as verified.
- **Configuration:** `RESEND_BASE_URL` exists only for local stubs and is
  refused by production boot, so mail (and the API key) cannot be redirected.
  Link origins come from `PUBLIC_APPLICATION_ORIGIN` parsed as a bare HTTPS
  origin — never from a request.
- **No lock-out:** `users.email_verified_at` is nullable and verification is
  not an access gate; existing users keep full access.

## Signed client-IP forwarding (Stage A PR 2) — 2026-12-06 checkpoint

Closes audit item **P0-2**: every browser behind the Vercel `/api/*` rewrite
shared one rate-limit bucket (5 registrations/hour and 10 logins/minute for the
whole site), because the rewrite leaves from a Vercel egress address that
cannot be pinned in `TRUSTED_PROXY_CIDRS` and the project does not buy Vercel
Static IPs.

**Mechanism.** `apps/web/middleware.ts` (Edge runtime, matcher `/api/:path*`)
runs before the rewrite. It reads the client address only from headers Vercel's
edge overwrites (`x-vercel-forwarded-for`, then `x-real-ip`; never the raw
`x-forwarded-for`), deletes any `X-VeltrixEye-Client` header the browser sent,
and sets its own token `v1.<iat>.<nonce>.<ip>.<HMAC-SHA256>` as a *request*
header (HMAC key `CLIENT_IP_SIGNING_SECRET`, Web Crypto, server-side only). The
API (`apps/api/src/client-identity.ts`) verifies format/version, `net.isIP`,
age ≤ 60 s, future skew ≤ 30 s, the HMAC in constant time against the current
and (optionally) previous secret, and a single-use nonce in a bounded in-memory
replay cache. The single global `keyGenerator` of `@fastify/rate-limit` returns
the verified address when all checks pass and `req.ip` otherwise, so every
route-level limit inherits the behaviour. Nothing else about `req.ip`,
`audit_events.ip` or `sessions.ip` changes in this PR.

**Threat coverage** (tests in `apps/api/test/client-identity.test.ts`, 29
cases: 16 pure-verifier, 3 configuration, 10 through the real limiter):

| Threat | Result |
|---|---|
| Browser chooses its own bucket via `X-Forwarded-For` | unchanged: ignored by the pinned trust list (F1 regressions still green) |
| Browser sends its own `X-VeltrixEye-Client` | deleted by the middleware before signing; sent directly to the API it fails verification and the request is keyed on `req.ip` |
| Forged / tampered / wrong-key token | `bad_signature` ⇒ fallback key; the claimed address is never keyed (tests 2, 12) |
| Captured token replayed | `replay` ⇒ fallback key (single use) |
| Expired (older than 60 s) or future (more than 30 s ahead) token | `expired` / `future` ⇒ fallback key |
| Malformed token or non-address in the token | `malformed` / `invalid_ip` ⇒ fallback key; never a 5xx |
| Attacker impersonates a victim to exhaust the victim's login quota | not possible without the secret; every attempt lands on the attacker's own/egress bucket while the victim's stays fresh (test 12) |
| Secret disclosure | secret never leaves server-side code (not `NEXT_PUBLIC_*`, pinned by a web test that walks the web tree); log lines carry only a reason code; boot fails on a weak configured value |

**What it does not do.** It does not change the trust list, does not trust any
unsigned header, does not affect direct API traffic, health checks, webhooks or
internal calls (no token ⇒ `req.ip`), and does not touch billing, auth logic or
the database. It is **off until the owner configures the secret on both
deployments**; with the secret absent on either side behaviour is exactly the
pre-PR behaviour (shared egress bucket, never attacker-chosen). Replay
protection is per API process (one instance on Render Free).

**Operation.** Generation (`openssl rand -hex 32`), API-first rollout,
rollback, rotation via `CLIENT_IP_SIGNING_SECRET_PREVIOUS`, and the
missing-secret behaviour are documented in
[environment.md](./environment.md#signed-client-ip-forwarding-client_ip_signing_secret).
In Vercel the variable **must** be of the write-only **Sensitive** (*Secret*)
type and enabled for **Production only** — Preview only when preview testing is
deliberately required — because every environment that holds the key is a
client-identity authority for the API's rate limiter (review finding, medium).
No production configuration, secret or deployment was changed by the PR.

## Web security headers (B3-4 Stage C) — 2026-12-07 checkpoint

Web-only change (`apps/web/next.config.mjs`). Nothing here touches the API
(its helmet headers are unchanged — see
[Transport & header hardening](#transport--header-hardening-helmet--app-config)),
the middleware, Vercel/Render configuration or any environment variable.

### Where they live and what is sent

All web headers are produced by `headers()` in `apps/web/next.config.mjs` —
the single source; `apps/web/test/security-headers.test.ts` imports that file
and pins every value, and the E2E journey compares the served headers against
it. Next.js does **not** apply `headers()` to the external `/api/*` rewrite,
so proxied API responses carry the API's own helmet headers only (verified
over HTTP; pinned by the E2E journey). `middleware.ts` is unchanged: it still
runs for `/api/*` only, writes request headers only (the signed client-IP
token) and no response header.

| Header | Value | Applies to |
|---|---|---|
| `X-Content-Type-Options` | `nosniff` | every non-API response (unchanged) |
| `X-Frame-Options` | `DENY` | every non-API response (unchanged; legacy browsers) |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | every non-API response (unchanged) |
| `Content-Security-Policy` | enforcing policy below | every non-API response |
| `Content-Security-Policy-Report-Only` | full policy below | every non-API response |
| `Permissions-Policy` | deny list below | every non-API response |
| `Strict-Transport-Security` | `max-age=63072000` | **only** when the request arrived over HTTPS (`x-forwarded-proto: https`, set by Vercel) |
| `X-Powered-By` | removed (`poweredByHeader: false`) | — |

No header is set in more than one place, and `vercel.json` defines no
`headers`, so nothing is duplicated or conflicting (the E2E journey counts raw
header lines).

### Content-Security-Policy

Two headers generated from **one** directive list in `next.config.mjs`:

```
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
img-src 'self' data:; font-src 'self'; connect-src 'self'; worker-src 'self';
frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'self';
frame-ancestors 'none'; upgrade-insecure-requests
```

- `Content-Security-Policy-Report-Only` sends the whole list (reports, never
  blocks).
- `Content-Security-Policy` sends the whole list **except `default-src` and
  `script-src`**, which are enforced today for everything else: no plugins
  (`object-src 'none'`), no `<base>` hijacking (`base-uri 'self'`), no
  cross-origin form posts (`form-action 'self'`), **no framing**
  (`frame-ancestors 'none'`, with `X-Frame-Options: DENY` for legacy
  browsers), fetch/XHR/WebSocket only to this origin (`connect-src 'self'` —
  every browser call is the same-origin `/api/*` proxy), workers only from
  this origin (`worker-src 'self'` — `public/sw.js` for Web Push), no frames
  (`frame-src 'none'`), images only same-origin or `data:`, fonts same-origin,
  styles same-origin plus inline.

Why `script-src` and `default-src` are report-only (measured, not assumed):

- Every App Router page streams its RSC payload as inline `<script>` tags —
  11–25 per page in the production build of this app. Only a per-request
  nonce can allow them under a strict `script-src`.
- A nonce is applied at render time from the request's CSP header, so
  Next.js requires **dynamic rendering for every page** when nonces are used
  (Next.js docs, "How nonces work in Next.js"). Verified on the installed
  15.5.29: with a nonce-setting middleware the routes still prerender, the
  HTML is served from the prerender cache and **none** of the inline scripts
  carries the nonce — an enforcing policy would block hydration.
- Forcing every page dynamic (`await connection()`) disables static
  optimisation and ISR and CDN caching of HTML and adds a render per request
  — the reverse of the B3-2 static-prerendering design. That trade-off is an
  owner decision, so until it is taken the script directives report instead
  of block. `'unsafe-inline'` for scripts was **not** used as a shortcut.

Why `'unsafe-inline'` appears in `style-src` only: React `style` props with
data-driven values (e.g. `flex` in `components/scanner-observability.tsx`)
can neither carry a nonce nor be hashed. CSS injection cannot execute script.
If every inline style is eventually replaced by classes, drop
`'unsafe-inline'` from `style-src` (the test pins where it may appear).

`upgrade-insecure-requests` is omitted in development (`NODE_ENV`) so the
dev server and its HMR websocket are untouched; on the HTTPS production origin
it upgrades any `http://` subresource.

No third-party origins, no wildcards, no `'unsafe-eval'`, no `'unsafe-hashes'`.

### Permissions-Policy

`accelerometer=(), autoplay=(), browsing-topics=(), camera=(),
clipboard-read=(), clipboard-write=(), display-capture=(), encrypted-media=(),
fullscreen=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(),
payment=(), picture-in-picture=(), usb=()`

Every powerful feature the app does not use is denied outright; nothing is
allow-listed. Web Push (`lib/push.ts`) needs none of them (notifications are
a permission prompt, not a Permissions-Policy feature); Paystack checkout is a
top-level link to Paystack's own origin, not an embedded payment sheet. To
allow a feature, change its entry to `=(self)` and say why in the test.

### Strict-Transport-Security

- HTTPS is enforced by the platform: Vercel redirects every `http://` request
  to `https://` (308) before the app runs, and already sends
  `strict-transport-security: max-age=63072000` for custom domains. An
  application-set header **replaces** that default, so the app sends the
  same `max-age=63072000` — never a shorter value, which would weaken the
  policy already in force for returning visitors.
- **No `includeSubDomains`** (the API host and any other subdomain are not
  verified for it) and **no `preload`** (effectively irreversible).
- Sent only when the request came over HTTPS (`x-forwarded-proto: https`),
  as RFC 6797 §7.2 requires; over plain HTTP (local `next start`, the E2E
  journey) it is absent. On a non-Vercel HTTPS host the same header applies.

### Changing the policy safely

1. Edit the directive list or the deny list in `next.config.mjs`. Both CSP
   headers derive from it, so they cannot drift.
2. Extend `apps/web/test/security-headers.test.ts` — it pins every directive,
   forbids wildcards/external origins/`unsafe-eval`, and allows
   `'unsafe-inline'` only in `style-src`.
3. Before promoting a directive from report-only to enforcing, deploy and read
   the browser console on each page type (landing, pricing, help, support,
   legal, login, dashboard, scanner, settings) for
   `Content-Security-Policy-Report-Only` violations. The only expected ones
   today are inline-script reports from the document itself (the RSC payload
   the nonce would cover); anything naming an external URL, or any violation
   under `img/connect/font/frame/object/base-uri/form-action`, is a real finding.
4. `npm run web:build`, then `curl -sI http://127.0.0.1:3000/pricing` (and
   with `-H 'x-forwarded-proto: https'` for HSTS); the E2E journey asserts the
   same on a real `next start`.

### Remaining work / limitations

- `default-src` and `script-src` are report-only until nonce-based CSP
  (dynamic rendering on every page) is approved; the enforcing policy
  therefore does not restrict scripts. Moving to a nonce requires a layout/
  page change (`await connection()` or `export const dynamic = 'force-dynamic'`)
  and accepting the loss of static/ISR/CDN-cached HTML.
- There is no `report-to` / `report-uri` endpoint: report-only violations are
  visible only in a developer's browser console, not collected from visitors.
  A reporting endpoint would be new API surface and is out of Stage C scope.
- The Vercel Toolbar on preview deployments (if enabled) posts to
  `https://vercel.com`, which `connect-src 'self'` blocks; the application
  itself is unaffected. Allow `https://vercel.com` for `VERCEL_ENV=preview`
  builds only if the toolbar is needed.
- Production verification is the owner's: after deploy,
  `curl -sI https://www.veltrixeye.com/pricing | grep -iE 'content-security|permissions|strict|referrer|x-frame|x-content|powered'`
  should show each header once, HSTS `max-age=63072000`, and no `x-powered-by`.
