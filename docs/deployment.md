# Production Deployment

M1 ships a **production deployment target for the API** (`apps/api`) and the
wiring that lets the production web app talk to it. Nothing here contains a
credential: every secret is supplied by the operator at deploy time
(see [security.md](./security.md)).

## Current production verification gate (2026-11-14 UTC)

**Status: BLOCKED / not revalidated.** The owner-provided Neon alert dated
2026-11-14 reports that the Free plan's monthly **5 GB public network-transfer
allowance is 100% exhausted**. This is distinct from database storage capacity
and is not proof that the database was deleted or that every connection is
already failing; the provider warns that application connections and database
operations may fail until the allowance resets or the plan changes. A prior
October report also recorded Free compute usage above its monthly allowance;
the current remaining compute balance has not been remeasured.

The latest repository `main` checkpoint at this documentation review is
`3881bedfed3e8847f9e7ab2c8904ad0d5856fd10` (PR #160 merge, 2026-11-15).
This is repository metadata only and does not establish a production
deployment or application-health state.

Until Neon access is restored and the owner explicitly authorizes a bounded
read-only observation, do not run or report production database or health
checks. This is an operational blocker, not evidence that production is
healthy or unhealthy. Do not upgrade the Neon plan, migrate providers, change
production configuration, or initiate a production deployment without
explicit owner approval.

The following production checks remain blocked:

- `GET /api/health` and `GET /api/health/ready`, including worker and
  retention observations;
- `npm run db:migrate -- --status` or any other direct use of the production
  `DATABASE_URL`;
- production diagnostic workflows, including the paused Gold diagnostic
  workflows in PRs #103/#104.

Local embedded-Postgres tests, type checks and builds remain allowed; they are
not production verification. Do not change the production `DATABASE_URL`,
production migrations, configuration or infrastructure to clear this block.
After access and quota are restored and the owner authorizes it, record
sanitized HTTP status/JSON and schema/checksum evidence here before changing
the status.

Database backup/recovery status remains unverified. No backup schedule or
restore test is newly established by this documentation reconciliation; see
[neon-backup-recovery.md](./neon-backup-recovery.md) for the existing
assessment and owner-authorised recovery plan.

### Historical Render deployment evidence (read-only)

GitHub records Render deployment **7143549231** for SHA
`f9e660d66fe56af2ea4f1d2031759210af497d67` as failed at
`2026-10-17T18:01:34Z`. Its status points to the Render dashboard deployment
log for service `veltrixeye-api`; that dashboard log is not accessible from this
review environment, so the failing stage/cause and whether the previous service
instance remained available are **unknown**. The GitHub deployment record is
not the Render build/deploy log and does not establish current service health.

A later GitHub deployment record exists for the service: **7481011027**, ref
`main`, SHA `085d3b6260ff444f3af489f0c0f3e2e7fee28d1f`, created
`2026-11-01T23:51:14Z` by `shadrachampah123`. Its GitHub status history later
reported `success` at `2026-11-01T23:52:15Z` and links to the Render deploy log
for `veltrixeye-api`. The preceding GitHub deployment record **7475005597** for
SHA `743c89a8c164b3324f3ff276196e42c37af8f7f8` also reports `success`
(`2026-11-01T15:25:26Z`) and links to Render deployment `dep-dbjlj8uq1p3s73asmdig`.
The code diff between those two SHAs contains no migration/SQL files. These
records establish prior successful deployment records, not current service
health or a guaranteed safe rollback.

**Owner-provided read-only Render dashboard snapshot (2026-11-02; not
independently accessed in this environment):** service `veltrixeye-api`
(`srv-dajhclm7bikc73c3a5pg`), production branch `main`, `autoDeploy: yes`,
`autoDeployTrigger: commit`, pull-request previews disabled, maintenance mode
disabled. The owner reports current live deployment
`dep-dbjt0sbm8hqs7386rnmg` at SHA `085d3b6260ff444f3af489f0c0f3e2e7fee28d1f`,
previous deployment `dep-dbjlj8uq1p3s73asmdig` now deactivated, and historical
failed deployment `dep-db9rf7e7bikc73e1m51g` (SHA
`f9e660d66fe56af2ea4f1d2031759210af497d67`) with status `update_failed`. GitHub
metadata independently corroborates the current-main and previous-successful
deployment records, but not the owner-reported dashboard state or failure
cause. With `autoDeploy: yes` and trigger `commit`, merging to `main` is expected
to start a Render production deployment; no hold or safe merge-without-deploy
procedure has been established. Do not change this setting without explicit
authorization.

The authorized owner must provide sanitized Render event/build/deploy logs for
`7143549231`, current deployment `7481011027`, and the successful candidate
`7475005597`, establish whether the
deactivated previous deploy is a viable rollback target, and state the required
schema/data compatibility checks. Include the failure stage, exit code and
redacted error context for `7143549231`; include relevant build/start metadata
if logs point to configuration. Provide no secret values or customer data. No
Render settings, environment variables, database, migrations, or deployments
were changed or triggered by this review.

## Topology

```
browser ──https──> Vercel (Next.js web app, apps/web)
                        │  server-side rewrite: /api/* → API_INTERNAL_BASE
                        └──https──> API service (Fastify, apps/api, Docker)
                                        │
                                        └──TLS──> managed PostgreSQL 14+
```

- The browser only ever calls **same-origin `/api/...`**. The API's origin is
  never exposed to the client — it lives in the Vercel project env var
  `API_INTERNAL_BASE` and is resolved at **build time** by
  `apps/web/next.config.mjs`.
- The API is a long-running Node/Fastify process with a `pg` pool, boot-time
  migrations, in-memory rate limiting and server-side sessions. It is **not**
  a serverless workload: it must run on a host that keeps a process alive
  (container/PaaS), not as a Vercel Function. That is why M1 pins a container
  image plus a Render Blueprint instead of folding the API into Vercel.
- No CORS is involved anywhere: the web app proxies server-side, and the API
  still emits no `Access-Control-Allow-Origin` header
  (see [security.md](./security.md)).

## What the repository provides

| File | Purpose |
|---|---|
| `Dockerfile` | Production image for `apps/api` (multi-stage, non-root, no dev deps, no secrets). Host-agnostic: Render, Fly, Railway, Cloud Run, ECS, a plain VM. |
| `.dockerignore` | Keeps `.env*`, `.git`, `node_modules`, tests and docs out of the image. |
| `render.yaml` | Render **Blueprint**: one Docker web service, health check `/api/health/ready`, env vars wired, `DATABASE_URL` prompted as a secret (`sync: false`). |
| `apps/api` | The existing API (routes, sessions, rate limits, helmet, owner scoping) is unchanged apart from the readiness payload. It runs TypeScript through `tsx` because the workspace packages are TS sources, so the image has no compile step — which is why `tsx` is a runtime dependency of the API workspace. |
| `scripts/db/migrate-cli.ts` | Existing migration CLI (`npm run db:migrate`), also usable inside the image. |
| `apps/web/next.config.mjs` | Same-origin `/api/*` rewrite driven by `API_INTERNAL_BASE`, with build-time fail-fast in production. |

### Why Render (and why a container)

- The API needs a **long-lived process**, HTTPS, health checks and a place to
  run migrations. Render's Docker web service provides all of that, keeps the
  image portable, and deploys straight from `main` in this GitHub repo.
- `render.yaml` makes the deployment **reproducible from the repository**
  (infrastructure as code) instead of a set of dashboard clicks, so the
  configuration is reviewable in a PR.
- Free is enough to stand the service up. If you need an always-on API, switch
  `plan: free` → `plan: starter` in `render.yaml` (or in the dashboard) — see
  [Free instance caveats](#free-instance-caveats).
- Any other container host works with the same image; see
  [Alternative hosts](#alternative-hosts).

## Prerequisites

1. A **PostgreSQL 14+** database reachable over TLS (Neon, Supabase, Render
   Postgres, RDS …) and its connection string. Managed Postgres is expected —
   the API just needs `DATABASE_URL`.
2. A **Render account** connected to this GitHub repository (free tier is
   fine).
3. The existing **Vercel project** for `apps/web` (Root Directory `apps/web`,
   see the README).

## Step 1 — Provision the database

Create the database at your provider and copy its connection string, e.g.

```
postgres://USER:PASSWORD@HOST:5432/DBNAME
```

Notes:

- Use the provider's **pooled/primary** connection string. `DATABASE_POOL_MAX`
  (default 10) is per API instance; keep `instances × DATABASE_POOL_MAX` below
  the provider's connection limit. The pool bounds connection acquisition to
  10 s, enables TCP keepalive, and logs (rather than crashing on) errors from
  idle connections dropped by the server — see "Database connection hardening"
  under the reliability audit below.
- `DATABASE_SSL_MODE` defaults to `require` in the Blueprint (TLS without
  certificate verification — the pragmatic setting for managed Postgres).
  Prefer `verify-full` when the provider publishes a CA: set
  `DATABASE_SSL_MODE=verify-full` and point `NODE_EXTRA_CA_CERTS` at the CA
  bundle.
- **Never** put this string in the repository. It is entered in the Render
  dashboard (Step 2).

## Step 2 — Deploy the API

### Render Blueprint (recommended)

1. Render Dashboard → **New → Blueprint** → pick this repository → **Apply**.
   Render reads `render.yaml` and creates the web service `veltrixeye-api`.
2. When prompted, paste **`DATABASE_URL`** (the only `sync: false` value). It is
   stored encrypted on the service; it is never written to the repo.
3. Wait for the image build and the first deploy to finish. The service must
   answer `GET /api/health/ready` with `200` before Render routes traffic to
   it (`healthCheckPath` in the blueprint), which also means the schema was
   migrated successfully.
4. Copy the service URL from the dashboard (Render assigns
   `https://<service-name>.onrender.com` unless a custom domain is set).
   **That URL is the value for `API_INTERNAL_BASE` in Step 4.**

Everything the service must be is set by the blueprint: `NODE_ENV=production`,
`HOST=0.0.0.0`, `PORT`, `DATABASE_SSL_MODE`, `LOG_LEVEL`, health check, and the
Docker build. HTTPS is terminated by Render.

### Alternative hosts

The same image runs anywhere a container can listen on `$PORT`:

```bash
# build and smoke-test locally against any Postgres
docker build -t veltrixeye-api .
docker run --rm -p 4000:4000 \
  -e DATABASE_URL='postgres://…' \
  -e DATABASE_SSL_MODE=require \
  veltrixeye-api
```

- **Fly.io**: `fly launch --dockerfile Dockerfile --no-deploy` then
  `fly secrets set DATABASE_URL=…` and `fly deploy`; keep the process
  single-instance (`fly scale count 1`) unless you move rate limiting to a
  shared store (see [Scaling](#scaling-and-rate-limiting)).
- **Railway / Cloud Run / ECS / a VM**: build the image, set the same env vars,
  expose the container port, and point the platform health check at
  `/api/health/ready`. Terminate TLS at the platform (the API does not speak
  TLS itself; it sets HSTS in production and expects an HTTPS terminator in
  front of it).

## Step 3 — Migrations

The API applies migrations **at boot** (`apps/api/src/server.ts` →
`runMigrations`) and refuses to start if the database cannot be migrated.
This is the existing behaviour, and it is safe to leave as the primary
mechanism:

- Migrations are **additive only** — the runner has no reset/drop path, and
  every migration file in `packages/core/src/db/migrations` was reviewed to
  contain no `DROP`/`TRUNCATE`/`DELETE`.
- Each migration runs inside a transaction and is recorded in
  `schema_migrations` with a SHA-256 checksum.
- Changed files for already-applied migrations are **refused** (drift
  protection) instead of silently re-applied.
- A **Postgres advisory lock** serialises concurrent runners, so a rolling
  deploy, a second instance, or an operator running the CLI at the same time
  cannot double-apply a migration or race the `schema_migrations` table.

To run migrations **without starting the service** — before a deploy, from CI,
or while inspecting state:

```bash
# from the repository (environment or repo-root .env supplies DATABASE_URL)
npm run db:migrate             # apply pending migrations
npm run db:migrate -- --status # read-only: list applied migrations

# or from the built image, no checkout required
docker run --rm -e DATABASE_URL='postgres://…' veltrixeye-api npm run db:migrate -- --status
```

> **Current production status: BLOCKED.** The commands above describe the
> eventual read-only procedure; do not point them at Neon production while
> compute is exhausted. No production migration status, connection check or
> schema observation is authorized until the owner confirms recovery and
> authorizes it.

Optional: on a **paid** Render instance type you can also add

```yaml
    preDeployCommand: npm run db:migrate
```

to the service in `render.yaml`. Render then migrates after the image build and
before the new instance takes traffic, and a failed migration cancels the
deploy. It is not required: boot-time migrations already run under the advisory
lock, and `preDeployCommand` is not available on free instance types.

Migrations are never destructive and M1 adds no new migration.

## Step 4 — Point the web app at the API

In the **Vercel project** (Settings → Environment Variables):

| Variable | Environment | Value |
|---|---|---|
| `API_INTERNAL_BASE` | Production | the API origin from Step 2, e.g. `https://veltrixeye-api.onrender.com` |
| `API_INTERNAL_BASE` | Preview (optional) | the same API, or a staging API, so PR previews work |

Then **redeploy** the web app: the rewrite destination is compiled into the
build, so the variable only takes effect on a new deployment.

Guard rails (in `apps/web/next.config.mjs`):

- On a Vercel **production** build, a missing `API_INTERNAL_BASE` **fails the
  build** with an actionable message. Vercel keeps serving the previous
  deployment, so production never silently proxies to `localhost`.
- On a Vercel production build, a non-`https://` value fails the build —
  credentials and session cookies must not cross the network in plaintext.
- Local development is unaffected: `apps/web/.env.local` (from `npm run setup`)
  points at `http://127.0.0.1:4000`, and non-Vercel builds fall back to that
  default with a console warning.

The API origin stays server-side: it is read from `next.config.mjs` (not a
`NEXT_PUBLIC_*` variable), so it is never shipped to the browser.

### Vercel Preview deployments — intended policy (paper-only, not yet empirically verified)

> **Status:** This section documents the *intended* Vercel Preview deployment
> policy for `apps/web` as a paper description only. This commit/PR makes **no**
> change to `vercel.json`, application code, workflows, secrets, environment
> variables, or Vercel project settings, and **does not claim** that the policy
> has been empirically verified. Verification remains pending (see evidence
> checklist below). Until live evidence is attached, treat this as intent, not
> proof.
>
> Isolation: branch `ci/verify-vercel-policy` is documentation-only, created
> from `main` at `338829b8d9582f9bd4c6c37f09289077cf569a29` for policy verification;
> it does not modify `main`, PRs #103/#104, outbox/roadmap files, or Gold v8
> (remains paused, automation OFF, paper-only).

**Intended preview behavior:**

- **Project scope:** Vercel project serving `apps/web` (Root Directory
  `apps/web`, framework `nextjs`). Build wiring is pinned in
  `apps/web/vercel.json` (`installCommand: cd ../.. && npm ci`,
  `buildCommand: next build`) and in `apps/web/next.config.mjs` (same-origin
  `/api/*` rewrite to `API_INTERNAL_BASE`). This documentation PR does **not**
  modify `apps/web/vercel.json`, `apps/web/next.config.mjs`,
  `.github/workflows/ci.yml`, or any Vercel dashboard setting.
- **Automatic previews:** Pull requests targeting `main` are *intended* to
  trigger an automatic, ephemeral **Preview** deployment per PR, each with a
  unique preview URL (e.g. `https://veltrixeye-xxxx-shadrachampah123s-projects.vercel.app`),
  separate from the **Production** deployment. The preview is not promoted to
  Production and is torn down/replaced on subsequent pushes to the PR branch.
- **Preview environment variable:** `API_INTERNAL_BASE` for the **Preview**
  environment (Vercel → Settings → Environment Variables → Preview) is intended
  to be set to the same production API origin (`https://<your-api-host>`) or a
  staging API, so PR previews have a backend to proxy to (see table in Step 4).
  Production `API_INTERNAL_BASE` remains **required** — a Vercel production
  build without it (or with a non-`https://` value) fails loudly via
  `apps/web/next.config.mjs`; Preview may share the Production API during
  initial verification — no new secrets are introduced by this PR.
- **No automatic promotion; backend isolation matters:** a Preview is not
  automatically promoted to Production. This does **not** make it read-only:
  if Preview `API_INTERNAL_BASE` points at the Production API, authenticated
  actions through the Preview can mutate Production data. Prefer a staging API
  for Preview. If only Production is configured, treat the Preview as
  production-connected and do not use write-capable flows for verification.
  Never put Production secrets in Preview or use Preview to change deployment
  settings.
- **Monorepo wiring:** The Vercel project is expected to build `apps/web` only
  (Root Directory `apps/web`, monorepo install from repo root per
  `apps/web/vercel.json`); the API remains a container (Render/Docker) and is
  never built as a Vercel Function.

**Evidence checklist and current verification record:**

The following evidence distinguishes a completed GitHub Preview deployment from
an independently inspected Vercel dashboard Ready state and an application
health probe. Do not conflate a green status with a deployment; the status must
be read together with the deployment record and its environment URL.

1. **Preview deployment completed (verified on final PR head):** PR #125,
   commit `78088b96c0ae2e25bc0ca5997a104b8936a46575`. GitHub deployment
   **7142752223** records `environment: Preview`, `state: success`, description
   `Deployment has completed`, and target/environment URL
   `https://veltrixeye-mcdomur37-shadrachampah123s-projects.vercel.app`.
   GitHub's Vercel commit status is `success` with description
   `Deployment has completed`. This is a verified successful Preview deployment
   for that SHA, not for PR #121's original SHA. PR #125 passed CI and merged as
   `a931167ed6bf43ce4b3fd7809a3298431db20ccb`; PR #121 was closed as superseded
   without merging.
2. **Dashboard Ready label:** not independently observed. The Vercel deployment
   details and Preview URL require Vercel authentication/deployment access; the
   available public fetch redirected to Vercel login. Do not state that the
   dashboard label was independently seen.
3. **Live preview probe (optional, low-risk):** attempted only as a read-only
   `GET /api/health`; Vercel redirected to its authentication flow for the
   protected Preview. No health response was obtained. Do not bypass deployment
   protection; a Vercel project member may perform this check if desired.
4. **Root-filter change:** the owner reports the root-directory-change skip
   filter was disabled and saved. The successful PR #125 Preview after that
   report, together with earlier “Canceled by Ignored Build Step” statuses,
   supports that filter as the cause. The Vercel activity log and setting-change
   timestamp remain unavailable here. The Production Override was not changed.

PR #125 is merged; PR #121 is closed as superseded, not merged. No deployment
for PR #121's original commit is claimed. The Vercel dashboard Ready label and
unauthenticated health response were inaccessible due deployment protection;
see the evidence record above. Production was not probed.

## Step 5 — Verify the deployment

> **Current status: BLOCKED.** The read-only health and readiness commands
> below are preserved as the post-recovery procedure only. Do not execute them
> against production while Neon compute is exhausted, and do not treat local
> tests or deployment records as a substitute for the blocked observation.

```bash
API_BASE='https://<your-api-host>'   # the URL you copied in Step 2
WEB_BASE='https://<your-web-host>'   # the Vercel production URL

# liveness (no database round-trip)
curl -sS "$API_BASE/api/health"            # {"status":"ok",...}

# readiness: database + migration/schema state
curl -sS "$API_BASE/api/health/ready"
# {"status":"ready","database":"up","schema":{"applied":8,"expected":8,
#   "latest":"0008_market_candles.sql","pending":[],"checksumsMatch":true}}

# security headers + no CORS
curl -sSI "$API_BASE/api/health" | grep -Ei 'strict-transport|x-frame|content-security|access-control'

# the web app reaches the API through its own origin
curl -sS "$WEB_BASE/api/health/ready"

# end-to-end through the web app: register, then log in
curl -sS -X POST "$WEB_BASE/api/auth/register" -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"<strong-password>","name":"You"}'
curl -sS -i -X POST "$WEB_BASE/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"<strong-password>"}' | grep -i 'set-cookie'

# market data (M2): provider registered, then a first small backfill.
# Log in first and reuse the session cookie ($COOKIE).
curl -sS "$WEB_BASE/api/market-data/providers" -H "cookie: $COOKIE"
# {"providers":[{"id":"twelve-data",...}]}
curl -sS -X POST "$WEB_BASE/api/market-data/backfill" -H "cookie: $COOKIE" \
  -H 'content-type: application/json' \
  -d '{"instruments":[{"assetClass":"forex","symbol":"EURUSD"}],"timeframes":["1d"],"from":<ms>,"to":<ms>}'
# {"runId":"...","status":"completed","candlesUpserted":N,...}
# Start small (one instrument × one timeframe × a short range), confirm the
# candles against the vendor dashboard, then widen. Never backfill past the
# retention windows — the API rejects it (see docs/market-data.md).
```

A `503` from `/api/health/ready` is meaningful: `database: down` means the
database is unreachable, `reason: pending migrations` or
`reason: migration checksum mismatch` means the running build and the database
disagree. The failing `schema` block is included in the response.

## Environment variables

| Variable | Required | Production value |
|---|---|---|
| `DATABASE_URL` | **yes** | managed Postgres connection string (secret) |
| `TWELVE_DATA_API_KEY` | for market data | Twelve Data API key (secret, `sync: false` in `render.yaml`). Without it the API boots but market routes answer 502. Production display requires a Business (Venture+) plan — see [provider-licensing.md](./provider-licensing.md) |
| `NODE_ENV` | yes (set by blueprint) | `production` |
| `PORT` / `HOST` | recommended | `4000` / `0.0.0.0` (Render injects `PORT`; the blueprint pins both) |
| `DATABASE_SSL_MODE` | recommended | `require` (or `verify-full` + `NODE_EXTRA_CA_CERTS`) |
| `DATABASE_POOL_MAX` | no (default 10) | keep `instances × pool ≤ provider limit` |
| `SESSION_COOKIE_NAME` | no (default `ve_session`) | changing it forces re-login |
| `COOKIE_SECURE` | no (default `auto`) | `auto` → `Secure` in production |
| `SESSION_TTL_DAYS` | no (default 30) | 1–90 |
| `LOG_LEVEL` | no (default `info`) | `info` in production |
| `TRUSTED_PROXY_CIDRS` | no (default = Cloudflare ranges + Render-internal) | Proxies allowed to speak for the client in `X-Forwarded-For` — this decides `req.ip`, the key for every rate limit. **Leave unset on Render**; the default is already the pinned production list. See [Scaling and rate limiting](#scaling-and-rate-limiting) |
| `CLIENT_IP_SIGNING_SECRET` | no (empty = feature off) | Stage A PR 2. HMAC key the API uses to verify the signed client identity the web app attaches to `/api/*` rewrites, so browser traffic behind Vercel gets per-browser rate-limit buckets. Must equal the web project's `CLIENT_IP_SIGNING_SECRET`. Generate with `openssl rand -hex 32`; **owner-controlled activation** — rollout API first, then Vercel. See docs/environment.md → *Signed client-IP forwarding*. |
| `RESEND_API_KEY` / `NOTIFICATION_FROM` | **preferred for email delivery** | Resend API key (`sync: false` in `render.yaml`) and verified sender. Uses HTTPS port 443 and works on Render Free. When both are set, Resend takes precedence over SMTP. |
| `SMTP_HOST` / `SMTP_USER` / `SMTP_PASS` | optional SMTP fallback | Used only when `RESEND_API_KEY` is empty. SMTP credentials are server-side only (`sync: false`); Render Free blocks outbound SMTP ports, so use Resend there. |
| `NOTIFICATION_WORKER_TOKEN` | for scheduled draining | Shared secret for `POST /api/internal/notifications/deliveries/*`. **Empty = those routes return 404.** Set it if an external scheduler (Render Cron Job) should drain the outbox while the instance is asleep |
| `NOTIFICATION_WORKER_ENABLED` | no (default `true`) | `false` disables the in-process ticker; the outbox then drains only through the internal endpoint |
| `WEBHOOK_SECRET_ENCRYPTION_KEY` | **yes in production for M9.2** | 32-byte base64 AES-256-GCM key for webhook/push secrets at rest (`sync: false`). **Production fails closed without it.** Generate: `openssl rand -base64 32`. Render's encrypted env vars alone do NOT constitute DB secret protection. |
| `VAPID_PUBLIC_KEY` | for push (M9.2) | VAPID public key base64url (`sync: false`). Returned via authenticated `GET /api/notifications/push/vapid-public-key`. |
| `VAPID_PRIVATE_KEY` | for push (M9.2) | VAPID private key base64url (`sync: false`). **Server-only, never logged, never returned, never in describe().** |
| `VAPID_SUBJECT` | for push (M9.2) | VAPID subject `mailto:` or `https://` (`sync: false`). |
| `PUSH_ENABLED` | no (default true) | `false` disables push provider (jobs become `unavailable`). |
| `PUSH_PROVIDER_TIMEOUT_MS` | no (default 15000) | Per-attempt push timeout. |
| `SCANNER_WORKER_TOKEN` | for scheduled scanning (F3) | Shared secret for `POST /api/internal/scanner/run` and `POST /api/internal/scanner/maintenance`. **Empty = those routes return 404.** Set it so an external scheduler (Render Cron Job) can wake a sleeping instance and run a scan cycle safely. |
| `SCANNER_ENABLED` | no (default `false`; `true` in `render.yaml`) | `true` starts the overlap-safe in-process scanner ticker (`startScannerWorkerTicker`) every `SCANNER_INTERVAL_MS`. Safe alongside external scheduler invocations via advisory lock `875421009`. |
| `SCANNER_INTERVAL_MS` / `SCANNER_LEASE_MS` | no (default `300000` / `1800000`) | Scan cadence (5 m) and stale-run recovery horizon (30 m). |
| `INGESTION_SCHEDULE_ENABLED` | no (default `false`; **`true` in `render.yaml`**) | P1 scheduled / pre-emptive candle ingestion. `true` runs a cache-warm cycle before each scanner tick so the scan's fetch-through reads become cache hits. Production runs it **on** (operator-enabled after review, reverted by setting `false` and redeploying); local development leaves it unset. |
| `INGESTION_LOOKBACK_CANDLES` | no (default `500`; `500` in `render.yaml`) | P1. Max candles per instrument × timeframe per warm cycle (50–5000) — bounds provider credits. |
| `INGESTION_MAX_REQUESTS_PER_CYCLE` | no (default `8`; `8` in `render.yaml`; range 1–1000) | P1 guard on actual provider requests per scheduled warm cycle; cache hits do not consume the budget. A cycle that reaches the cap stops early. |
| `INGESTION_MIN_INTERVAL_MS` | no (default `900000` / 15 minutes; `900000` in `render.yaml`; range 0–86400000) | P1 cooldown after the most recent scheduled warm-cycle attempt (failed and partial attempts count). `0` disables the cooldown, not the advisory lock. |

Missing or malformed values make the API **fail at boot** with an itemized
error (`loadConfig` zod validation) instead of misbehaving at runtime.
The web app's only deployment variable is `API_INTERNAL_BASE` (Step 4).

## What the deployment preserves

| Property | Where it lives | Effect in production |
|---|---|---|
| Authentication | `apps/api/src/routes/auth.ts` | argon2id hashes, generic 401s, timing parity on unknown users |
| Sessions | `apps/api/src/session-auth.ts` | server-side hashed session tokens; `HttpOnly`, `SameSite=Strict`, `Secure` cookie (HTTPS + `NODE_ENV=production`); token is never sent to a different origin (same-origin proxy only) |
| Owner isolation | `packages/core/src/strategies/*` | every query is scoped to the acting user; other users' resources return 404 |
| Rate limiting | `apps/api/src/app.ts`, route modules | 300/min global, 10/min login, 5/h register, 20/min evaluate, 20/min detect, 60/min setup transitions — per instance (see below) |
| Client IP attribution | `apps/api/src/trust-proxy.ts`, `config.ts` | `req.ip` — the rate-limit key and the IP in `audit_events` / `sessions` — is resolved through Render's Cloudflare-fronted chain, so `X-Forwarded-For` is never caller-controlled (see below) |
| Audit logging | `packages/core/src/audit.ts` | register/login/failure/logout/password-change/strategy actions recorded in `audit_events` |
| Alert delivery (M7.3) | `packages/core/src/notifications/*`, `apps/api/src/delivery-worker.ts` | durable outbox (`notification_deliveries`) drained by the in-process worker and/or a token-protected internal endpoint; provider credentials server-side only |
| Security headers | Fastify helmet | CSP deny-all, `nosniff`, `X-Frame-Options: DENY`, HSTS in production, no CORS headers, `X-Powered-By` hidden |
| Transport | Render/Vercel TLS | HTTPS end to end; `DATABASE_SSL_MODE` covers API→database |
| Secrets | platform env vars | nothing in the repo, nothing in the image (`.dockerignore` excludes `.env*`) |

### Scaling and rate limiting

`@fastify/rate-limit` uses an in-memory store, so limits are **per instance**.
Keep the API at one instance (`numInstances: 1`, the default) for exact
limits; if you scale out, either accept per-instance limits or add a shared
store.

Limits are keyed on `req.ip`, which Fastify derives from `X-Forwarded-For` by
stopping at the first address **not** in the trusted-proxy list — so that list
is a deployment setting with security consequences, and it is pinned in code to
the hops that really front this service: Render's internal load balancer
(`loopback`, `linklocal`, `uniquelocal`) plus Cloudflare's published edge
ranges, because all traffic to a Render public web service enters through
Cloudflare. It is overridable with `TRUSTED_PROXY_CIDRS`
([environment.md](./environment.md#client-ip-attribution-trusted_proxy_cidrs),
rationale in `apps/api/src/trust-proxy.ts`).

Operational consequences:

- **No Render environment change is needed** for this configuration — the
  default *is* the pinned production list.
- Direct callers of `https://<api-host>.onrender.com` are limited by their real
  address; a spoofed or repeated `X-Forwarded-For` no longer rotates
  rate-limit buckets (regression tests:
  `apps/api/test/trust-proxy.test.ts` and the F1 blocks in
  `apps/api/test/api.test.ts`).
- Requests proxied by the Vercel web app resolve to **Vercel's egress address**
  on the proxy-trust path alone, because Vercel publishes no egress range —
  those callers share one bucket (coarser, never attacker-chosen). Per-browser
  attribution on that path comes from the **signed client-identity header**
  (Stage A PR 2, `apps/web/middleware.ts` + `apps/api/src/client-identity.ts`),
  active once `CLIENT_IP_SIGNING_SECRET` is set to the same value on the API
  (Render) and the web project (Vercel) — no `TRUSTED_PROXY_CIDRS` change and no
  paid Static IPs needed. Rollout order: API first, then web.
- A malformed list, an unknown name, or a `/0` ("trust everybody") **fails the
  boot** instead of widening trust silently.
- If Cloudflare ever changes its published ranges, update
  `apps/api/src/trust-proxy.ts`. A stale list fails *closed*: the walk stops at
  the Cloudflare edge and those callers share a bucket — watch for 429s hitting
  many unrelated users at once.

Other deployment hardening (WAF, secret manager, least-privilege DB roles) is
tracked in [milestones.md](./milestones.md).

### Free instance caveats

Render free web services **spin down after ~15 minutes without traffic** and
take roughly a minute to wake, so the first request after an idle period can
fail or be slow, and they do not support pre-deploy commands. For a
production-grade always-on API, change `plan: free` to `plan: starter` in
`render.yaml` (or in the dashboard) — the blueprint, health check and
migrations are unaffected.

### Alert delivery operations (M7.3)

- **Enabling email** — preferred: set `RESEND_API_KEY` and `NOTIFICATION_FROM`
  on the API service, then redeploy. This uses Resend over HTTPS (port 443) and
  works on Render Free. SMTP is a compatibility fallback only when the Resend
  key is empty; configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`,
  `SMTP_PASS` and `NOTIFICATION_FROM` only on a host that permits outbound SMTP.
  Until a provider is configured, jobs are recorded `unavailable`; nothing is
  ever recorded as delivered without provider acceptance.
- **Draining the outbox** — the in-process ticker runs every
  `NOTIFICATION_WORKER_INTERVAL_MS` (60 s) while the instance is awake. On a
  free instance (which sleeps), delivery must be driven from outside; there are
  two supported ways, and **either one is sufficient**:

  1. **The scanner heartbeat (recommended, no second secret).** Every
     `POST /api/internal/scanner/run` drains one bounded delivery batch
     (≤ 5 jobs, ≤ 10 s) *before* it scans, using the same process's own worker.
     A scheduler that already calls that endpoint every 5 minutes with
     `SCANNER_WORKER_TOKEN` therefore covers delivery as well — including a
     scheduler that holds no `NOTIFICATION_WORKER_TOKEN` at all. The batch is
     best-effort: a delivery failure is recorded and logged but can never turn a
     successful scan into a failed heartbeat.
  2. **A dedicated cron** — point a **Render Cron Job** at
     `POST /api/internal/notifications/deliveries/run` with the
     `x-veltrixeye-worker-token` header every minute or two, using
     `NOTIFICATION_WORKER_TOKEN`. Note that the scanner and notification routes
     compare the SAME header name against DIFFERENT configured secrets, so this
     job must carry the notification token, not the scanner token.

  Both are safe alongside the ticker and alongside each other, because jobs are
  claimed with `FOR UPDATE SKIP LOCKED`.
- **Watching delivery without a token** — `GET /api/health` reports a
  `workers.notifications` block (`lastSuccessAt`, `lastFailureAt`,
  `lastFailureCode`, `successes`, `failures`, `successAgeMs`) and the same for
  `workers.scanner`. A `lastSuccessAt` that keeps moving proves the schedule is
  executing; a `successes` count stuck at zero with a `lastFailureCode` set is
  the signature of a scheduler that is reaching the API and being refused.

  The two blocks answer different questions, because they are recorded on
  different paths:

  | Block | Recorded by | The question it answers |
  |---|---|---|
  | `workers.notifications` | the in-process ticker **and** the internal endpoint | is outbox delivery running **at all**? |
  | `workers.scanner` | **only** `POST /api/internal/scanner/run` | is the external scheduler actually reaching this API and authenticating? |

  So if `workers.notifications` is advancing while `workers.scanner` stays at
  `successes: 0`, delivery is fine but the scheduler is not executing the scan —
  check the scheduler's URL, method and token before assuming the scan is
  working. Both blocks are timestamps, counters and a machine code; never a
  message, an identifier or a secret.
- **Housekeeping** —
  `POST /api/internal/notifications/deliveries/maintenance` (same token)
  recovers stale work, applies retention (delivered 30 d, failed 120 d) and
  returns the queue depth per status. Schedule it hourly or daily.
- **Watching** — `depth.pending` growing or `depth.failed` non-zero means
  deliveries are stuck or being rejected; the row's `failure_category`,
  `provider_response_code` and redacted `last_error` say which. See
  [notification-delivery.md](./notification-delivery.md).

### Billing FX source observations (read-only)

- **What it does** — reads the Bank of Ghana's published daily interbank
  USD→GHS rates page once, validates the published row and appends an immutable
  observation. It never publishes a billing rate, never prices a payment and
  cannot bypass the `need_source` approval boundary; the publisher URL is a
  constant, so no deployment can choose another host. See
  [billing.md](./billing.md).
- **Verify the publisher FIRST** — the production page shape has not been
  verified from the build environment. From an environment with egress to
  `www.bog.gov.gh`:

  ```bash
  npm run billing:fx:source:probe -- --dry-run
  ```

  Confirm the reported `publishedOn`, buying/selling/mid and `validated: yes`.
  The probe writes nothing (no database, no publication) and always prints
  `decision: need_source`. Do not enable a schedule on an unverified page: every
  run would record a typed `unparseable` failure.
- **Scheduling across spin-downs** — set `FX_SOURCE_WORKER_TOKEN` (sync: false in
  `render.yaml`) and point a **Render Cron Job** at
  `POST /api/internal/billing/fx/source-check` with the
  `x-veltrixeye-worker-token: <FX_SOURCE_WORKER_TOKEN>` header. Once a day is
  more than enough (the publisher's figures change once per business day), and
  the dedup key makes a more frequent schedule harmless. With no token the route
  returns 404 and causes no outbound read; with no cron job nothing runs.
- **Or in-process** — `FX_SOURCE_CHECK_ENABLED=true` runs the check on
  `FX_SOURCE_CHECK_INTERVAL_MS` (default 6 h) while the instance is awake. Both
  paths serialize through advisory lock `875421010` (the FX-source key, distinct
  from the scanner's `875421009` and ingestion's `875421011`), so running both is
  safe.
- **Watching it without a token** — `GET /api/health` reports
  `workers.fxSource` (`lastSuccessAt`, `lastFailureAt`, `lastFailureCode`,
  `successes`, `failures`, `inFlight`, `successAgeMs`). A moving `lastSuccessAt`
  is the only unauthenticated proof that the scheduler is reaching the API and
  authenticating; a scheduler that is refused leaves `successes` at 0. A failed
  retrieval is a completed check with a reported outcome (the observation table
  stays unchanged), which is exactly how a broken source becomes visible.

### Live scanner operations (M7.5 / F3)

- **Scheduled scanning across spin-downs** — the in-process ticker
  (`startScannerWorkerTicker`) runs every `SCANNER_INTERVAL_MS` (5 m) while the
  instance is awake. On a free or scale-to-zero instance, point a **Render Cron
  Job** (or external scheduler) at `POST /api/internal/scanner/run` with the
  `x-veltrixeye-worker-token: <SCANNER_WORKER_TOKEN>` header every 5 minutes.
  Both paths serialize through PostgreSQL advisory lock `875421009` and
  `scanner_cursors` closed-candle watermarks, so concurrent or back-to-back
  invocations never double-scan a closed bar.
- **Maintenance & recovery** — `POST /api/internal/scanner/maintenance` (same
  header) recovers stale `running` scans past `SCANNER_LEASE_MS` and returns
  bounded operational status without tenant identifiers or secrets. See
  [scanner.md](./scanner.md).
- **Watching the retention sweep without a token** — `GET /api/health` reports a
  `retention.scannerRuns` block: `lastSweepAt`, `sweepAgeMs`, `sweeps`,
  `lastSweepDeleted`, `totalDeleted`, `lastSweepRetentionDays`,
  `lastSweepDurationMs`, `lastSweepBatchCeilingReached`, `failures`,
  `lastFailureAt` and `lastFailureCode`.

  Every sweep **attempt** is recorded, including one that deletes nothing, so
  the block answers the question the log line cannot: a moving `lastSweepAt`
  with `lastSweepDeleted: 0` means the sweep ran and the ledger is inside the
  window, whereas `sweeps: 0` on a long-lived instance means maintenance is not
  executing at all. `lastSweepRetentionDays` is the effective window the sweep
  applied (the blueprint pins `SCANNER_RUN_RETENTION_DAYS=90`), and
  `lastSweepBatchCeilingReached: true` means the sweep stopped at its batch
  ceiling with eligible rows still pending — retention is falling behind.

  Like the worker blocks, the counters are **process-local**: a deploy or a
  spin-down restarts them at zero, and the next sweep repopulates them. Reading
  the block never triggers a sweep — it is a plain in-memory read, so polling
  `/api/health` cannot mutate data. The only durable proof that past sweeps
  actually deleted rows is the database itself (no expired `completed`/`failed`
  rows remain); the process-local block proves the sweep is *running*, not what
  it deleted before the last restart.

### Scheduled ingestion operations (P1)

Production runs the P1 cache-warm cycle **on**: the blueprint pins
`INGESTION_SCHEDULE_ENABLED=true`, `INGESTION_LOOKBACK_CANDLES=500`,
`INGESTION_MAX_REQUESTS_PER_CYCLE=8` and `INGESTION_MIN_INTERVAL_MS=900000`
(15 minutes). Before each scan cycle the service warms the candle store for the
instruments an active strategy can actually reach (provider-mapped ones only),
so the scan's fetch-through reads become cache hits. Both scanner paths warm —
the in-process ticker and `POST /api/internal/scanner/run`.

- **Confirming it is on** — the boot log reads
  `[api] live scanner enabled (… ) , scheduled ingestion warm enabled`. With
  `INGESTION_MIN_INTERVAL_MS=900000` the guard, not the 5-minute scanner
  cadence, sets the rate: a warm cycle runs at most once every 15 minutes, and
  two instances cannot overlap it (advisory lock `875421011`, acquired with
  proven ownership — see
  [scanner.md](./scanner.md#advisory-lock-ownership-hardening)). That key is
  **distinct** from the FX-source check's `875421010`: while both shared one
  key, an in-flight FX observation made the warm cycle log
  `warm-cycle lock is already held; skipping cycle` and skip its work (and the
  reverse), which read like a stale-lock incident but was ordinary contention
  between unrelated subsystems.
- **Per-cycle log** — `scheduled ingestion: warm cycle pairs complete` and
  `scheduled ingestion: warm cycle complete` carry `instruments`, `timeframes`,
  `totalPairs`, `rotationOffset`, `pairsCompleted`, `pairsFailed`,
  `pairsAlreadyCached`, `pairsDeferred`, `candlesUpserted`, `providerRequests`,
  `budgetExhausted` and `abortedDueToRateLimit`. `providerRequests` never
  exceeds `INGESTION_MAX_REQUESTS_PER_CYCLE`.
- **Budget exhaustion is a deferral, not a failure** (repair of the recurring
  `Scheduled ingestion provider request budget exhausted.` pair failures). A
  cycle that reaches the cap stops cleanly: the untried pairs are counted in
  `pairsDeferred` (never in `pairsFailed`), `budgetExhausted` is `true`,
  `abortedDueToRateLimit` stays `false` — that flag is now reserved for a real
  provider `429` — and no `ingestion_runs.error` is written. `abortedDueToRateLimit`
  (a genuine provider rate limit) is the only condition that still stops a
  cycle for a provider reason and starts the cooldown early.
- **Fair rotation** — the cycle walks one flat instrument × timeframe list from a
  persisted `rotationOffset` cursor (stored in the run's `request` JSON and
  advanced by `INGESTION_MAX_REQUESTS_PER_CYCLE` each cycle). With the shipped
  budget of 8 the whole warmed universe is reached every `ceil(pairs / 8)`
  cycles, so no pair can be permanently starved — previously the fixed order
  meant the same trailing pairs (for example `BTCUSD 1d`) were the only ones
  ever deferred.
- **Interpreting lock diagnostics** — the warm cycle and the scanner share one
  hardened advisory-lock path, so the same reasons appear in both logs:
  `unlock_returned_false` (the session no longer owned the key at release),
  `session_changed` (**the connection is not session-pinned** — see
  [scanner.md](./scanner.md#session-pinned-connection-requirement-production);
  point that connection at a direct or session-pooled endpoint),
  `still_held` (a stacked lock level survived one unlock; the session was
  evicted) and `query_error` (the unlock statement itself failed). In every case
  the session is destroyed so the lock cannot outlive the cycle; the scan itself
  is never allowed to continue unguarded.
- **Durable record** — every attempted cycle (including failed and partial
  ones) writes an `ingestion_runs` row with `trigger = 'scheduled'`, `status`
  `completed` / `partial` / `failed`, and the counters above inside `request`:

  ```sql
  SELECT started_at, finished_at, status, candles_upserted,
         request->>'providerRequests'      AS provider_requests,
         request->>'pairsCompleted'        AS pairs_completed,
         request->>'pairsFailed'           AS pairs_failed,
         request->>'pairsAlreadyCached'    AS already_cached,
         request->>'pairsDeferred'         AS deferred,
         request->>'budgetExhausted'       AS budget_spent,
         request->>'rotationOffset'        AS cursor,
         request->>'abortedDueToRateLimit' AS aborted
    FROM ingestion_runs
   WHERE trigger = 'scheduled'
   ORDER BY started_at DESC
   LIMIT 10;
  ```

- **Turning it off** — set `INGESTION_SCHEDULE_ENABLED` to `false` (blueprint
  or dashboard) and redeploy; the scanner immediately falls back to
  fetch-through reads. No schema or code change is involved, and the other
  three values simply stop being read.

### Operations

- **Logs**: Render streams the Fastify logger (`LOG_LEVEL=info`); request logs
  go to the platform, not to a file. Delivery lines are prefixed
  `[notifications]` and carry ids, statuses and failure categories only — never
  a recipient or a credential.
- **Rollback**: Render keeps previous deploys — roll back the service, and if
  the rollback's build needs a schema the database does not have, migrations
  refuse rather than guess (drift protection).
- **Backups**: use your Postgres provider's automated backups. This project
  never wipes or resets data; no deployment step is destructive.
- **Uptime checks**: point external monitoring at `/api/health/ready`.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Deploy fails on the health check | API could not reach the database, or migrations failed | inspect the deploy log; the boot error names the failing variable or migration |
| `/api/health/ready` → `503`, `database: down` | wrong `DATABASE_URL`, TLS mode, or provider allow-list | check the connection string, `DATABASE_SSL_MODE`, and the provider's IP allow-list (Render instances have dynamic egress IPs — allow the public internet or use a private connection) |
| `/api/health/ready` → `503`, `reason: pending migrations` | an instance is running a build whose migrations were not applied | redeploy; boot-time migrations (or `npm run db:migrate`) will converge the schema |
| Web app returns 500 on `/api/*` | `API_INTERNAL_BASE` wrong, unset at build time, or the API is asleep | fix the Vercel variable and redeploy; upgrade the API off the free plan to avoid spin-down |
| Login succeeds but the session does not stick | cookie is `Secure` while the page is served over plain HTTP | always reach the app over HTTPS (the API sets `Secure` cookies in production by design) |
| `429` on login/register | rate limits working as designed (10/min, 5/h per IP) | expected; wait or use another IP |
| `429`s hit many unrelated users at once | every request resolving to the same hop — usually a stale Cloudflare range list, or an over-narrow `TRUSTED_PROXY_CIDRS` | re-fetch [Cloudflare's ranges](https://www.cloudflare.com/ips-v4) into `apps/api/src/trust-proxy.ts`, or fix the variable; the failure mode is deliberately coarse-but-safe |
| `429`s hit many web-app users at once while direct API users are fine | web-proxied traffic sharing the Vercel-egress bucket: `CLIENT_IP_SIGNING_SECRET` not (or not identically) set on the API and the Vercel project | set the same generated secret on both (API first, then redeploy the web app); a `rejected (reason=bad_signature)` line in the API log means the two values differ, `expired`/`future` means clock skew — see docs/environment.md |
| Boot fails with `CLIENT_IP_SIGNING_SECRET: …` | a configured secret shorter than 32 characters or containing whitespace | generate a proper key (`openssl rand -hex 32`) or unset the variable to leave the feature off |
| Boot fails with `TRUSTED_PROXY_CIDRS: invalid trusted-proxy entries …` | malformed address/prefix, unknown name, `/0`, or empty value | correct the variable or delete it to take the pinned default (see `apps/api/src/trust-proxy.ts`) |

## Not part of M1

WAF, secret manager, least-privilege database roles, log redaction, custom
domains and autoscaling are operational hardening items listed in
[milestones.md](./milestones.md). M1 delivers the deployment target, the
migration safety and the web↔API wiring only.

## Production infrastructure reliability audit (2026-11-15 UTC)

**Scope:** read-only deployment and configuration review across Render and Vercel. Billing operations, production database probes, migrations, secret/environment-variable changes, and deployments were not part of the audit. No production settings or application resources were changed by the review. The latest repository checkpoint at the time of this follow-up is main SHA `3881bedfed3e8847f9e7ab2c8904ad0d5856fd10` (PR #160 merge); this does not imply a new production deployment.

### Deployment evidence

- **Latest verified deployed commit:** `3881bedfed3e8847f9e7ab2c8904ad0d5856fd10` (PR #160 merge). The owner-verified baseline confirms the Render API deployment for this commit was live. This is the current verified deployment checkpoint; it is distinct from the historical evidence below and does not establish end-to-end application health, billing readiness, or current database health (production verification remains BLOCKED — see the Neon gate above).
- **Render API (historical evidence):** an earlier observed deployment `dep-dbs8nc15efls73efnrrg`, commit `9b1de75a5e8f83c9e43beae969fc410e5e602826` (PR #151 merge). Render reported build and deployment success; it became live at `2026-11-14T16:27:17.558055Z`. This remains historical deployment-alignment evidence.
- **Vercel web app (historical evidence):** owner-provided dashboard screenshot dated 2026-11-14 shows PR #151 in **Production / Ready** at short SHA `9b1de75`. It also shows PR #152 in **Production / Ready** at `bdab81a`, plus multiple Preview deployments marked Ready.
- **Cross-platform alignment (historical):** Vercel Production SHA `9b1de75` matches the full Render API commit above. This confirms both platforms deployed the same latest mainline commit at that time. The screenshot is owner-provided evidence, not a direct Vercel connector inspection.
- **Limit:** a Ready deployment or successful container rollout is not general application-health, database-integrity, billing, or end-to-end verification. No production health endpoint or Neon query was run in this audit.

### Render reliability observations

- Render is configured as a Free, single-instance API service with readiness path `/api/health/ready`. Free-instance spin-down/wake behaviour remains an availability limitation; a sleeping service is not necessarily a failed deployment.
- The 2026-11-10 deployment for commit `8ec2fe978f49e57cb74c7748f6e566b7f94af0f4` built successfully but ended `update_failed` after Render logged `Timed Out`. Readiness had returned HTTP 200 repeatedly before the timeout; a replacement process subsequently started and its scanner completed a run. Available logs do not establish the precise cause or prove which process Render was waiting on. Treat this as an unresolved historical handover/readiness timeout, not a confirmed current outage.
- The 2026-11-14 rollout briefly produced readiness 503 responses while the replacement process was starting, then the new process began listening and deployment succeeded. The transient responses resolved during rollout.
- API startup waits for PostgreSQL and runs migrations before opening the HTTP listener. The migration runner uses a session advisory lock, per-file transactions, SHA-256 drift checks, rollback on failure, and releases the lock in a finally path. However, startup migrations can extend readiness time and deployment handover, particularly on a single-instance Free service. Consider a separately controlled migration release step as future architecture work; no change is authorized or made here.
- A PostgreSQL connection-string SSL compatibility warning appeared in November 10 and November 14 startup logs. Current configuration sets `DATABASE_SSL_MODE=require`; the pool maps that to `rejectUnauthorized: false`. Review this warning during a planned dependency/configuration change. No evidence links it to the November 10 timeout, and no SSL or connection-string setting was changed.

### Database connection hardening (2026-12-02, Days 3–4 pass)

- **Defect found and fixed (repository, not yet deployed):** `createPool()`
  registered no listener for the Pool's `'error'` event. `node-postgres`
  re-emits an **idle** pooled client's error on the Pool itself and its
  documentation says to treat it "in the same way you would treat
  `process.on('uncaughtException')`" — with no listener, Node throws it as an
  uncaught exception and the API process exits. A managed or pooled PostgreSQL
  terminates idle backends routinely (Neon compute suspend, a PgBouncer front
  end resetting sessions, a failover), so every such event was a process
  restart. This is a plausible contributor to unexplained API restarts; it is
  **not** claimed to explain the November 10 handover timeout (that remains
  unresolved).
- **Fix:** `createPool()` now installs the listener (default: one sanitized
  `console.error` line `[db] idle pooled connection error (continuing): <code>
  <message>`; override with `DatabaseConfig.onIdleClientError`), bounds
  connection acquisition to 10 s by default (`connectionTimeoutMillis`, driver
  default is 0 = wait forever; `DatabaseConfig.connectionTimeoutMillis`
  overrides), and enables TCP keepalive. Acquisition is bounded, statement
  duration is not (no `statement_timeout` is set).
- **Reproduction (local, embedded PostgreSQL):** `packages/core/test/db-pool-idle-error.test.ts`
  returns a client to a `max: 1` pool, terminates its backend from a second
  connection and asserts the hook runs once and the pool serves a fresh
  connection next. With the listener removed the same test fails with
  `failureType: 'uncaughtException'` — the crash, reproduced. Unit guards in
  `packages/core/test/db-pool.test.ts`.
- **Effect on production:** none until the API is redeployed with this change.
  After deploy, a dropped idle connection produces a single `[db] idle pooled
  connection error (continuing): …` log line instead of a restart.

#### Days 5–7 addendum (2026-12-02, PR #164)

- The hardening above is **merged** (`main` `f71fe97`, PR #163). Vercel's status
  context on `f71fe97` is **SUCCESS** (web only — this change is API-side).
  **Render is unverified**: confirm the live SHA in Render → Events and redeploy
  if it is behind (`runbook.md` §1 row 3).
- Exercised on the **real** process by `scripts/qa/e2e-journey.mjs`
  (`WITH_WEB=1 node scripts/qa/e2e-journey.mjs`): with every backend connection
  terminated, the listener logged `[db] idle pooled connection error
  (continuing): 57P01 …` (five times in the step's window) and the process stayed up; with PostgreSQL
  stopped, `/api/health/ready` answered 503 `{status:"unavailable",
  database:"down"}` within the bounded wait; after PostgreSQL restarted, the
  same process returned to `200` (`applied = 40`) **without a restart**. This
  still does **not** explain the November 10 handover timeout.
- Password change is now atomic (hash + session revocation in one transaction,
  PR #164) — operationally: a password change signs out every **other** device;
  the device that made the change receives a rotated session in the same response.

### Current operating guardrails

- Do not run production Neon queries, migration-status commands, or health probes as part of this documentation update. Neon reported the monthly 5 GB public network-transfer allowance 100% exhausted on 2026-11-14; the current remaining compute balance was not remeasured. Avoid production usage until access is restored and the owner explicitly authorizes a bounded check.
- Do not alter Render/Vercel settings, environment variables, database configuration, migrations, or production deployments without explicit authorization.
- Keep Gold v8 paused, paper-only, and automation OFF. No live trading or execution activation is authorized.

## Free-instance keep-alive and external scheduling — 2026-12-05 checkpoint

Render stays on `plan: free` by decision. Two reliability gaps that follow
from that, and from GitHub's scheduled-event delivery, are addressed without
paid infrastructure in [`operations-scheduling.md`](./operations-scheduling.md):

| gap | free-tier remedy (implemented in the repository, **not yet activated**) |
|---|---|
| Free instances spin down after ~15 min without traffic, pausing the in-process scanner and notification tickers | one unauthenticated `GET /api/health` every 10 minutes from a Cloudflare Worker (Cron Triggers, Free plan) keeps the instance awake; no API change, no credential |
| GitHub `schedule` runs arrive late or not at all (Monitoring: 0 ticks in 8 h; backup: 8 h 15 m late) | the same Worker dispatches the Monitoring and backup workflows via `workflow_dispatch` (fine-grained PAT, Actions RW on this repository, stored as a Worker secret); GitHub `schedule:` stays as a fallback |
| A dropped backup tick would be silent | optional dead-man's switch: the backup job pings `secrets.BACKUP_DEAD_MANS_SWITCH_URL` / `_FAIL_URL` on success/failure (no-op while unset); the Worker's 04:00 UTC check pings a fail URL if no backup succeeded in 26 h |

Activation is an owner step (create the PAT, set two Worker secrets,
`npx wrangler deploy`, optionally a healthchecks.io check). The API, Render
configuration, environment variables and secrets are unchanged by this
repository change; the `Free instance caveats` section above remains accurate
until the Worker is running.

## Account recovery & e-mail verification — 2026-12-06 checkpoint (Batch 2)

Migration `0042_account_email_verification.sql` ships with the API: additive
(`users.email_verified_at` nullable + new `account_tokens` table and indexes),
applied at boot by the existing migration runner, no data rewrite, no new
secret, no Render/Neon/Vercel setting changed. Web adds three anonymous routes
(`/forgot-password`, `/reset-password`, `/verify-email`) — all static/client
pages, nothing to configure on Vercel. Owner checklist and smoke test:
[account-recovery.md §9](./account-recovery.md#9-remaining-manual-configuration-owner).

## Resilient web API client — 2026-12-06 checkpoint (Batch 3, PR B3-1)

Web-only change; no env var, secret, Render/Neon/Vercel setting or migration.
It changes what a browser does while the free API instance is asleep or waking
(the `Web app returns 500 on /api/*` row in Troubleshooting above):

- Every request is bounded by a 30 s per-attempt timeout (`AbortController`).
- A network failure, a timeout, or a proxy-generated 500/502/503/504 **without**
  the API's JSON error body is reported as `ApiError{ code: 'unavailable',
  unavailable: true }` and shown as "The service is waking up or temporarily
  unreachable …" — never as a form or permission problem. An API-authored error
  (it always carries `error.code`) surfaces verbatim and is not retried.
- Safe reads (`GET` only) are retried at most twice (1.5 s, then 4 s) on such a
  failure, so one sleeping wake-up can cost up to three `GET`s per read. Body-
  bearing calls (`POST`/`PATCH`/`DELETE`) are never retried: a lost answer must
  not become a duplicate mutation.
- Any `401` from a session-bearing call (not `/auth/login`, `/auth/register`)
  clears the cached user at once and `RequireAuth` returns the visitor to
  `/login?next=<same-origin path>`; sign-in honours that `next` only when it is
  a same-site absolute path (otherwise `/dashboard`).

Evidence: `apps/web/test/api-resilience.test.ts`.

## Error boundaries & public-site SEO — 2026-12-07 checkpoint (B3-4 Stage B)

Web-only change; no env var, secret, Render/Neon/Vercel setting, migration or
business-logic change. It changes what a visitor sees when something breaks and
what crawlers and link previews read:

- `app/not-found.tsx` (server component, public header/footer): "Page not found"
  with links to `/`, `/dashboard` and `/help`. Any unknown URL — including an
  unknown `/help/<slug>` via `notFound()` — returns HTTP 404 with this page.
- `app/error.tsx` and `app/global-error.tsx` render one shared
  `components/error-screen.tsx`: brand mark, `role="alert"` message, an optional
  `Reference: <digest>` line (Next's opaque digest — never the message or stack),
  **Try again** (`reset()`), **Reload page**, dashboard/home links and the
  support mailbox. The screen imports only the UI primitives and brand
  constants, so it cannot itself depend on the API client or auth state. The
  global boundary re-imports `globals.css` and renders its own `<html>/<body>`.
- `app/robots.ts` and `app/sitemap.ts` are thin wrappers over `lib/seo.ts`
  (statically renderable — no request state). `robots.txt` allows `/`, disallows
  `/api/`, the ten authenticated sections and the five auth pages, and names
  `https://www.veltrixeye.com/sitemap.xml`. `sitemap.xml` lists exactly the public
  routes — `/`, `/pricing`, `/help`, `/support`, every published guide and the
  four legal pages — as `https://www.veltrixeye.com/...` URLs; the private/auth
  list is pinned to the pages that render `RequireAuth`, so a new private page
  cannot be advertised by accident.
- Metadata: `metadataBase` = `BRAND.siteUrl` (`https://www.veltrixeye.com`,
  `lib/brand.ts`) and the Open Graph / Twitter defaults live in
  `app/layout.tsx`. The root layout deliberately declares **no** canonical:
  root metadata is inherited by every route without its own (the auth pages,
  the authenticated sections, the 404), which would make all of them canonical
  to the home page. Each public page declares its own canonical path instead —
  the landing page from `app/(home)/layout.tsx` (a route-group layout, because
  `app/(home)/page.tsx` is a client route and cannot export metadata; the URL
  stays `/`), pricing/help/support/guides/legal from their layouts/pages.
  Verified over HTTP: `/login`, `/register`, `/dashboard`, `/settings` and the
  unknown-URL 404 render no `<link rel="canonical">` at all.

Known limitations (deliberate, documented for reviewers):

- An unknown guide slug (`/help/<unknown>`, `notFound()` in the guide layout)
  returns HTTP 404 with Next's built-in `noindex` but still carries the help
  section's canonical (`/help`) inherited from `app/help/layout.tsx`; an explicit
  `canonical: null` does not clear it in Next 15.5. It is a 404 response, so
  the tag is inert for indexing, and it is not the home page's canonical.
- The error boundaries are verified by typecheck, production build, source-pin
  tests and the shared screen's dependency audit; the repo has no browser
  runner, so triggering `error.tsx`/`global-error.tsx` in a real browser was not
  exercised. The 404 is exercised over HTTP by the E2E journey.

Evidence: `apps/web/test/seo-metadata.test.ts`,
`apps/web/test/error-boundaries.test.ts`, `scripts/qa/e2e-journey.mjs` (web smoke).

## Web security headers — 2026-12-07 checkpoint (B3-4 Stage C)

Web-only change in `apps/web/next.config.mjs` (`headers()` and
`poweredByHeader: false`); no env var, secret, Vercel/Render setting,
migration or business-logic change. Full description, policy text and the
change procedure: [security.md — Web security headers](./security.md#web-security-headers-b3-4-stage-c--2026-12-07-checkpoint).

- Every non-API response now carries an **enforcing** Content-Security-Policy
  (object/base/form/frame/frame-ancestors/connect/worker/img/font/style
  directives, same-origin only, `frame-ancestors 'none'`), a **report-only**
  policy that adds `default-src 'self'; script-src 'self'`, and a deny-all
  `Permissions-Policy`; the existing `nosniff` / `X-Frame-Options: DENY` /
  `Referrer-Policy` are unchanged and `X-Powered-By` is gone.
- `Strict-Transport-Security: max-age=63072000` (Vercel's own value) is sent
  only on HTTPS requests; no `includeSubDomains`, no `preload`.
- Why the script directives are report-only: Next.js needs a per-request nonce
  for its inline RSC scripts and a nonce forces dynamic rendering of every
  page (no static/ISR/CDN-cached HTML). Measured on the installed 15.5.29;
  the decision is left to the owner.
- Proxied `/api/*` responses are untouched (the API's helmet headers only);
  the middleware (signed client-IP forwarding) is unchanged.

Evidence: `apps/web/test/security-headers.test.ts`, `scripts/qa/e2e-journey.mjs`
(web smoke: raw header counts on eight document types, both HSTS branches,
a static file and the proxied API).
