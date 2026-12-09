# Days 5–7 Release-Readiness Pass — Final Report

_Deliverable of the final completion phase. Everything below is evidence that was
actually produced in this pass; categories are kept separate on purpose —
**implemented** (code exists) · **tested** (automated, local/embedded) ·
**deployed** (a platform reports it is live) · **externally verified** (observed
outside the repository by someone with access) · **deferred** (deliberately later)
· **blocked** (needs an owner action, credential, legal decision or external
system). Nothing here authorizes a production operation._

> **Status note (2026-12-09):** this report is the 2026-12-02 checkpoint and
> reflects `main` at `f71fe97` / PR #164's state. Since then **Batch A (#183),
> Batch B (#184), #185 (monitoring fix), #187 (monitoring payload contract),
> #188 (admin-alert severity rendering) and #189 (monitoring schedule offset +
> queue) have merged** — `main` is `21e1c7e`, CI run `48415354594` **success**
> (`test` and `e2e` jobs). The quantitative claims below (3,980 tests,
> 143/0 E2E, PR #164 open) are historical, not current; the current audited
> tree at 2026-12-09 records 4,552 tests / 0 fail and the CI `e2e` job at
> 127/0. Production remains BLOCKED/unverified per [deployment.md](./deployment.md).
> The live evidence gate for launch is [launch-evidence.md](./launch-evidence.md).
> Nothing in this file authorizes a production operation, a deploy or a merge.
> See also [milestones.md](./milestones.md) "Production release reconciliation —
> 2026-12-09".

## 1. Release candidate

| | |
| --- | --- |
| Branch | `arena/7419f765-veltrixeye` (base `main` `f71fe97` = PR #163 merge) |
| Pull request | **#164** https://github.com/shadrachampah123/veltrixeye/pull/164 |
| Code / test / tooling content | commit **`5f229bc34cc74d3bfe9e1b0ccf370d0190ff4ae5`** |
| Release-candidate head | the head of PR #164 — this report and the roadmap checkpoint are a documentation-only commit on top of `5f229bc`; the exact head SHA is recorded in the PR, its CI run and the handover message |
| Merge | **not merged** — requires the owner's explicit authorization (see §8: merging `main` is itself a production deployment on Vercel/Render) |

## 2. Exact commands and results

All run locally on the PR tree (`5f229bc`), Node 22, embedded PostgreSQL, no network:

| Gate | Command | Result |
| --- | --- | --- |
| Install | `npm ci` | exit 0 |
| Typecheck | `npm run typecheck` (8 workspaces + diagnostics) | **exit 0** |
| Lint | `npm run lint` | **exit 0** |
| Build | `npm run build` (API `tsc --noEmit`, web `next build` 15.5.29) | **exit 0** — 22 static pages |
| Tests | `npm test` | **3,980 pass / 0 fail** — contracts 381 · core 2,180 · twelve-data 36 · paystack 190 · bank-of-ghana 30 · api 579 · web 421 · diagnostics 163 |
| End-to-end journey | `WITH_WEB=1 node scripts/qa/e2e-journey.mjs` | **143 pass / 0 fail**, exit 0 (API journey 112 + web smoke 31) |
| Dependency audit | `npm audit` · `npm audit --omit=dev` | **0 / 0 vulnerabilities** |
| GitHub CI (PR head) | `gh pr checks 164` | recorded in the PR after the final push |

`main` at `f71fe97` (before this PR): CI run 46978531605 **success**; Vercel status context **SUCCESS** ("Deployment has completed", 2026-12-02T21:51Z).

## 3. What was done in this pass

### 3.1 Roadmap reconciliation → definitive checklist

Sources: `docs/milestones.md` (owner-authored roadmap incl. the 2026-11-15 reconciliation and the Days 1–4 checkpoints), `docs/day-1-2-engineering-pass.md`, `docs/day-3-4-production-readiness.md`, `docs/runbook.md`, GitHub PR/CI metadata. No open PRs or issues existed at the start; `main` was the PR #163 merge.

| Item | Implemented | Tested | Deployed | Externally verified | Status |
| --- | --- | --- | --- | --- | --- |
| M1–M5 foundation, historical data, evaluation, detection, scoring | ✓ | ✓ (suites + e2e) | ✓ (Nov 14–15 evidence) | visual smoke only (Nov 14) | delivered |
| M6 backtests + setup alerts (email adapter) | ✓ | ✓ (e2e backtest 201, alert create/ack) | ✓ | SMTP acceptance / inbox delivery never evidenced | delivered; delivery at-least-once |
| M7.x hardening, notification infra, subscription foundation, live scanner | ✓ | ✓ (e2e scanner Free 403 → Pro 201) | ✓ | — | delivered |
| M8.x execution architecture, risk, paper simulator, MT5 *disabled* boundary, reconciliation, kill-switch | ✓ | ✓ (e2e: automation 403, live profile 403, broker orders `[]`) | ✓ | broker transport absent by design | delivered — paper only |
| M9.x notification preferences, push, secret hardening | ✓ | ✓ (e2e preferences PUT 200) | ✓ | push/webhook channels not configured in prod | delivered |
| M10.0 / Gate 9 / B1 / B2 transport foundation | ✓ | ✓ | ✓ | bridge + secret manager validation | **deferred (external)** |
| Billing sandbox foundation (Steps 1–9b-R1; PR #151 security remediation) | ✓ | ✓ (1,165 billing tests; e2e fail-closed: checkout 400, webhook 404 without provider) | ✓ | Paystack test config, sandbox plans, DBA roles, allowlist, FX — unstarted | **blocked (owner-gated)** |
| Live billing / FX publication | — | — | — | — | **not authorized** |
| Days 1–2 fixes (PR #162 → `0bc8c7b`) | ✓ | ✓ | ✓ Vercel reported; Render unverified | owner web smoke pending | deployed (platform-reported) |
| Days 3–4 pool fix + runbook (PR #163 → `f71fe97`) | ✓ | ✓ (e2e: 5 idle-connection errors logged, process alive) | ✓ Vercel SUCCESS 21:51Z; Render unverified | pending | deployed (platform-reported) |
| Days 5–7 (PR #164) | ✓ | ✓ | **pending merge** | — | ready for review |
| Production health (`/api/health/ready` 40/40) | — | — | — | never probed (no production access by policy) | **blocked (owner)** |
| Render live SHA | — | — | — | last verified `3881bed`, Nov 15 | **blocked (owner)** |
| Neon allowance read · backup restore drill | — | — | — | allowance reset owner-reported; **no restore ever evidenced** | **blocked (owner)** |
| External uptime alerting on `/api/health/ready` | ✗ | — | — | — | **deferred (owner)** |
| Customer-facing legal/risk copy | draft | — | — | legal approval | **blocked (external)** |
| C-1 self-serve cancellation | deferred by decision | — | — | — | deferred |
| AI / ChatGPT Strategy Builder | ✗ | — | — | — | deferred (after the gates above) |
| Gold Break & Retest v8 | paused | — | — | — | paused — untouched |

Discrepancies found between documentation and reality, and what was done:
- `docs/dependency-security-remediation.md` said "11 moderate, no high/critical"; the registry that day reported 1 moderate **production** (`next`) and 1 **critical** dev-only (`cross-spawn`). Fixed in code and the document (§3.4).
- The Days 1–2 handoff listed the password-change transaction gap as a "minor follow-up"; it is now fixed (§3.2). The other follow-up (unreachable `1M` branch in the scanner's `normalizeTimeframe`) is harmless and left for housekeeping.
- Everything else checked (route contracts, 503 reasons, health fields, entitlement numbers, allowlist semantics after the #163 review) matched the code.

### 3.2 Defect fixed: password change was not atomic

`POST /api/users/me/password` updated `users.password_hash` and revoked sessions as two separate statements. A crash between them would have left other devices signed in after the password changed. Now `UserService.replacePasswordAndRevokeSessions()` runs both in one transaction (`BEGIN → UPDATE users → UPDATE sessions → COMMIT`; `ROLLBACK` on any failure; 404 if the user no longer exists). Regression tests: `packages/core/test/users-password-change-atomic.test.ts` — statement sequence and rollback wiring (fake client), real effect on embedded PostgreSQL (hash replaced, zero surviving sessions, every token invalid), unknown user leaves everything untouched. The e2e journey pins the user-visible behaviour: a device signed in before the change is 401 afterwards; the changing device keeps its rotated cookie. `apps/api/test/api.test.ts` 56/56 unchanged.

### 3.3 End-to-end QA — `scripts/qa/e2e-journey.mjs`

What it is: the **real** API process (`apps/api/src/server.ts`: startup probe → 40 migrations → listen → workers) against an isolated embedded PostgreSQL and `scripts/qa/synthetic-market-data-stub.mjs` (answers exactly the two Twelve Data endpoints the adapter calls, with deterministic bars; no network, no credential). Every step is a real HTTP request with a real cookie jar. `WITH_WEB=1` additionally builds the web app and runs `next start` against that API. Nothing touches production, a live provider, a broker or a payment.

| Area | What the journey proves (selected) |
| --- | --- |
| Account / session | register 201 + `HttpOnly; SameSite=Strict; Path=/; Max-Age=30d` (Secure in production); duplicate 409; wrong password 401 (generic); `GET /api/users/me` → user + sessions; profile PATCH; password change (wrong current 401; old password then fails; other device revoked; new password works); logout clears the cookie **and** revokes the token (replay 401); second device revoked from the first (replay 401); revoking a foreign id 404 |
| Rate limits | login 10/min per IP → 429 on the 11th, other IPs unaffected; evaluate 20/min → 429 at the ceiling; oversized body → 413 |
| Strategies | create 201 `{strategy:{id, versions:[{id}]}}`; publish; ownership: Bob's list excludes Alice's, Bob GET/PATCH Alice's → 404; non-UUID → 404; **Free plan maxStrategies=1 → second strategy 403** |
| Market data | real adapter through the stub: backfill 2 instruments × 3 timeframes = 29,040 candles; candles read 200; > 500-candle range → 400 asking to narrow; unknown instrument → 404 **before** any provider call (nothing fabricated); registered instrument with gaps → bounded fetch-through; unsupported timeframe → 400 |
| Evaluation / detection | evaluate before ingestion → non-5xx; after → 200 over the 9-instrument universe; detection forms a setup deterministically on the synthetic sweep anchor (`qualified`/`created`), re-run idempotent (no duplicate); invalid `asOf` → 400; backtest 201 + list |
| Setup → alert | score-before-alert rule (400 with reason); score 200; Bob scoring → 404; alert create; Bob acknowledge → 404; owner acknowledge 200; notifications ledger 200; lifecycle `developing→watching→almost_ready→confirmed→triggered` all 2xx; illegal backward transition → 400 listing allowed states; unknown state → 400 |
| Notifications | preferences GET/PUT 200; internal worker routes without/with wrong token → 401 |
| Billing / entitlements | no Paystack provider → `/api/billing/me` 200 (plan free), checkout 400, **webhook route not registered (404)**; scanner Free → 403; operator grant of Pro (CLI, synthetic account) → scanner 201 + health 200; Bob (Free) cannot trigger Alice's strategy (403) |
| Execution boundary | automation `automationEnabled:false`; POST enable → **403**; providers = `paper, mt5`, no `live` mode, `liveExecutionAvailable:false`; **live profile → 403 "Live execution is prohibited"**; paper profile 201; paper simulate on the triggered setup → refused by the `risk_approved` gate (R:R below the platform floor of 2) — no fill; **broker orders `[]`** |
| DB failure / recovery | all connections terminated → `[db] idle pooled connection error (continuing): 57P01 …` logged (5 in the step's window, 6 in the full server log), process alive, next request 200, `/api/health/ready` 200; PostgreSQL **stopped** → `/api/health/ready` 503 `{status:"unavailable",database:"down"}`, authenticated request 500 (bounded, no crash); PostgreSQL restarted → `/api/health/ready` 200 `applied=40` and the pre-outage session works — **without restarting the API** |
| Errors / CORS | unknown route 404 JSON; wrong method 404; preflight from a foreign origin not granted |
| Web (production build) | `/login`, `/register`, 4 legal pages 200 HTML with `nosniff` + `X-Frame-Options: DENY`; 9 private pages unauthenticated → client-gated shell with **zero user data** in the HTML; unknown page 404; `/api/health` via proxy 200; `/api/users/me` via proxy 401; login **through the proxy** sets the cookie and `/api/users/me` returns the user; 9 authenticated pages 200 |

Honest limits of this evidence: (1) it runs against a **synthetic** provider — the live Twelve Data adapter was exercised by its own suites, not against the vendor; (2) no headless browser exists in the sandbox, so the web checks are HTTP/SSR-level plus the 28 web test files, not pixel-level UI; (3) on synthetic prices the paper simulator's risk gate refused, so a simulated *fill* was not produced on the real process — fill mechanics are covered by `apps/api/test/paper-execution.test.ts` (20 tests); (4) Paystack flows (verify, webhook HMAC, portal, sync) run with provider doubles in the api suites; the real server had no provider configured, which is itself the fail-closed case.

Operational fact learned: **Next bakes the `/api/*` rewrite destination into the build output** — a stale `.next` built without `API_INTERNAL_BASE` proxied to `127.0.0.1:4000`. `next.config.mjs` already refuses production builds without it; the harness now always rebuilds.

### 3.4 Security and release review

| Area | Finding | Evidence |
| --- | --- | --- |
| Passwords / sessions | argon2id; 32-byte random tokens stored only as SHA-256; expiry + `revoked_at` enforced on every request; logout and password change revoke server-side; per-device revocation with 404 on foreign ids | `packages/core/src/auth/{passwords,sessions}.ts`; e2e |
| Cookies | `HttpOnly; SameSite=Strict; Path=/; Max-Age=30d`; `Secure` when `NODE_ENV=production` (`COOKIE_SECURE=auto`) | `apps/api/src/session-auth.ts:52–58` |
| Transport / proxy | `trustProxy` pinned to named CIDR ranges; spoofed `X-Forwarded-For` cannot mint rate-limit buckets (12 tests) | `apps/api/src/trust-proxy.ts`, `apps/api/test/trust-proxy.test.ts` |
| Input validation | every route body/query/params goes through a zod schema (mechanical sweep of all 15 route files; 0 direct `req.body.x` accesses); strict schemas; 256 KB body limit | sweep in §3.3 run; e2e 400/413 cases |
| SQL | 45 template interpolations audited: all are constant column lists, `LIMIT` constants, fixed table-name ternaries, or `where` fragments made of placeholders — **no user input reaches SQL text** | §3.3 sweep |
| Authorization | ownership enforced on strategies, setups, alerts, sessions, profiles; cross-user reads/writes → 404 (existence hidden) | e2e authz checks; `b1-authorization-*.test.ts` |
| Internal routes | worker/internal endpoints require bearer tokens (401 otherwise) | e2e |
| Billing webhook | audited in Days 3–4 (raw-body HMAC-SHA512, receiver order, pinned empty identity allowlist, live-mode guard) — unchanged on `main`; route absent without a provider (404) | `day-3-4-production-readiness.md` §3; e2e |
| Fail-closed gates | no provider → ingestion 502 / billing 404; empty `PAYSTACK_WEBHOOK_ALLOWED_IPS` pins Paystack's documented IPs, `/0` refused at boot; automation 403 for every plan; live profile 403; `DisabledMT5Transport` is the only transport constructed; news/spread conditions fail closed without a data source; startup refuses on DB down / pending migrations / checksum drift | code refs in `day-3-4…` §3; e2e; `startup.test.ts` |
| Secrets in the repo | none: only obviously-fake test keys (`sk_test_0123456789abcdef…`) and a self-signed `CN=localhost` test certificate; `.env*` ignored except `.env.example` (placeholders only); logs redact connection strings (`startup.ts` sanitizer + PR #163 hook) | grep sweep |
| Web tier | no `NEXT_PUBLIC_*` variables; `/api/*` proxied server-side; `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`; signed-out shells contain no user data | e2e web smoke |
| Dependencies | `next` 15.5.29 (3 moderate advisories closed; none reachable: no `next/image`, no Edge routes); dev tree refreshed (`cross-spawn` 7.1.2 critical closed, `typescript-eslint` 8.74.0, `minimatch` 11.0.10); **`npm audit` 0/0** | §3.5 |
| Trading boundary | 0 files under `execution/` or migrations changed; `automation_enabled DEFAULT false`; only `DisabledMT5Transport`; `EXECUTION_GLOBAL_KILL_SWITCH` env is an additional force-off, default not forced — irrelevant because no transport exists; Gold v8 untouched | e2e + grep |
| Operations | runbook with release checklist, health semantics, failure→action, log lines, DB policy, billing ops, incident handling; backup/recovery plan written but **no restore drill evidenced**; **no external uptime alerting** | `docs/runbook.md`, `docs/neon-backup-recovery.md` |

### 3.5 Dependency remediation

See `docs/dependency-security-remediation.md` → "Follow-up (2026-12-02)". Manifest change: `apps/web/package.json` `next ^15.5.28 → ^15.5.29` only; everything else is a lockfile refresh inside existing ranges (25 bumps, 1 added transitive, 0 removed). Web suite 421/421 and `dependency-security.test.ts` 3/3 on the new version; production build and `next start` exercised by the journey.

## 4. Deployment verification evidence

| Platform | Evidence | Verdict |
| --- | --- | --- |
| GitHub CI, `main` `f71fe97` | run 46978531605 `success` (test job success, report-job skipped) | ✓ |
| Vercel web, `main` `f71fe97` | GitHub status context `Vercel` = **SUCCESS**, "Deployment has completed", 2026-12-02T21:51:28Z | ✓ platform-reported |
| Vercel preview, PR #164 | recorded on the PR after the final push | see PR |
| Render API | **unverifiable from this sandbox** (Render reports nothing to GitHub; no dashboard access). Last independently verified live commit: `3881bed` (Nov 15). `0bc8c7b`/`f71fe97` deploys are therefore **unverified** | ✗ owner action |
| Production health `/api/health/ready` | never probed — blocked by the standing guardrail (no production access) | ✗ owner action |
| Neon usage / backups | owner-reported allowance reset; not independently read; no restore drill | ✗ owner action |

## 5. Completed milestones and PR links

- PR #162 — Days 1–2 engineering pass → merged `0bc8c7b`.
- PR #163 — Days 3–4 production-readiness (pool fix, runbook) → merged `f71fe97` (after independent review + 3 doc corrections).
- **PR #164 — this pass** (atomic password change, e2e harness, audit → 0, docs): https://github.com/shadrachampah123/veltrixeye/pull/164

## 6. Remaining human approvals and external dependencies

1. **Merge authorization for PR #164** (after its CI is green on the final head). Note: merging `main` triggers the platforms' auto-deploys — Vercel production (web) and, if enabled, Render (API). That *is* the production deployment path; it is the owner's decision.
2. **Render verification** — Render → API → Events: live SHA, status `live`, no `Timed Out`; `Manual Deploy → Deploy latest commit` if behind.
3. **Production read-only probe** (owner, from any machine): `GET https://<api-host>/api/health/ready` → `200 {applied:40, expected:40, pending:[], checksumsMatch:true}`; `GET /api/health` → recent `workers.*.lastSuccessAt`; web smoke on a Free account (runbook §1 rows 4–7).
4. **Neon** — Usage (transfer/compute within allowance) and **a restore drill** (`neon-backup-recovery.md` Phases 1–3); until then RPO is unknown.
5. **External uptime alerting** on `/api/health/ready`.
6. **Legal approval** of customer-facing terms/privacy/cookies/risk copy (currently draft) — a launch blocker for a commercial product.
7. **Billing go-live** (all owner-gated, none started): Paystack **test** config → sandbox plan provisioning → DBA roles (two named logins) → identity allowlist + pinned SHA → two-person FX approval → **then** a separate decision on live mode. **Live billing is not authorized.**
8. **MT5/Exness bridge + secret manager** validation on demo infrastructure (deferred external work).

## 7. Unresolved issues (prioritized)

| # | Severity | Issue | Why it is open |
| --- | --- | --- | --- |
| 1 | High (operational) | Render live SHA and production health unverified since Nov 15 (`3881bed`) | no Render/production access from the sandbox; owner action |
| 2 | High (operational) | No backup **restore** drill ever evidenced | owner action with Neon |
| 3 | Medium (operational) | No external uptime alerting | owner action |
| 4 | Medium (release) | Legal copy is draft | external legal review |
| 5 | Medium (reliability) | Nov 10 Render handover timeout unexplained | needs sanitized Render logs on recurrence; **not** attributed to the pool fix |
| 6 | Low | Web pages are client-gated (`RequireAuth` → `/login`); signed-out request answers 200 with an empty shell — no data exposure, but a server-side redirect would be tidier | hygiene; not a defect |
| 7 | Low | Unreachable `1M` branch in the scanner's `normalizeTimeframe` | harmless; housekeeping |
| 8 | Low | ~~e2e journey is not yet a CI job~~ — **stale (corrected 2026-12-09):** `.github/workflows/ci.yml` runs the real-process E2E journey as a dedicated `e2e` job (ubuntu-24.04, embedded PostgreSQL, real-process journey; `npm run -s e2e`) on every push to `main`/`ci/**`/`arena/**` and on PRs — CI runs `48177215715`, `48252502225` and `48415354594` all show it green | closed as an issue; remaining action is owner branch-protection: make the `e2e` check **required** (see [operations-scheduling.md](./operations-scheduling.md) §5) |
| 9 | Info | `SessionService.revokeAllForUser` is no longer called by production code (kept; used by tests) | harmless |
| 10 | Info | On synthetic data the paper simulator's risk gate refused (R:R < 2) | correct behaviour; fill mechanics covered by the paper-execution suite |

## 8. Verdict

**Engineering: READY FOR HUMAN RELEASE APPROVAL — the software release candidate (PR #164) has no known release-blocking defect; every gate is green on its tree and the user journey, security controls and the trading boundary were verified on the real process.**

**Launch: BLOCKED BY EXTERNAL REQUIREMENTS** — items 1–6 of §6 (Render/production verification, restore drill, uptime alerting, legal approval) and the owner-gated billing path cannot be closed from the repository. Merge authorization is the owner's; merging deploys to production via the platforms' normal path.

## 8A. Reconciliation addendum — 2026-12-09

| Item | State as of 2026-12-09 |
| --- | --- |
| `main` SHA | `21e1c7efede861aea03742c2f48236e1c0f0714e` (PR #189 merge) |
| CI (run `48415354594`) | `test` success · `e2e` success · `report test failure` skipped (not needed) |
| Vercel (web) | `success` on `6cf687c` / `a26a440` / `21e1c7e` — platform-reported |
| Render (API) | **unverified** — no signal to GitHub; no dashboard access; owner gate |
| Production probes | **not authorized / not run** (C2/C3/C7 OPEN) |
| Controlled fire/restore (owner, 2026-12-09) | delivery evidenced on the API path (Resend HTTP 200; email received; rendered `[INFO][DOWN]` pre-#188); RESTORE re-posted a failing `website` check (`suppressed`, `resolved=[]`); `website` admin alert still `firing`, `consecutive_failures = 2`; recovery NOT yet observed |
| Post-#188 API delivery | **not observed** (no authorized controlled fire since the fix; Render unverified) |
| Post-#189 scheduled monitoring runs | **not observed** — reliability NOT proven; see [operations-scheduling.md](./operations-scheduling.md) |
| Tests / typecheck / lint / build / audit / E2E at this tree | 4,552 tests / 0 fail (all 11 workspaces) · typecheck 0 · lint 0 · build 0 · `npm audit` 0 (full + `--omit=dev`) · E2E 127/0 |
| Gates flipped EVIDENCED by the reconciliation | F1, F2a (API path), E3, H1 only — everything else OPEN, incl. legal, Paystack live-mode, Twelve Data licensing, restore drill, owner approvals |

Full detail: [milestones.md](./milestones.md) "Production release
reconciliation — 2026-12-09" and [launch-evidence.md](./launch-evidence.md).

## 9. Verification record for this branch

- Tree reviewed: all changed files; `git diff --check` clean; secret scan of the cumulative diff: 0 hits.
- Gates: §2 (run on `5f229bc`; the documentation commit on top changes no code).
- Journey: final run `143 / 0`, logs in `.test/e2e-journey/` (gitignored); results JSON alongside.
- PR #164 CI on the final head: see the PR.
