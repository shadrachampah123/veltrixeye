# Environment Configuration

VeltrixEye is configured **entirely through environment variables**. There are
no hard-coded secrets and no environment-specific code paths.
`.env.example` is a template; the real `.env` / `.env.local` files are
git-ignored and never contain values you would commit.

## How configuration is loaded

- **`npm run setup`** (`scripts/setup.mjs`) generates:
  - a repo-root `.env` with local-dev values for the API + embedded
    Postgres (a random 16-byte database password), and
  - `apps/web/.env.local` with the web app's local values.
  It **never overwrites** an existing file.
- At boot, the API's `loadDotEnv()` (`apps/api/src/config.ts`) reads the
  root `.env` and fills `process.env` for keys that are **not already set**.
  **Real environment variables always win over `.env`.**
- `loadConfig()` validates every variable against a zod schema and
  **fails fast at boot** with an itemized error if anything is missing or
  malformed. A misconfigured environment crashes loudly on start, not
  silently at runtime.

## API variables (`apps/api`)

| variable | type / values | default | notes |
|---|---|---|---|
| `NODE_ENV` | `development` \| `test` \| `production` | `development` | switches prod behavior (e.g. Secure cookies). |
| `PORT` | int 1–65535 | `4000` | API listen port. |
| `HOST` | string | `0.0.0.0` | API bind address. |
| `DATABASE_URL` | connection string | **required** | secret 1 of 2 (with `TWELVE_DATA_API_KEY`). |
| `DATABASE_SSL_MODE` | `disable` \| `require` \| `verify-full` | `disable` | production should use `verify-full`. |
| `DATABASE_POOL_MAX` | int 1–50 | `10` | pool size. |
| `DATABASE_STARTUP_TIMEOUT_MS` | int 1000–300000 | `60000` | overall wall-clock budget for the boot-time database readiness wait (`waitForDatabase` in `apps/api/src/startup.ts`); every per-probe timeout and retry sleep is clamped to fit inside it. Raise it only if the database host takes longer than 60 s to accept connections. |
| `SESSION_COOKIE_NAME` | string 3–64 | `ve_session` | renaming forces re-login. |
| `COOKIE_SECURE` | `auto` \| `always` \| `never` | `auto` | `auto` = Secure only in production. |
| `SESSION_TTL_DAYS` | int 1–90 | `30` | session lifetime. |
| `LOG_LEVEL` | string | `info` | fastify log level. |
| `TRUSTED_PROXY_CIDRS` | comma/space-separated CIDRs, IPs, or `loopback`\|`linklocal`\|`uniquelocal` | Cloudflare edge + Render-internal ranges | **Security boundary**: the only proxies allowed to speak for the client in `X-Forwarded-For`. Decides `req.ip`, which keys every rate limit and is stored in `audit_events.ip` / `sessions.ip`. Replaces (never appends to) the default; a `/0` or malformed entry fails the boot. See [Client IP attribution](#client-ip-attribution-trusted_proxy_cidrs). |
| `CLIENT_IP_SIGNING_SECRET` | secret, ≥ 32 printable chars | *(empty = feature off)* | Stage A PR 2. HMAC-SHA256 key the API uses to **verify** the signed client identity (`X-VeltrixEye-Client`) the web app attaches to `/api/*` rewrites, so rate limits key on the real browser address instead of the shared Vercel-egress bucket. Must equal the web app's `CLIENT_IP_SIGNING_SECRET`. **Server-only, never logged.** A present value shorter than 32 chars or containing whitespace fails the boot. Generate: `openssl rand -hex 32`. Rollout/rotation: [below](#signed-client-ip-forwarding-client_ip_signing_secret). |
| `CLIENT_IP_SIGNING_SECRET_PREVIOUS` | secret, ≥ 32 printable chars | *(empty = none)* | Verification-only copy of the previous key, kept during a rotation so tokens minted just before the switch still verify. Clear ≥ 2 minutes after the web app signs with the new key. |
| `TWELVE_DATA_API_KEY` | secret, ≤128 chars | *(empty = no market data)* | M2 primary provider key. **Server-side only** — never in the repo, image, or browser. Unset: API boots, market routes answer 502. Production display requires a Business (Venture+) plan — see [provider-licensing.md](./provider-licensing.md). |
| `TWELVE_DATA_BASE_URL` | URL | `https://api.twelvedata.com` | Provider REST base (override for tests only). |
| `TWELVE_DATA_TIMEOUT_MS` | int 1000–120000 | `15000` | Per-request upstream timeout. |
| `TWELVE_DATA_MAX_RPM` | int 1–10000 | `50` | Client-side upstream cap (keep under plan credits/min). |
| `TWELVE_DATA_CRYPTO_EXCHANGE` | string 1–32 | `Binance` | Pinned crypto venue (defines the stored series — don't change casually). |
| `PAYSTACK_MODE` | `test` \| `live` | `test` | Provider domain. **Absent = `test`: the sandbox remains the default.** `test` requires an `sk_test_` key, `live` requires an `sk_live_` key, and a mismatch fails startup (the rejected key is never echoed); an unknown value fails startup too. `PAYSTACK_MODE=live` is **not a go-live procedure** — it only selects the domain this build is configured for; see `docs/billing.md` → *Live mode is configuration, not a go-live procedure* for the operator checklist it does **not** perform. Only configuration/composition reads this variable; no business or provider code reads the environment. |
| `PAYSTACK_LIVE_PLAN_CODES` | JSON object with exactly the four slots `pro-monthly`, `pro-annual`, `elite-monthly`, `elite-annual` → provider-issued `PLN_…` codes | *(empty = live registration unavailable)* | **Operator tooling only** (`npm run billing:provision:live`); the API never reads it. The four LIVE plan codes the Paystack dashboard issued for plans an operator already created there — **not a secret, but never committed**: leave it empty in every checked-in file. Absent, partial, malformed or Starter-bearing configuration refuses before any database write (fail closed); the codes may also be supplied as four `--plan <slot>=<PLN_…>` flags, which take precedence. See `docs/billing.md` → *Live plan registration*. |
| `PAYSTACK_SECRET_KEY` | secret, ≤256 chars, **prefix must match `PAYSTACK_MODE`** (`sk_test_` in test, `sk_live_` in live) | *(empty = billing unavailable)* | Billing PR3. A key whose prefix contradicts `PAYSTACK_MODE` — or any other shaped key (`pk_*`, `sk_…` without a domain) — fails the boot. Empty ⇒ billing is **disabled in either mode**: the Paystack provider is **not registered** (the registry stays empty and a caller fails loudly) — fail closed, never a half-configured provider. **Server-side only**: never in the repo, an image, a log, a response or the database. |
| `PAYSTACK_TIMEOUT_MS` | int 1000–60000 | `15000` | Per-request timeout for the single Paystack HTTP attempt. There is **no retry** (Paystack documents retries for webhooks, not for outbound calls) and no configurable base URL: the adapter talks to `https://api.paystack.co` and nothing else. |
| `PAYSTACK_WEBHOOK_ALLOWED_IPS` | comma/whitespace-separated IPs/CIDRs | *(empty = documented provider IPs)* | Billing Step 5.2. Source-IP allow-list for `POST /api/billing/webhook`. Empty pins the provider's **documented** delivery addresses (`52.31.139.75`, `52.49.173.169`, `52.214.14.220` — same set in test and live). A `/0` entry is refused at boot. Defence in depth: the `x-paystack-signature` HMAC check remains the authority. The route itself exists **only** when `PAYSTACK_SECRET_KEY` is set. |
| `PAYSTACK_WEBHOOK_RATE_LIMIT_MAX` | int 1–1000 | `30` | Billing Step 5.2. Deliveries per minute per IP accepted on the webhook route. Far above the provider's documented delivery/retry cadence, far below the global API limit — an unsigned flood stops here. |
| `PUBLIC_APPLICATION_ORIGIN` | absolute **https** origin — no credentials, path, query or fragment | *(empty = checkout disabled)* | Billing PR-C, surfaced in the browser by Billing Step 9. The public origin of the web app (e.g. `https://app.example.com`) and the ONLY source of the checkout callback URL: the API derives `<origin>/settings` and never infers an origin from a request, so `Host` / `X-Forwarded-Host` / `X-Forwarded-Proto` cannot redirect a payment. Empty ⇒ `POST /api/billing/checkout` fails closed (`callback_not_configured`, 502) and the `/settings` checkout surface shows that refusal instead of a payment link — nothing else in the app changes. Also the origin used in notification links (in-app `data.link` stays relative; e-mail/WhatsApp bodies get `<origin><link>`; an empty or non-https value falls back to `https://www.veltrixeye.com`). `npm run setup` and `.env.example` do **not** set it, so local development has no checkout until an operator adds it; a non-https value, a path, a query, a fragment or embedded credentials fail the boot. **Server-side only** — never a `NEXT_PUBLIC_*` variable, and Step 9 adds no new variable. |
| `RESEND_API_KEY` | secret, ≤512 chars | *(empty)* | Preferred email transport. When set with `NOTIFICATION_FROM`, uses Resend HTTPS (port 443); takes precedence over SMTP. |
| `SMTP_HOST` | string | *(empty)* | Legacy SMTP fallback, used only when `RESEND_API_KEY` is empty. |
| `SMTP_PORT` | int 1–65535 | `587` | 587 = submission + STARTTLS (required), 465 = implicit TLS. |
| `SMTP_SECURE` | `auto` \| `always` \| `never` | `auto` | `auto` = implicit TLS on port 465 only; STARTTLS is mandatory otherwise. |
| `SMTP_USER` | string | *(empty = no AUTH)* | SMTP username (often the vendor's API key). |
| `SMTP_PASS` | secret, ≤512 chars | *(empty)* | SMTP password. **Server-side only** — never logged, never returned by a route, redacted out of provider errors. |
| `NOTIFICATION_FROM` | ≤320 chars | *(empty)* | From address, e.g. `VeltrixEye Alerts <alerts@example.com>`. |
| `NOTIFICATION_PROVIDER_TIMEOUT_MS` | int 1000–120000 | `15000` | Per-attempt provider budget. |
| `NOTIFICATION_MAX_ATTEMPTS` | int 1–10 | `5` | Send attempts per job before it is dead-lettered. |
| `NOTIFICATION_BACKOFF_BASE_MS` | int 1000–600000 | `30000` | Attempt *n* waits `base · 2^(n-1)` ms. |
| `NOTIFICATION_BACKOFF_MAX_MS` | int 1000–21600000 | `3600000` | Backoff cap. |
| `NOTIFICATION_BACKOFF_JITTER_MS` | int 0–60000 | `5000` | Deterministic per-job jitter that spreads retry bursts. |
| `NOTIFICATION_LEASE_MS` | int 5000–3600000 | `120000` | Lease duration; the active per-job lease is renewed every third of this interval, and an expired row is eligible for recovery. |
| `NOTIFICATION_WORKER_ENABLED` | `true` \| `false` | `true` | Run the delivery worker on an interval inside the API process. |
| `NOTIFICATION_WORKER_INTERVAL_MS` | int 5000–3600000 | `60000` | Interval between batches. |
| `NOTIFICATION_WORKER_BATCH_SIZE` | int 1–200 | `25` | Maximum jobs processed per run; each job is claimed only immediately before its own send. |
| `NOTIFICATION_WORKER_TOKEN` | secret, ≤256 chars | *(empty)* | Shared secret for `POST /api/internal/notifications/deliveries/*` (external cron). **Empty ⇒ those routes return 404.** |
| `NOTIFICATION_SMTP_TEST_ENABLED` | `true` \| `false` | `false` | Explicit opt-in for `POST /api/internal/notifications/smtp-test`; also requires `NOTIFICATION_WORKER_TOKEN` and configured SMTP. Uses a fixed recipient and a separate one-time claim. Keep disabled except during an explicitly approved diagnostic. A definitive SMTP AUTH/configuration rejection releases the claim because no message was accepted; timeouts and other ambiguous outcomes consume it permanently. |
| `NOTIFICATION_RETENTION_DELIVERED_DAYS` | int 1–3650 | `30` | How long delivered rows are kept. |
| `NOTIFICATION_RETENTION_FAILED_DAYS` | int 1–3650 | `120` | How long dead letters are kept (failure audit trail). |
| `WEBHOOK_SECRET_ENCRYPTION_KEY` | secret, 32-byte base64 | *(empty, required in production)* | M9.2 AES-256-GCM key for webhook signing secrets and push keys at rest. **Server-only, never logged, never returned, redacted.** Production fails closed if missing/invalid. Generate: `openssl rand -base64 32`. Render's encrypted env vars alone do NOT constitute DB secret protection. |
| `VAPID_PUBLIC_KEY` | string, base64url | *(empty = push unavailable)* | M9.2 VAPID public key for Web Push. Safe to expose via authenticated `GET /api/notifications/push/vapid-public-key`. |
| `VAPID_PRIVATE_KEY` | secret, base64url | *(empty = push unavailable)* | M9.2 VAPID private key — **server-only, never logged, never returned, never in describe(), redacted**. |
| `VAPID_SUBJECT` | string, mailto/https | *(empty = push unavailable)* | M9.2 VAPID subject claim, e.g. `mailto:alerts@example.com`. |
| `PUSH_ENABLED` | `true` \| `false` | `true` | M9.2 enable push channel. `false` disables push provider (jobs become `unavailable`). |
| `PUSH_PROVIDER_TIMEOUT_MS` | int 1000–120000 | `15000` | M9.2 per-attempt push provider budget. |
| `SCANNER_ENABLED` | `true` \| `false` | `false` | M7.5 / F3 live scanner. `false` (dev default) ⇔ scanner only runs when triggered via API; `true` starts an overlap-safe in-process ticker that calls `scanner.runWorkerOnce()` every `SCANNER_INTERVAL_MS`. Safe with concurrent triggers and external scheduler invocations due to advisory locking. |
| `SCANNER_INTERVAL_MS` | int 30000–3600000 | `300000` | Interval between scanner runs when `SCANNER_ENABLED=true` (5m default). |
| `SCANNER_RUN_RETENTION_DAYS` | int 1–3650 | `90` | How long `completed` and `failed` `scanner_runs` rows are kept before the maintenance sweep prunes them (F15). `running` and `partial` rows and `scanner_cursors` are never pruned. Pinned to `90` in `render.yaml`; the window the last sweep applied is reported by `GET /api/health` → `retention.scannerRuns.lastSweepRetentionDays`. |
| `SCANNER_LEASE_MS` | int 30000–7200000 | `1800000` | How long a `running` scan may remain open before `recoverStaleRuns` / `runWorkerOnce` marks it `failed` (`recovered: stale running run after restart`). |
| `SCANNER_PROVIDER_TIMEOUT_MS` | int 1000–120000 | `15000` | Per-request provider timeout for scanner fetches. |
| `SCANNER_MAX_RETRIES` | int 0–10 | `3` | Retry attempts for transient provider failures. |
| `SCANNER_RETRY_BASE_MS` | int 100–60000 | `1000` | Base backoff for retries. |
| `SCANNER_RETRY_MAX_MS` | int 1000–120000 | `10000` | Max backoff cap. |
| `SCANNER_WORKER_TOKEN` | secret, ≤256 chars | *(empty)* | Shared secret for `POST /api/internal/scanner/run` and `POST /api/internal/scanner/maintenance` (external scheduler). **Empty ⇒ those routes return 404.** |
| `FX_SOURCE_CHECK_ENABLED` | no (default `false`) | `false` | Run the read-only Bank of Ghana USD→GHS observation check on an interval inside the API process. It records what the publisher published; it **never** publishes a billing rate. Leave off until the publisher's page has been verified live — see [billing.md](./billing.md). |
| `FX_SOURCE_CHECK_INTERVAL_MS` | no (default `21600000`; 300000–86400000) | `21600000` | Interval between in-process observation checks (6 h by default; the publisher's figures change once per business day). |
| `FX_SOURCE_PROVIDER_TIMEOUT_MS` | no (default `15000`; 1000–120000) | `15000` | Timeout for the single outbound read of the publisher's page. One attempt, no retry. |
| `FX_SOURCE_WORKER_TOKEN` | secret, ≤256 chars | *(empty)* | Shared secret for `POST /api/internal/billing/fx/source-check` (external scheduler). **Empty ⇒ that route returns 404.** Grants no publication: the route only observes. |
| `INGESTION_SCHEDULE_ENABLED` | `true` \\| `false` | `false` (**`true` in `render.yaml`**) | P1 scheduled / pre-emptive candle ingestion. `true` runs a cache-warm cycle before each scanner tick so fetch-through reads become cache hits. Off by default and enabled in production through the blueprint (set `false` there and redeploy to turn it back off). |
| `INGESTION_LOOKBACK_CANDLES` | int 50–5000 | `500` (`500` in `render.yaml`) | P1. Max candles per instrument × timeframe per warm cycle — bounds provider credits. Only read while `INGESTION_SCHEDULE_ENABLED` is true. |
| `INGESTION_MAX_REQUESTS_PER_CYCLE` | int 1–1000 | `8` (`8` in `render.yaml`) | P1. Hard cap on actual provider requests in one scheduled warm cycle; cache hits do not consume the budget. A cycle that reaches the cap stops **cleanly**: the remaining pairs are deferred (`pairsDeferred`) rather than failed, and the pair order rotates each cycle so a small budget cannot starve the same pairs forever. Only read while `INGESTION_SCHEDULE_ENABLED` is true. |
| `INGESTION_MIN_INTERVAL_MS` | int 0–86400000 | `900000` (15 minutes; `900000` in `render.yaml`) | P1. Minimum delay after the most recent scheduled warm-cycle attempt (failed and partial attempts count, so a broken provider is not retried on every tick); `0` disables the cooldown (the advisory lock still prevents overlapping cycles). Only read while `INGESTION_SCHEDULE_ENABLED` is true. |
| `EXECUTION_GLOBAL_KILL_SWITCH` | `true` \| `false` (strict) | `false` | M8.6 deployment-level global kill switch. `true` pins the platform-wide emergency stop ON for EVERY account regardless of database state: new execution (automation gates and paper simulation) is refused, `GET /api/execution/automation` reports `global_kill_switch_forced_by_environment`, and no API can clear the pin — only changing this value and redeploying. It GRANTS nothing; live execution remains impossible either way. |

Empty-string values (a platform dashboard often writes one for a skipped
secret) are treated as "not set" for the numeric variables above, so they fall
back to the default instead of failing the boot with `NaN`.

**M8.2 introduces no new environment variables** for the risk engine (it is
entirely server-side configuration: platform ceilings + per-user policy
rows). Future provider credentials stay out of the database. **M8.6 adds
exactly one variable** — `EXECUTION_GLOBAL_KILL_SWITCH` above — and it is a
stop, not a feature flag: leaving it unset/false is the normal state, and the
only way it changes behavior is by making MORE refuse.

### Client IP attribution (`TRUSTED_PROXY_CIDRS`)

`req.ip` is not a raw socket value: Fastify walks the `X-Forwarded-For` chain
from the TCP peer outward and returns the **first address that is not in the
trusted list**. The list therefore decides who is allowed to claim a client
address — and `req.ip` is the key for every rate limit (300/min global,
10/min login, 5/h register, 60/min candles, 5/min backfill) as well as the
value written to `audit_events.ip` and `sessions.ip`.

The default pins exactly the infrastructure in front of the deployed API:

| Hop | Trusted entries | Why |
|---|---|---|
| Render's own network | `loopback`, `linklocal`, `uniquelocal` | the load balancer and internal hops are private/link-local addresses; `loopback` also keeps local dev and tests working |
| Cloudflare | the 15 published IPv4 + 7 published IPv6 ranges | every Render public web service sits behind Cloudflare, which appends the address it saw |

The full default value (what the schema substitutes when the variable is
unset), if you need to extend it:

```
loopback,linklocal,uniquelocal,173.245.48.0/20,103.21.244.0/22,103.22.200.0/22,103.31.4.0/22,141.101.64.0/18,108.162.192.0/18,190.93.240.0/20,188.114.96.0/20,197.234.240.0/22,198.41.128.0/17,162.158.0.0/15,104.16.0.0/13,104.24.0.0/14,172.64.0.0/13,131.0.72.0/22,2400:cb00::/32,2606:4700::/32,2803:f800::/32,2405:b500::/32,2405:8100::/32,2a06:98c0::/29,2c0f:f248::/32
```

Rules and consequences:

- **Setting the variable replaces the default**; it does not append. Copy the
  value above and add your hop if you need to change it.
- `0.0.0.0/0`, `::/0`, a malformed address/prefix, an unknown name, or an
  empty list are **rejected at boot** with
  `Invalid environment configuration: - TRUSTED_PROXY_CIDRS: …`. Trusting
  everybody is the vulnerability this variable exists to prevent, so it cannot
  be expressed.
- Never set Fastify's `trustProxy` to `true` or a number in code. `true` makes
  `req.ip` the leftmost (client-chosen) header value; a number does **not**
  mean "N hops" in Fastify 5 — it fails closed and trusts nothing, which
  collapses every caller into one bucket. Both are covered by regression tests
  in `apps/api/test/trust-proxy.test.ts`.
- **Stale Cloudflare ranges fail closed**: if the list ever lags behind
  Cloudflare's published ranges, the walk stops at the Cloudflare edge and
  those callers share a bucket. Symptom to watch: rate-limit 429s that hit
  many unrelated users at once. Re-fetch
  <https://www.cloudflare.com/ips-v4> / <https://www.cloudflare.com/ips-v6>
  and update `apps/api/src/trust-proxy.ts`.

**Known limit — Vercel-proxied traffic (solved by signed forwarding, below).**
The web app rewrites `/api/*` server-side (`next.config.mjs`), so those
requests reach Cloudflare from a **Vercel egress** address. Vercel publishes no
egress range, so that hop cannot be pinned by CIDR: on the proxy-trust path
alone, `req.ip` resolves to the Vercel egress address and all web-proxied
callers share one rate-limit bucket. That is coarser than ideal but never
attacker-chosen, and it is the reason the API's own origin (`*.onrender.com`)
is the one that must be spoof-proof. Since Stage A PR 2 the web app attaches a
**signed** client identity to every `/api/*` rewrite and the API keys its
limiter on the verified address instead of `req.ip` — see the next section. The
CIDR walk is unchanged and remains the fallback for every request without a
valid token. (Vercel Static IPs + `TRUSTED_PROXY_CIDRS` would also pin the hop,
but that is a paid add-on this project does not use.)

### Signed client-IP forwarding (`CLIENT_IP_SIGNING_SECRET`)

Without a shared secret nothing changes: the feature is **off** on both sides
and behaviour is exactly as described above.

| side | variable | role |
|---|---|---|
| `apps/api` | `CLIENT_IP_SIGNING_SECRET` | HMAC-SHA256 key the API **verifies** tokens with. Empty = feature off. |
| `apps/api` | `CLIENT_IP_SIGNING_SECRET_PREVIOUS` | optional, verification-only key kept during a rotation. Empty = none. |
| `apps/web` | `CLIENT_IP_SIGNING_SECRET` | the **same value**; `apps/web/middleware.ts` signs with it. Empty or shorter than 32 characters = the middleware forwards no token. Not `NEXT_PUBLIC_*` — server-side only. |

How it works (code: `apps/web/middleware.ts`, `apps/web/lib/client-ip-signing.ts`,
`apps/api/src/client-identity.ts`):

1. The browser calls same-origin `/api/*`. Vercel's edge overwrites the address
   headers on every request (`x-vercel-forwarded-for`, `x-real-ip`,
   `x-forwarded-for` — see <https://vercel.com/docs/headers/request-headers>),
   so when `middleware.ts` runs the real client address is known and is **not**
   client-controlled. The middleware reads it only from `x-vercel-forwarded-for`
   / `x-real-ip` (never the raw `x-forwarded-for`, which a proxy layered in
   front of Vercel could rewrite).
2. It deletes any `X-VeltrixEye-Client` header the browser sent, then sets its
   own: `v1.<issued-at>.<nonce>.<client-ip>.<HMAC-SHA256>` over the preceding
   fields, and lets the rewrite proceed. The token is a *request* header: the
   browser never sees it.
3. The API verifies: format and version, `net.isIP` on the address, timestamp
   (≤ 60 s old, ≤ 30 s ahead), HMAC in constant time against the current then
   the previous secret, and a single-use nonce (in-memory replay cache). Any
   failure ⇒ the request is keyed on `req.ip` as before and the reason is
   logged once per process through the production logger
   (`[client-identity] signed client header rejected (reason=…)`, level warn;
   never the token, secret or address).
4. `@fastify/rate-limit` keys on the verified address for every route (global
   300/min and all per-route limits — one `keyGenerator` in `app.ts`), so each
   browser behind the web app gets its own bucket. `audit_events.ip` and
   `sessions.ip` still record `req.ip`; that is unchanged in this PR.

**Generation** (run anywhere with OpenSSL; never reuse another secret):

```sh
openssl rand -hex 32        # 64 hex characters = 256 bits
```

Store the output only in the platform secret stores below. Do not commit it,
paste it into chats, or put it in `.env` files that get shared.

**Configuration (owner-controlled; nothing is configured by this PR):**

| environment | where | value |
|---|---|---|
| API — Render web service | Environment → add `CLIENT_IP_SIGNING_SECRET` (and later `CLIENT_IP_SIGNING_SECRET_PREVIOUS` during rotation) | the generated secret |
| Web — Vercel project | Settings → Environment Variables → `CLIENT_IP_SIGNING_SECRET`, type **Sensitive** (Vercel's write-only *Secret* type), **Production only** by default — see "Scope and sensitivity in Vercel" below | the **same** generated secret |

No `TRUSTED_PROXY_CIDRS` change is needed. The Free plan is unaffected: the
mechanism uses no paid feature.

**Scope and sensitivity in Vercel (required):**

- Mark the variable **Sensitive** — Vercel's write-only type (called *Secret*
  in dashboards since 2026; variables created as *Sensitive* earlier keep
  working as Secrets). Its value then cannot be read back in the dashboard or
  API, and Vercel redacts it from build logs (values of 32+ characters). The
  middleware reads it **at runtime** — `process.env.CLIENT_IP_SIGNING_SECRET`
  is looked up when the Edge function runs and is not inlined into the build
  (verified against the compiled `middleware.js`) — so the write-only type has
  no functional cost.
- Enable it for **Production only**. Enable **Preview** only when
  preview-environment testing of the signing is deliberately required: a
  Preview deployment is built from an arbitrary branch, is reachable by anyone
  with its URL, and — when its `API_INTERNAL_BASE` is the Production API —
  would have to carry the Production secret, which
  [deployment.md](./deployment.md) forbids ("Never put Production secrets in
  Preview"). The two-network login test under *Rollout* verifies the feature in
  Production without that exposure. Leave **Development** off: local
  `next dev` / `next start` never need to sign, and without Vercel's edge
  headers the middleware signs nothing anyway.
- Why this matters: whoever holds this key can mint client identities for the
  API's rate limiter through the web path (the web deployment becomes an
  identity authority — see the threat table in
  [security.md](./security.md#signed-client-ip-forwarding-stage-a-pr-2--2026-12-06-checkpoint)).
  Every environment that holds it must be one you would trust with that role.

**Rollout (zero-downtime order):**

1. Set `CLIENT_IP_SIGNING_SECRET` on the **API** first and deploy. The API
   logs `[client-identity] signed client-IP forwarding: enabled` at boot
   (production logger; the development logger is off); until the web app
   signs, every request still falls back to `req.ip` — nothing changes for
   users.
2. Set the **same** value on the **Vercel** project (type **Sensitive**,
   **Production** only — see "Scope and sensitivity in Vercel") and redeploy
   the web app.
   From then on web-proxied traffic is limited per browser. The API log line
   `rejected (reason=…)` should stay absent; `reason=bad_signature` means the
   two sides hold different values, `reason=expired`/`future` means clock skew.
3. Verify safely (no production mutation): from two different networks, make
   11 wrong-password sign-in attempts through the web app in one minute from
   network A (expect 10 × 401 then 429) while network B can still sign in.

**Rollback:** unset `CLIENT_IP_SIGNING_SECRET` on the **web** project and
redeploy (the middleware forwards nothing, the API falls back to `req.ip`).
Unsetting it on the API alone also disables the feature (tokens are ignored).
Both directions need no code change and cause no errors — only the coarser
shared bucket returns.

**Rotation:**

1. On the API set `CLIENT_IP_SIGNING_SECRET_PREVIOUS` = current secret.
2. On the API set `CLIENT_IP_SIGNING_SECRET` = new secret; deploy.
3. On Vercel set `CLIENT_IP_SIGNING_SECRET` = new secret; redeploy.
4. After ≥ 2 minutes (longer than the 60 s validity window), unset
   `CLIENT_IP_SIGNING_SECRET_PREVIOUS` on the API.

Tokens minted moments before step 3 keep verifying against the previous key, so
no request is mis-attributed during the switch. A present value shorter than 32
characters, or containing whitespace, fails the API boot on purpose.

**When the secret is missing** (either side): the feature is off — no token
is forwarded, the API keys on `req.ip`, and web-proxied callers share the
egress bucket exactly as before this PR. The API logs
`[client-identity] signed client-IP forwarding: disabled (CLIENT_IP_SIGNING_SECRET unset)`
once at boot (production logger) so the state is visible. The
middleware warns once if a secret is configured but the deployment does not
look like Vercel (no `x-vercel-id`), because only enable the signing where the
edge in front of the web app overwrites the address headers — on a bare host a
client could otherwise choose its own identity.

**Limits to know:** the replay cache is per API process (one instance on Render
Free) — with several instances a captured token could be accepted once per
instance within its 60 s window; a proxy layered in front of Vercel (e.g. a
Cloudflare-proxied custom domain) makes `x-vercel-forwarded-for` the proxy's
address, which coarsens buckets to that proxy's egress set but is still not
client-chosen. Verification/regression tests: `apps/api/test/client-identity.test.ts`,
`apps/web/test/client-ip-signing.test.ts`, `scripts/qa/e2e-journey.mjs` (proxy
chain with `WITH_WEB=1`).

## Web variables (`apps/web`)

| variable | default | notes |
|---|---|---|
| `WEB_PORT` | `3000` | **informational only** — written to `apps/web/.env.local` by `npm run setup`, but no code reads it: the dev/start port is pinned to `3000` in `apps/web/package.json` (`next dev --port 3000`). Setting it has no effect. |
| `API_INTERNAL_BASE` | `http://127.0.0.1:4000` | server-side address the Next.js `/api/*` rewrite proxies to. The **browser only ever sees same-origin `/api`** — this URL is never exposed to the client (it is read in `next.config.mjs`, not a `NEXT_PUBLIC_*` variable). |
| `CLIENT_IP_SIGNING_SECRET` | *(unset = signing off)* | Stage A PR 2. HMAC-SHA256 key `middleware.ts` signs the browser address with before the `/api/*` rewrite (token `X-VeltrixEye-Client`). Must be the **same** value as the API's. Server-side only — never `NEXT_PUBLIC_*`. Available at runtime in middleware on Vercel; **must be the Sensitive (write-only) type and enabled for Production only** — Preview only if deliberately required. Details: [below](#signed-client-ip-forwarding-client_ip_signing_secret). |

`API_INTERNAL_BASE` is resolved **at build time** (the rewrite destination is
compiled into the build), so in production it must be set in the Vercel project
before the deployment is built, and the web app must be redeployed after
changing it:

| Environment | Value |
|---|---|
| local dev / tests | `http://127.0.0.1:4000` (written to `apps/web/.env.local` by `npm run setup`) |
| Vercel **Production** | the deployed API's HTTPS origin, e.g. `https://<your-api-host>` — **required**; a production build without it (or with a non-HTTPS value) fails on purpose |
| Vercel **Preview** | optional, same or a staging API origin, so PR previews have a backend |

See [deployment.md](./deployment.md) for the full production runbook.

## Per-environment guidance

- **development** — embedded Postgres started by `npm run db:dev`
  (port 5433). `COOKIE_SECURE=auto` → non-secure on local http.
- **test** — each suite boots its own embedded Postgres on a dedicated
  port (core `5434`, api `5435`) and passes explicit variables; the
  `.env` file is not used by tests.
- **production** — a hosted Postgres 14+ (Neon, RDS, Supabase, Render, …) that
  the **operator** provides (currently Neon, **PostgreSQL 18.7** — reported by
  backup workflow run #1 on 2026-12-04; the backup tooling and its version
  rules are in `neon-backup-recovery.md` §7.2). You supply the real
  credentials in the deployment environment; **this repo never contains
  production secrets**. Set
  `NODE_ENV=production`, `COOKIE_SECURE=auto` (→ Secure), and
  `DATABASE_SSL_MODE=require` (or `verify-full` plus `NODE_EXTRA_CA_CERTS`
  when the provider publishes its CA). The API runs in a container
  (`Dockerfile`) behind an HTTPS terminator; the concrete variables and the
  manual steps are listed in [deployment.md](./deployment.md).

## Secrets policy

- The service needs up to **five** secrets: the `DATABASE_URL` credentials,
  the `TWELVE_DATA_API_KEY` provider key (server-side only — it travels in
  upstream query strings by vendor design, so it must never reach logs or
  browsers), `PAYSTACK_SECRET_KEY` (the prefix must match `PAYSTACK_MODE` —
  `sk_test_` for the default test mode, `sk_live_` only for an explicitly
  configured live mode; a mismatch refuses the boot), and — once delivery is
  switched on — `RESEND_API_KEY` (preferred) or `SMTP_PASS` (legacy SMTP), and
  `NOTIFICATION_WORKER_TOKEN`. Session tokens are server-side (random per
  session, stored hashed) — no JWT secret is required.
- Delivery credentials never leave the API process: they are read at boot, held
  by the SMTP adapter, redacted out of provider error text before that text is
  stored or logged, and they are absent from `describe()`, from every HTTP
  response and from the worker's log lines.
- **No secrets in source control, none in the frontend.** Never commit
  `.env` / `.env.local`.
- **No invented production credentials.** Real values are injected by the
  operator at deploy time; the code contains no stand-in production
  values. See [security.md](./security.md).
- **Billing credentials are mode-checked by construction.** The billing
  configuration exposes exactly three variables (above), the Paystack adapter
  refuses any key whose prefix contradicts `PAYSTACK_MODE` before it can build
  a request, reports `live: false`, and never includes a credential in
  `describe()`. Billing is not an execution path: `POST /api/billing/checkout`
  exists, but it initializes checkouts only in the configured domain (sandbox
  by default) and never confirms a payment — the webhook receiver records
  deliveries, `POST /api/billing/verify`
  records verified-transaction evidence, and the only payment-confirmation
  authority is the out-of-band operator CLI (`npm run billing:activate`), so a
  checkout session can never upgrade an entitlement. Since **Billing Step 9**
  that checkout path has a browser surface (`/settings`): it sends only
  `{ cataloguePlan, interval }`, receives a DISCLOSED session (status, the
  provider's `authorizationUrl` used verbatim, the commercial price, the exact
  GHS amount and the FX rate/version/time — never a checkout reference, a
  provider identifier, an idempotency key or the internal pricing snapshot),
  and verifies only on an explicit click (no polling). It adds **no environment
  variable** and no client-side secret; the callback origin is
  `PUBLIC_APPLICATION_ORIGIN` above.
  See [paystack-provider-contract.md](./paystack-provider-contract.md) and
  [billing.md](./billing.md) → *Sandbox checkout surface (Billing Step 9)*.

## M8.4 MT5 boundary

M8.4 adds **no MT5 environment variables**. The registered MT5 provider uses
an unconfigured/disabled transport and has no network endpoint or credential.
Do not add broker passwords to `.env`, the database, or client configuration.
A later operational transport requires an approved external secret-management
boundary and explicit validation; configuration must never imply health or
enable live execution.

## Central notifications and administrative monitoring (migration 0041)

Adds the WhatsApp channel, phone verification, administrative alert recipients
and retention knobs for the shared message outbox. Full reference:
[notifications-and-monitoring.md](./notifications-and-monitoring.md). The
dispatcher re-uses `notification.worker.*` — there is **no** separate
`MESSAGE_DISPATCHER_ENABLED` / `MESSAGE_DISPATCHER_INTERVAL_MS` switch.

| variable | type / values | default | notes |
|---|---|---|---|
| `WHATSAPP_ENABLED` | `true` \| `false` | `true` | Register the WhatsApp Cloud API adapter (still needs token + phone-number id). `false` = channel unavailable, phone verification answers 503. |
| `WHATSAPP_TOKEN` | secret, ≤1024 chars | *(empty)* | Meta permanent system-user token (`whatsapp_business_messaging` + `whatsapp_business_management`). Server-side only; never logged, never returned. |
| `WHATSAPP_PHONE_NUMBER_ID` | string ≤64 | *(empty)* | Sender phone-number **id** from the Meta app dashboard (not the display number). |
| `WHATSAPP_APP_SECRET` | secret, ≤512 chars | *(empty)* | Meta app secret used to verify inbound WhatsApp webhook signatures (`X-Hub-Signature-256`). Empty = webhook routes not registered (404) **and user-facing WhatsApp disabled** (phone verification answers 503, no user WhatsApp copy is queued): Meta requires STOP opt-outs to be honoured. Administrative alerts are unaffected. |
| `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | string ≤256 | *(empty)* | Shared secret for Meta's webhook subscription handshake (`hub.verify_token`); any long random string. |
| `WHATSAPP_API_VERSION` | string ≤16 | `v20.0` | Graph API version for the `messages` endpoint. |
| `WHATSAPP_TEMPLATE_NAME` | string ≤120 | `veltrixeye_notification` | Approved **Utility** template, body `{{1}}: {{2}}` (title, body). |
| `WHATSAPP_TEMPLATE_LANGUAGE` | string ≤16 | `en` | Template language code (`policy: deterministic`). |
| `WHATSAPP_VERIFICATION_TEMPLATE_NAME` | string ≤120 | `veltrixeye_verification_code` | Approved **Authentication** template, body `{{1}}` = the 6-digit code. |
| `WHATSAPP_VERIFICATION_TEMPLATE_LANGUAGE` | string ≤16 | `en` | |
| `PHONE_VERIFICATION_PEPPER` | secret, ≤256 chars | *(empty)* | `openssl rand -hex 32`. Salts verification-code digests. Empty = `POST /api/notifications/phone` answers 503. |
| `PHONE_VERIFICATION_EXPOSE_CODE_IN_DEV` | `true` \| `false` | `false` | Dev-only: include the code in the response. Ignored (refused) when `NODE_ENV=production`. |
| `ADMIN_ALERT_EMAIL` | e-mail ≤320 | *(empty)* | Operator mailbox for administrative alerts (website/API/backup). Empty = no e-mail admin alerts. |
| `ADMIN_ALERT_WHATSAPP` | E.164 ≤24 | *(empty)* | Operator WhatsApp number. Empty = no WhatsApp admin alerts. |
| `ADMIN_ALERT_REMINDER_MINUTES` | int 5–1440 | `360` | Minimum minutes between reminders while an alert keeps firing. |
| `ADMIN_ALERT_ESCALATION_AFTER` | int 1–100 | `3` | Consecutive failing reports (or ok→firing incidents) before an alert is labelled a repeated interruption. |
| `MESSAGE_RETENTION_DAYS` | int 1–3650 | `30` | Retention of terminal rows in `message_deliveries` (user + admin). |
| `MONITORING_RETENTION_DAYS` | int 1–365 | `14` | Retention of prober history in `monitoring_checks`. |
| `NOTIFICATION_WORKER_TOKEN` | secret, ≤256 chars | *(empty)* | Existing variable, now also guards `/api/internal/notifications/messages/*`, `/api/internal/notifications/broadcast` and `/api/internal/monitoring/*` (404 when empty). Must equal the repository secret `MONITORING_REPORT_TOKEN`. |

GitHub repository configuration used by `.github/workflows/monitoring.yml`:
variables `MONITORING_API_URL`, `WHATSAPP_TEMPLATE_NAME`,
`WHATSAPP_TEMPLATE_LANGUAGE`, `WHATSAPP_API_VERSION`; secrets
`MONITORING_REPORT_TOKEN`, `MONITORING_DIRECT_ALERTS`, `RESEND_API_KEY`,
`NOTIFICATION_FROM`, `ADMIN_ALERT_EMAIL`, `WHATSAPP_TOKEN`,
`WHATSAPP_PHONE_NUMBER_ID`, `ADMIN_ALERT_WHATSAPP`. Nothing of this is set by
this change; the workflow reports which paths are disabled.

## Account recovery and e-mail verification (Batch 2, migration 0042) — 2026-12-06 checkpoint

No new secret and no changed production variable. The flows reuse
`RESEND_API_KEY` + `NOTIFICATION_FROM` (same Resend adapter and verified
sender as alert mail) and `PUBLIC_APPLICATION_ORIGIN` (the only source of the
links in the e-mails; a non-HTTPS or malformed value falls back to
`https://www.veltrixeye.com`). One test-only variable was added to the table
above:

| Variable | Shape | Default | Purpose |
| --- | --- | --- | --- |
| `RESEND_BASE_URL` | optional `http(s)://host[:port]` origin, **no path** | *(empty = `https://api.resend.com`)* | Points the Resend adapter at a local stub for `apps/api/test/account-recovery.test.ts`. **Production boot refuses any non-empty value other than the real endpoint** (`NODE_ENV=production`), so a stray variable can never redirect mail or the API key. Must stay unset on Render. |

Details: [account-recovery.md](./account-recovery.md).

## Documentation consistency corrections (Batch 3, Stage E) — 2026-12-07 checkpoint

No new variable and no changed default. Two rows above were corrected to match
the code; nothing else in this file changed:

- **Added** `DATABASE_STARTUP_TIMEOUT_MS` to the API table. It has been a
  validated variable since the startup-deadline work
  (`apps/api/src/config.ts`, default `DEFAULT_DATABASE_STARTUP_TIMEOUT_MS` =
  60 000 ms, bounds 1 000–300 000) and was described only in
  [milestones.md](./milestones.md) and [runbook.md](./runbook.md), so the
  reference table was incomplete.
- **Corrected** the `WEB_PORT` row. It was listed as if it configured the dev
  server port; in fact `npm run setup` writes it to `apps/web/.env.local` but
  no code reads it — the port is pinned to `3000` in `apps/web/package.json`.
  Whether to drop the dead variable from `scripts/setup.mjs` is an owner
  decision; this change only makes the documentation truthful.
