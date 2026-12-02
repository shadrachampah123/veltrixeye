# Days 3–4 Production-Readiness Pass — Deliverable

**Repository:** `shadrachampah123/veltrixeye`
**Branch:** `arena/d035651e-veltrixeye` · **PR:** #163
**Base (main):** `0bc8c7b662e63ccbded10f5cd6b023b7e330f52e` (PR #162 merge)
**Date:** 2026-12-02 (UTC)

## 0. Access constraints that shaped this pass (stated up front)

This pass ran in a sandbox with egress limited to GitHub and package
registries and **no** Neon, Render, Vercel or Paystack credentials. It was
verified, not assumed: `api.neon.tech`, `api.render.com`, `api.vercel.com` and
the API's public host all return no connection (HTTP 000). Consequences:

- **Externally verifiable from here:** GitHub's own records — `main` tip,
  CI runs and their per-step conclusions, PR metadata, and the **Vercel
  deployment status context** Vercel posts on `main` commits.
- **Not verifiable from here:** the **Render** deployed commit (Render reports
  nothing to GitHub), production `/api/health*` responses, Neon usage, and
  any Paystack operation. Each becomes an exact owner action in §6.
- Nothing in this pass deployed, migrated, probed or modified production, and
  no environment variable, secret, plan, FX rate or role was touched.

## 1. Starting state (verified)

| Item | Value |
| --- | --- |
| `main` tip | `0bc8c7b` = merge of PR #162 (Days 1–2 pass, independent review APPROVE) |
| Open PRs at start | none |
| CI on `main` `0bc8c7b` | run 46950557226 **success** (typecheck, lint, test) |
| Vercel (GitHub status context on `0bc8c7b`) | **success** — "Deployment has completed", 2026-12-02T19:21Z |
| Render | last verified live `3881bed` (Nov 15, roadmap); **no newer evidence obtainable from GitHub** |
| Local baseline | tree clean at `0bc8c7b`; `npm ci` exit 0 |

## 2. A — Database and Neon

### 2.1 Migrations — verified complete, ordered, reproducible, safe
- **40 files, `0001…0040`, contiguous, no duplicate prefixes** (`ls` + prefix scan).
- **Runner** (`packages/core/src/db/migrate.ts`): session advisory lock via
  `pg_try_advisory_lock` with a **60 s bounded wait**; **one transaction per
  file** whose `schema_migrations` insert is in the same transaction; rollback
  + descriptive error on failure; **SHA-256 drift refusal**; lock released
  before the client returns to the pool; `lockWaitMs` reported to startup.
- **Transaction safety of every file:** no `CREATE INDEX CONCURRENTLY`, no
  top-level `BEGIN;`/`COMMIT;`/`START TRANSACTION` (the many `BEGIN`/`END;`
  hits are PL/pgSQL function bodies). All 40 files are safe under the
  runner's per-file transaction.
- **Schema readiness:** `/api/health/ready` reports `applied/expected/pending/
  checksumsMatch` and returns 503 on any mismatch; production expectation is
  `applied = expected = 40`. Local: the embedded-PostgreSQL suites run all 40
  on every DB-backed test file (core 2,167 tests at the #162 head).
- **Hot-path indexes/constraints present:** `sessions(token_hash)` unique +
  `(user_id, created_at)` + partial `expires_at`; `scanner_cursors`
  `(instrument_id, timeframe)` and `(strategy_version_id)`; billing uniqueness
  on FX rate versions/observations, entitlement grants (user, idempotency key),
  pricing snapshots' FX version.

### 2.2 Defect found and fixed — idle pooled connections could crash the API
- `createPool()` registered **no listener for the Pool `'error'` event**.
  `node-postgres` (installed pg-pool 3.14.0, `index.js:52–62`) re-emits an
  **idle** client's error on the Pool and documents that it must be handled
  "in the same way you would treat `process.on('uncaughtException')`". With no
  listener Node throws it as an uncaught exception; the API has no
  `uncaughtException` guard either. A managed/pooled PostgreSQL terminates idle
  backends routinely (Neon compute suspend, PgBouncer session resets,
  failover) — each such event was a **process restart**.
- **Fix (`e218621`):** listener installed (default: one sanitized
  `[db] idle pooled connection error (continuing): <code> <message>` line;
  injectable `onIdleClientError`; a throwing hook is swallowed); connection
  acquisition bounded to **10 s** (`connectionTimeoutMillis`; driver default
  0 = wait forever); TCP keepalive enabled. No statement timeout introduced.
- **Reproduction (local, real PostgreSQL):** `db-pool-idle-error.test.ts`
  returns a client to a `max: 1` pool, terminates its backend from a second
  connection, asserts the hook runs once and the pool serves a fresh
  connection. With the listener removed the same test fails with
  **`failureType: 'uncaughtException'`** — the crash, reproduced. Unit guards
  in `db-pool.test.ts` (listener installed; hook wiring; redaction; bounded
  acquire; keepalive) — 3 fail without the fix.
- **Corroboration from the real suite:** during the billing run the new
  listener logged **7** genuine `57P01 terminating connection due to
  administrator command` idle terminations (embedded PG shutdowns) and no
  process died.
- **Not claimed:** that this explains the November 10 Render handover
  timeout. That incident (build OK, readiness 200 earlier, Render `Timed Out`,
  `update_failed`) remains unresolved; the startup path is bounded and timed
  per phase (`db-connect`, `migrations`, `startup-housekeeping`, `listen`) —
  pinned by `apps/api/test/startup.test.ts` ("respects the overall deadline
  and clamps per-attempt probe timeouts", "terminates on exhausted attempts …
  and ends the pool", "logs a phase-specific failure with duration") — so the
  next occurrence is diagnosable from the `[startup]` lines alone; capture
  instructions are in `runbook.md` §4.

### 2.3 Backup / recovery
`docs/neon-backup-recovery.md` is an honest owner-gated plan; it states that
**no restore has been performed or evidenced** (RPO unknown). Nothing in this
pass could change that: it requires Neon console/API access (owner). Phases
0–3 there remain the actions.

### 2.4 Neon transfer allowance — **not verifiable from this sandbox**
No Neon credential or egress. The owner-reported reset is therefore still
**owner-reported**. Exact check (2 minutes, read-only): Neon Console →
Project → **Usage** (current month: network transfer, compute hours) and
**Settings → Backups**. A near-zero month-to-date transfer figure confirms the
reset. See `runbook.md` §1 row 8 and §6.

### 2.5 Isolated-environment testing
All database behaviour in this pass was exercised on embedded PostgreSQL
(`scripts/db/embedded.mjs`) with synthetic data — migrations on every DB test
file, pool crash reproduction, billing control suite (§3). No production
query was issued.

## 3. B — Billing and payments

### 3.1 Control audit (implementation site → pinned tests)

| Control | Where | Evidence (named tests, all passing) |
| --- | --- | --- |
| Webhook signature: HMAC-SHA512 over **raw** body, 128-hex, constant-time compare, fail-closed on empty secret/mismatch | `packages/core/src/billing/webhook.ts` `verifyBillingWebhookSignature`; raw-body content-type parser in `apps/api/src/billing-webhook.ts` | `billing-webhook*.test.ts`, `apps/api/test/billing-webhook.test.ts` |
| Receiver order: route exists only with a provider (else 404) → per-IP rate limit → source-IP allowlist (pinned `req.ip`) → signature (401) → one ledger row (replay-safe idempotency key) → 500 on persist failure so the provider retries → 400 for refused deliveries | `apps/api/src/billing-webhook.ts`, `webhook-allowlist.ts` | api `billing-webhook.test.ts` |
| Server-side verification: `GET /transaction/verify/:reference` read required before any grant; amount/currency/plan reconciled against the pricing snapshot; mode-stamped (test/live) | `verified-transactions.ts`, `confirmation.ts`, `entitlement-grants.ts`, `activation.ts` | `billing-verified-transactions`, `billing-payment-reconciliation`, `billing-activation*`, `billing-step4-checkout` |
| Idempotency: deterministic SHA-256 keys for grants and activations, `ON CONFLICT DO NOTHING`, stored key re-verified on read | `entitlement-grants.ts`, `activation.ts` | `billing-entitlement-grants`, `billing-activation*` |
| Subscription lifecycle / reconciliation / portal | `subscriptions.ts`, `sync.ts`, `portal.ts`, `payment-reconciliation.ts` | `billing-sync*`, `billing-portal`, `billing-payment-records` |
| Live-mode guard: `PAYSTACK_MODE=live` needs explicit mode **and** matching key prefix; live writes refused from sandbox | `apps/api/src/config.ts`, `live-plan-registration.ts` | `billing-0035-live-mode`, api `billing-live-mode.test.ts` |
| Externally pinned DB identity allowlist (ships **empty**; file SHA-256 pinned in code, verified matching `7060c267…`) | `database-identity.ts`, `config/billing/database-identity-allowlist.json` | `billing-sandbox-database-identity.test.ts` (39 cases: no allowlist / unknown id / sandbox→live crossover / lookalike sysid / wrong db name / COMMENT cannot approve …) |
| Approval identity = **authenticated** login, never caller-supplied; separation of duties in app **and** schema | migration `0040`, `fx-rate-versions.ts` | `billing-fx-source-approval-db.test.ts` (47 cases) |
| Append-only approval evidence: UPDATE/DELETE refused for owner (trigger) and app (privilege); TRUNCATE refused | `0040_*` triggers/functions | same file |
| Exact-rate fingerprint binding | `0040`, fx modules | "rate value change after approval is refused (approval_mismatch)" |
| One-hour expiry, single-use, concurrency | `0040`, fx modules | "valid for exactly one hour", "transaction begun before expiry cannot publish after the window closes", "reuse … cannot publish a second version", "two simultaneous publications — exactly one succeeds" |
| DBA role provisioning script, grants nothing until run | `scripts/billing/fx-approval-roles.sql` | "each writer is executable by exactly its own DBA role", "PUBLIC holds no WRITE grant" |

### 3.2 Billing test results (this pass, local, embedded PostgreSQL / provider doubles)
| Suite | Tests | Result |
| --- | --- | --- |
| core `billing-*` + `entitlement-*` (39 files) | **826** | 826 pass / 0 fail |
| api `billing*` + `fx-source*` (11 files) | **149** | 149 pass / 0 fail |
| provider-paystack | **190** | 190 pass / 0 fail |
| **Total** | **1,165** | **0 failures** |

### 3.3 End-to-end sandbox workflow — what is and is not established
- **Established locally:** every step of checkout → webhook → verify →
  reconcile → activate → entitlement, with Paystack doubles and a real
  PostgreSQL, including replay, mismatch, drift, expiry, forged-approval and
  crossover refusals.
- **Not established (needs the owner's Paystack **test** key and dashboard):
  a real Paystack test-mode transaction reaching the deployed webhook.** No
  credential was invented, no plan created, no FX rate published. Exact steps:
  `runbook.md` §7.1–§7.5.

## 4. C — Deployment and observability

### 4.1 Commit alignment (what the evidence supports)
| Platform | Release SHA `0bc8c7b` | Evidence | Status |
| --- | --- | --- | --- |
| Vercel web | deployed | GitHub status context `Vercel`: success, "Deployment has completed", 2026-12-02T19:21Z | **Aligned (Vercel-reported).** Not a health check. |
| Render API | unknown | Render reports nothing to GitHub; last verified live `3881bed` | **Unverified — owner must read Render → Events** (`runbook.md` §1 row 3). If Auto-Deploy is on, `0bc8c7b` (and this PR after merge) deploy automatically. |
| CI `main` | green | run 46950557226 success | ✓ |

### 4.2 Application-level deployment issues
- Fixed here: the idle-connection crash (§2.2) — an application-level
  reliability defect that manifests as unexplained API restarts.
- Startup coupling (migrations before `listen`) is intentional and bounded;
  no change recommended. Moving migration execution to a controlled release
  step remains an owner decision recorded in the roadmap.
- No health/readiness defect found: `/api/health` (liveness + worker and
  retention liveness registries) and `/api/health/ready` (DB + schema) are
  correct and secret-free.

### 4.3 Monitoring, alerting, logging, runbooks
| Capability | Status |
| --- | --- |
| Health endpoints | ✓ `/api/health`, `/api/health/ready` |
| Structured, secret-free logs (Fastify → Render) | ✓ request logs, `[startup]` phase timings, `[db]`, `[notifications]`, `[scanner]` |
| Background-worker liveness | ✓ in-process registry served by `/api/health` (`workers.*.lastSuccessAt`) |
| **External uptime alerting** | **✗ not evidenced** — no external uptime monitor is configured or evidenced; "point external monitoring at `/api/health/ready`" is advice only. **Owner action** (any uptime monitor; see `runbook.md` §1 row 4–5). |
| Operational runbook | **✗ none existed → added** `docs/runbook.md` (release checklist, health semantics, failure→action, log lines, DB policy, billing ops, incident handling) |

## 5. D — Trading safety (verified by construction, unchanged)
- `users.automation_enabled` is `NOT NULL DEFAULT false` (migration 0016).
- Composition refuses when the switch is off, when entitlements lack
  automation, when the kill switch is set, and for any environment other than
  the profile's own (`composition-fence.ts`, `gates.ts`, `kill-switch.ts`).
- The **only** MT5 transport constructed anywhere in `src` is
  `DisabledMT5Transport`, whose `submitOrder` throws
  `unavailable: MT5 transport is not configured; no broker communication was
  attempted`; no other transport is instantiated; only the paper provider is
  functional. Pinned by `b1-authorization-composition.test.ts`.
- Paper trading and the scanner were exercised with synthetic data in the full
  suite (§7). No broker connection, order, or Gold v8 action was taken.

## 6. Exact human actions required

**Blockers to calling the release "deployed and verified"**
1. **Render deployed SHA** — Render dashboard → API service → Events: confirm the live deploy's commit is `0bc8c7b` (or the merge of #163 after it lands). If not, *Manual Deploy → Deploy latest commit*.
2. **Production health** — from any machine: `curl -sS -i https://<api-host>/api/health/ready` → expect 200 with `applied: 40, expected: 40, pending: [], checksumsMatch: true`; `curl -sS https://<api-host>/api/health` → `workers.*.lastSuccessAt` recent.
3. **Neon allowance** — Neon → Usage: confirm month-to-date network transfer is far below the allowance (reset confirmed) and compute hours are within allowance.
4. **Web smoke on the deployed build** — sign in as a Free test account: scanner card "Requires Pro or Elite", Subscription panel populated, Strategy → New renders (confirms #162 live).

**Release hygiene (strongly recommended, not blocking)**
5. Add an external uptime check on `/api/health/ready` with alerting (e.g., any uptime service; 1-min interval; alert on 2 consecutive non-200).
6. Review and merge **PR #163** (CI must be green on its head); then redeploy per 1–2 so the idle-connection fix is live.

**Billing readiness (owner-gated; nothing started)**
7. Paystack **test** configuration: `PAYSTACK_SECRET_KEY` (`sk_test_…`), optional `PAYSTACK_WEBHOOK_ALLOWED_IPS` (empty = Paystack's documented source IPs), webhook URL `https://<api-host>/api/billing/webhook` — `runbook.md` §7.1.
8. DBA role provisioning (`scripts/billing/fx-approval-roles.sql`) and **two different** named logins for approver/publisher — §7.3.
9. Allowlist entry + pinned-SHA update in one reviewed PR — §7.5.
10. Sandbox plan provisioning dry run, then `--apply` — §7.2. FX observation/validation (read-only) — §7.4.
11. **Not authorized / do not do:** `PAYSTACK_MODE=live`, `billing:provision:live`, live plans, FX publication without the two-person approval, Neon plan change, production role/ownership changes, any Gold v8 action.

**Backup/recovery (owner)**
12. Execute `neon-backup-recovery.md` Phases 1–3 and record the restore-drill evidence; until then RPO is unknown.

## 7. Verification record for this branch
| Gate | Result |
| --- | --- |
| `npm run typecheck` (8 projects) | exit 0 |
| `npm run lint` | exit 0 |
| `npm run build` (API + web) | exit 0 |
| `npm test` | **3,974 pass / 0 fail** (3,967 at `0bc8c7b` + 7 new pool tests): contracts 381 · core 2,174 · twelve-data 36 · paystack 190 · bank-of-ghana 30 · api 579 · web 421 · diagnostics 163 |
| Billing surface (core+api+paystack) | 1,165 / 0 |
| `git diff 0bc8c7b..HEAD --check` | clean |

## 8. Roadmap
`docs/milestones.md` gained a "Days 3–4 checkpoint" entry: `main` `0bc8c7b`;
Vercel-reported deployment of `0bc8c7b`; Render unverified; the DB crash
defect fixed in #163 (not deployed); billing externally unstarted; the four
blockers above; the unchanged guardrails.
