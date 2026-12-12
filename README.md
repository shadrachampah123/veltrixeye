# VeltrixEye

> **Milestones M1–M8.7 + M9.1 + M9.2 + M10.0/Gate 9 (incl. B1, B2) — Foundation
> through Risk Management, Paper Execution, Broker Boundary, Reconciliation,
> Safety Controls, Notification Delivery and the non-live execution transport
> foundation. Billing runs against the Paystack **sandbox** only, with a
> read-only portal (see Status below).**
> A general-purpose SaaS platform where traders define **their own** deterministic trading strategies, scan markets against them, and receive explained, scored alerts.

## Status

This repository currently contains **M1–M8.7, M9.1, M9.2 and the M10.0 / Gate 9 program**: application foundation through the M8 execution program — the **risk management engine** (M8.2, [docs/risk.md](docs/risk.md)), the execution architecture and 18-gate safety boundary (M8.1, [docs/execution.md](docs/execution.md)), the internal paper execution simulator (M8.3), the provider-neutral MT5/broker boundary with an external demo bridge that is disconnected by default (M8.4), order/position reconciliation (M8.5), strengthened kill-switch & safety controls with append-only switch history, emergency stop, durable loss-limit circuit breakers and the `EXECUTION_GLOBAL_KILL_SWITCH` environment pin (M8.6), advanced risk circuit breakers (M8.7), durable notification preferences/routing/fairness (M9.1) and the push channel with secret hardening (M9.2) — plus the M10.0 **non-live** execution transport foundation, the Gate 9 MT5-bridge protocol and provider-mutation persistence, the **B1** authorization/composition layer and the **B2** authoritative provider-submit boundary. **No real or demo broker orders are executed. Automation stays OFF for every plan. No broker is connected.**

**MT5 bridge prototype (not connected).** A standalone Windows bridge process, API-side mTLS client and server-side short-lived capability signer, and mock/component tests exist under `services/mt5-bridge/` and `packages/core/`. API wiring is opt-in and disabled by default; no Exness terminal, broker connection, Windows service wrapper, or VPS has been tested. Cross-system reconciliation/operator-resolution conformance remains unverified. See [the Windows MT5 bridge deployment and security notes](docs/mt5-bridge-deployment.md). This does not change the 18 execution gates, B1/B2, automation-off defaults, or separate paper execution.

**Billing — sandbox only, read-only portal.** The commercial catalogue is authoritative and server-side: **Pro** $39/mo · $390/yr and **Elite** $99/mo · $990/yr (USD) are what is sold, billed through **Paystack**. **Starter** ($15/mo · $150/yr) is a **catalogue concept only** — it is **not sold and not purchasable in this build** and has **no enforced entitlement tier** (no internal plan value, no entitlement definition and no provider plan exists for it), so the plan comparison shows it as *"Not available yet"* while it remains in the catalogue as a documented future concept; selling it would first require widening the twelve gates listed in [docs/billing.md](docs/billing.md#starter-disposition-billing-step-10a). The sandbox path runs end to end — customer provisioning, checkout initialization (`POST /api/billing/checkout`), a receipt-only webhook receiver, verified payment evidence (`POST /api/billing/verify`), verified subscription synchronization, the **out-of-band operator activation authority** (`npm run billing:activate`, the only payment-confirmation authority), a checkout UI on `/settings`, and the **read-only billing overview** (`GET /api/billing/portal`: six server states, server-stated plan/interval, trusted persisted renewal, `null` when the server cannot state it — no renewal arithmetic, no request-supplied identity, no action of any kind). A **non-commercial operator grant** (`npm run billing:grant`, out of band, named operator + stated reason, no HTTP surface) is the *separate* — never substitute — authority that lets a designated owner account hold a commercial tier without a purchase: it contacts no provider, fabricates no payment evidence, writes no subscription/evidence/activation row, and the account still reports `paymentConfirmed: false`. **Batch A (#183, legal consent capture + data-request groundwork) and Batch B (#184, billing cancellation, expiry and verified receipts) are merged.** Customer-facing subscription management is partial by design: **non-immediate cancellation IS self-service** — `POST /api/billing/cancel` stops future renewals only; the paid period you already hold runs to its end and is never refunded for unused time — and the **read-only Verified Payment Records view** (`GET /api/billing/verified-payment-records`, newest ≤ 25 records from `billing_verified_transactions` only, with an explicit coverage-limit disclosure) is delivered. There is still **no** immediate cancellation, no invoices, no payment-method management, no plan changes, no refunds/proration/dunning, and no provider mutation. Total for every plan: `canAccessAutomation` and `grantsExecution` remain `false`, and automation, live execution and broker execution stay OFF. See [docs/billing.md](docs/billing.md).

**Not yet implemented** (by design, later milestones): a verified/operational broker execution path (the API adapter is opt-in, demo-only, and gated on external validation), and the remaining billing work — provider-issued invoices (not approved), refunds/proration/dunning execution, payment-method management and plan changes (Billing Step 9b scope — see [the 9b scope](docs/billing.md#self-serve-billing-management-scope-billing-step-9b); the cancellation verb **is** delivered (Batch B), as is the read-only Verified Payment Records view), the Starter sellability decision (Step 10a records that Starter is not sold; making it sellable would first require widening twelve enforcement gates), and production credentials/cutover (billing currently runs against Paystack sandbox/test credentials only). **VeltrixEye is not commercially launch-ready**: legal copy is unapproved draft, production is unverified since 2026-11-14, and the evidence gate is being assembled — see [docs/launch-evidence.md](docs/launch-evidence.md). The deployment stays on the **Render Free** plan. See [docs/milestones.md](docs/milestones.md).

## Stack

| Layer | Technology |
| --- | --- |
| Monorepo | npm workspaces, TypeScript (strict), ESLint |
| API | Node 22, Fastify 5 |
| Database | PostgreSQL 14+ (SQL migrations, FKs, triggers). Local dev/test use an embedded Postgres binary; production uses any Postgres via `DATABASE_URL` |
| Web | Next.js 15 (App Router), React 19, Tailwind CSS 4 |
| Validation | Zod (shared schemas in `packages/contracts`) |
| Auth | Argon2id passwords + server-side sessions in httpOnly cookies |

## Repository layout

```
packages/contracts   Shared types + Zod schemas (used by API and Web)
packages/core        Server-side domain: DB access, migrations, auth, strategy services,
                     ingestion + candle store (no HTTP)
packages/providers/twelve-data   First market-data provider (historical OHLCV)
packages/providers/paystack      Paystack billing provider (SANDBOX ONLY, fail-closed)
packages/providers/bank-of-ghana Bank of Ghana FX source reader (read-only observations)
apps/api             Fastify HTTP layer (routes, validation, sessions, rate limits)
apps/web             Next.js UI (auth, dashboard, strategies, markets, settings)
scripts/             Dev/test database bootstrap, setup, migration CLI
infra/scheduler/     External scheduler (Cloudflare Worker) — implemented, not activated
services/mt5-bridge  Separate Windows MT5 bridge (mock-tested; API opt-in, not broker-tested)
docs/                Architecture, domain model, strategy model, market data,
                     provider licensing, security, environment
```

## Quickstart (development)

Requires Node.js ≥ 22 and npm ≥ 10. No external services are needed for local development.

```bash
npm install
npm run setup     # generates .env files (local dev values only)
npm run dev       # starts embedded Postgres + API (:4000) + Web (:3000)
```

Open **http://localhost:3000**, register an account, and start building strategies.

## Scripts

| Command | Description |
| --- | --- |
| `npm run setup` | Create local `.env` files with generated dev secrets |
| `npm run dev` | Run embedded DB + API + Web together |
| `npm run db:migrate` | Apply SQL migrations to `DATABASE_URL` (add `-- --status` to list applied migrations without changing anything) |
| `npm test` | Run all test suites: contracts, core, the three provider packages (Twelve Data, Paystack, Bank of Ghana), API, web, plus the diagnostics, backup-script, monitoring-script and scheduler-script suites. Core and API tests run against an embedded real PostgreSQL. |
| `npm run typecheck` | Strict TypeScript check across all 7 workspaces plus the diagnostics scripts |
| `npm run lint` | ESLint |
| `python3 -m unittest discover -s services/mt5-bridge -p 'test_*.py' -v` | Standalone Windows MT5 bridge tests against a local mock terminal only; no broker connection |
| `npm run build` | Production build of API and Web |
| `node scripts/qa/e2e-journey.mjs` | End-to-end journey against the **real** API process (embedded PostgreSQL + synthetic Twelve-Data-shaped stub in `scripts/qa/`): auth/sessions, strategies, ingestion, evaluation, detection → setup → alert, scanner + entitlement gating, execution boundary, DB outage/recovery. `WITH_WEB=1` also starts the production web build against it. Local only — no provider, broker or payment is contacted. |

## Deploying the web app to Vercel (monorepo)

The web app lives at `apps/web` inside an npm-workspaces monorepo, and
`@veltrixeye/contracts` is a **private workspace package** (not on the npm
registry). This has two consequences for the Vercel project:

1. **Root Directory must be `apps/web`** (Project → Settings → General).
   With the Root Directory at the monorepo root, the build still succeeds but
   writes the Next.js output to `apps/web/.next`, so Vercel's Next.js builder
   fails with `Routes Manifest Could Not Be Found` (it looks for
   `.next/routes-manifest.json` inside the Root Directory).
2. **Dependencies must be installed from the monorepo root**, otherwise the
   workspace package `@veltrixeye/contracts` cannot be resolved. This is
   pinned in `apps/web/vercel.json`:

```jsonc
// apps/web/vercel.json
{
  "framework": "nextjs",
  "installCommand": "cd ../.. && npm ci", // install all workspaces at the repo root
  "buildCommand": "next build"            // build in apps/web, output -> apps/web/.next
}
```

So the required Vercel project settings are:

| Setting | Value |
| --- | --- |
| Framework | Next.js |
| **Root Directory** | **`apps/web`** |
| Install Command | `cd ../.. && npm ci` (pinned in `apps/web/vercel.json`) |
| Build Command | `next build` (pinned in `apps/web/vercel.json`) |

> The Fastify API (`apps/api`) is a separate service and is **not** deployed
> by this Vercel project; the web app calls it via the same-origin `/api`
> rewrite (`API_INTERNAL_BASE`) — see [Production deployment](#production-deployment).

## Production deployment

The API is a long-running Node/Fastify service (Postgres pool, boot-time
migrations, in-memory rate limiting, server-side sessions), so it deploys as a
container — **not** as a Vercel Function. The repository contains everything
the deployment needs:

| File | Purpose |
| --- | --- |
| `Dockerfile` | Production image for `apps/api` (multi-stage, non-root, dependencies pinned by `package-lock.json`, no secrets inside) |
| `render.yaml` | Render Blueprint: one Docker web service, health check `/api/health/ready`, `DATABASE_URL` entered as an encrypted secret |
| `docs/deployment.md` | Step-by-step runbook (database → API → migrations → Vercel env var → verification) |

```bash
# what the platform does, locally
docker build -t veltrixeye-api .
docker run --rm -p 4000:4000 -e DATABASE_URL='postgres://…' -e DATABASE_SSL_MODE=require veltrixeye-api
```

Production wiring: set `API_INTERNAL_BASE` in the Vercel project to the
deployed API's HTTPS origin (Production, and Preview if you want working PR
previews). Missing or non-HTTPS values fail the Vercel production build on
purpose instead of silently proxying to `localhost`.

Health: `GET /api/health` is liveness; `GET /api/health/ready` reports database
connectivity **and** migration/schema state (`applied`, `expected`, `latest`,
`pending`, `checksumsMatch`) and returns `503` when the schema is behind.

Full details, including the manual steps and the operational caveats (free
instance spin-down, per-instance rate limits): [docs/deployment.md](docs/deployment.md).

## Documentation

Start here:

- [System architecture](docs/architecture.md)
- [Domain model](docs/domain-model.md)
- [Strategy model & versioning](docs/strategy-model.md)
- [Timeframes](docs/timeframes.md)
- [Provider abstraction](docs/provider-abstraction.md)
- [How to add a market-data provider](docs/how-to-add-provider.md)
- [Future strategy-engine contract](docs/strategy-engine-contract.md)
- [Alert notification delivery (M7.3)](docs/notification-delivery.md)
- [Execution architecture (M8.1–M8.6)](docs/execution.md)
- [Risk management engine (M8.2)](docs/risk.md)
- [Paper execution simulator (M8.3)](docs/execution.md#paper-execution-simulator-m83)
- [MT5/broker boundary (M8.4)](docs/execution.md#broker--mt5-integration-boundary-m84)
- [Order/position reconciliation (M8.5)](docs/milestones.md#m85--delivered-order--position-reconciliation)
- [Safety controls (M8.6)](docs/execution.md#safety-controls-m86)
- [Advanced risk circuit breakers (M8.7)](docs/milestones.md#m87--delivered-advanced-risk-circuit-breakers--safety-completion)
- [Notification delivery (M7.3/M9.1/M9.2)](docs/notification-delivery.md)
- [Central notifications & administrative monitoring (migration 0041)](docs/notifications-and-monitoring.md)
- [M10.0 / Gate 9 execution transport foundation](docs/m10-execution-transport.md)
- [Billing (in progress)](docs/billing.md)
- [Security model](docs/security.md)
- [Accessibility (contrast convention)](docs/accessibility.md)
- [Environment configuration](docs/environment.md)
- [Milestone boundaries](docs/milestones.md)

## Ground rules (for future developers)

1. **Strategy logic must never import provider code.** The engine consumes the normalized domain in `packages/core` and the contracts in `packages/contracts`. Provider-specific symbols live only in `instrument_provider_symbols`.
2. **Strategies are versioned and immutable once published.** Create a new version to change behavior.
3. **Condition types are an extensible registry**, not a hard-coded list. Add new types in `packages/contracts/src/conditions.ts`.
4. **No secrets in source control.** All configuration flows through environment variables; see [docs/environment.md](docs/environment.md).
5. **Each user is their own tenant.** Every data-access call is scoped by the acting user.
