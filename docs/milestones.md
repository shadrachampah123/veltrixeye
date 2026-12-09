# Milestone Boundaries

## Batch C — commercial-readiness baseline (2026-12-08)

Batch A (#183), Batch B (#184) and the monitoring fix (#185) are merged.
`main` tip at that checkpoint: **`e38ce31`**; CI run `48077756874`
**success** (2026-12-08). Since then #187, #188 and #189 merged; see
[Production release reconciliation — 2026-12-09](#production-release-reconciliation--2026-12-09)
for the current `main` SHA and CI. Supersedes nothing below; it records
where the state actually moved.

- **Backups:** the 2026-12-08 02:00 tick was delivered late — run `48063757078`,
  2026-12-08T12:50:20Z, **success**, all steps green including the isolated-PG
  recovery rehearsal. GitHub `schedule:` delivered 12-05/06/07 at 10:15/09:56/10:59;
  nothing arrived before 12:50 on 12-08 and probes reported `backup_schedule=missed`
  from 12:00 UTC (run `48007399487`, 07:03, unconfigured delivery → exit 1).
  #185 (600-minute grace; failing checks never silently green; dedupe only on
  confirmed delivery) contains the fix; it creates no backups. The 12-08 tick
  self-resolved at 12:50. **Production Neon restore drill remains NEVER evidenced;
  the 24 h RPO remains proposed and unratified.**
- **Production:** still **BLOCKED / not revalidated** since the 2026-11-14 Neon
  exhaustion alert. `/api/health`, `/api/health/ready` and schema status have not
  been observed; Render live SHA unverified since `3881bed` (2026-11-15). No
  production probes have been authorized or run in this period.
- **Legal:** all customer-facing legal copy remains `DRAFT-2026-12-07.1`;
  no counsel sign-off exists for Terms, Privacy or risk copy; legacy (pre-0043)
  re-consent is not built; account export/deletion endpoints do not exist.
- **Billing:** sandbox only; activation is the out-of-band operator CLI;
  `PAYSTACK_MODE=live` is not set and live billing is **not authorized**.
  Batch B (cancellation, expiry, verified receipts) is verified locally and in
  CI, **unverified in production**.
- **Monitoring/support:** Resend sender verification, support mailbox,
  `MONITORING_REPORT_TOKEN` / `ADMIN_ALERT_*` delivery, and an independent
  dead-man's switch for Monitoring are **all unevidenced/unconfigured** —
  three red probes on 12-06/07/08 produced no delivered alert.
  See [support-and-operations.md](./support-and-operations.md).
- **Launch readiness:** not established. The evidence gate is
  [launch-evidence.md](./launch-evidence.md); until every gate is evidenced the
  only supportable verdict is *not commercially ready*. Nothing here or there
  authorizes a production operation, a deploy, a merge or a launch.

## Engineering checkpoint (2026-12-02) — Days 5–7 release-readiness pass, PR #164 on `main` @ `f71fe97`

Final completion phase. Full evidence, the definitive milestone checklist and
the prioritized open list are in
[`day-5-7-release-readiness.md`](./day-5-7-release-readiness.md). **PR #163
was merged by the owner as `f71fe97`** after an independent review (approve with
three documentation corrections). Evidence categories stay separate; nothing
here authorizes a production operation or a merge.

- **Release candidate:** PR #164 (branch `arena/7419f765-veltrixeye`), code and
  tests in commit `5f229bc`; **not merged — owner authorization required**
  (merging `main` is the platforms' production deployment path).
- **Defect fixed in #164:** the password-change route replaced the hash and
  revoked sessions in two statements; a crash between them left other devices
  signed in. Now one transaction (`UserService.replacePasswordAndRevokeSessions`),
  6 regression tests, journey-pinned. Closes the second Days 1–2 follow-up; the
  `1M` dead branch remains harmless housekeeping.
- **End-to-end QA on the REAL process:** `scripts/qa/e2e-journey.mjs` boots
  `server.ts` (probe → 40 migrations → listen → workers) against an embedded
  PostgreSQL and an offline deterministic Twelve-Data-shaped stub and drives
  the whole user journey over real HTTP with real cookies; `WITH_WEB=1` adds
  the production web build. **143 / 0.** Covers auth/sessions/multi-device
  revocation, rate limits, strategy ownership, ingestion (backfill +
  fetch-through, unknown instrument 404, nothing fabricated), evaluation and
  detection across 1d/1h/15m, setup → score → alert → lifecycle, notifications,
  billing fail-closed without a provider, entitlement gating, execution
  boundary (automation 403, live profile 403, broker orders empty), and
  database outage → recovery without restarting the API.
- **Dependencies:** `npm audit` **0 / 0** (full and `--omit=dev`) after
  `next ^15.5.29` (3 moderate, unreachable here) and a non-force dev-tree
  refresh (`cross-spawn` critical closed). The earlier "no high/critical"
  statement in `dependency-security-remediation.md` was stale and is corrected.
- **Gates on `5f229bc`:** typecheck 0 · lint 0 · build 0 · tests **3,980 / 0**.
- **Deployment (platform-reported, not a health check):** `main` `f71fe97` —
  CI success; Vercel **SUCCESS** at 21:51Z. **Render unverified** (last
  verified `3881bed`, Nov 15). Production `/api/health/ready` never probed.
- **Security review:** argon2id; hashed opaque session tokens; HttpOnly /
  SameSite=Strict / Secure-in-prod cookies; pinned trusted proxies; every
  route schema-validated; no SQL interpolation of user input; cross-user
  access → 404; internal routes token-gated; no secrets in the repository;
  web tier proxies `/api/*` server-side with no browser-exposed variables.
- **Trading safety unchanged and re-verified on the real process:**
  automation OFF (enable → 403), only `DisabledMT5Transport`, live profile
  refused, paper-only, Gold v8 paused; 0 files under `execution/`/migrations.
- **Verdict:** engineering **ready for human release approval**; launch
  **blocked by external requirements** — Render/production verification,
  restore drill, uptime alerting, legal copy approval, owner-gated billing.
  Live billing remains **not authorized**.

## Engineering checkpoint (2026-12-02) — Days 3–4 production-readiness pass on `main` @ `0bc8c7b`

This checkpoint records the Days 3–4 pass carried in **PR #163** (branch
`arena/d035651e-veltrixeye`, based on `main` `0bc8c7b`, the PR #162 merge —
which received an independent **APPROVE** with three minor corrections applied
before merge). Full evidence, control-by-control tables and exact owner
actions are in [`day-3-4-production-readiness.md`](./day-3-4-production-readiness.md)
and the new operational [`runbook.md`](./runbook.md). Evidence categories are
kept separate; nothing here authorizes a production operation.

- **PR #162 — Days 1–2 engineering pass: MERGED** as `0bc8c7b` (merge
  commit; per-fix commits preserved). CI on `main` `0bc8c7b`: success.
- **Deployed (platform-reported):** Vercel's GitHub status context on
  `0bc8c7b` reads *Deployment has completed* (success) at
  2026-12-02T19:21Z — deployment alignment only, not a health check.
  **Render: unverified** — Render reports nothing to GitHub and this pass had
  no Render access; the last verified live commit remains `3881bed`
  (November 15). Owner action: read Render → Events.
- **Database (verified locally, embedded PostgreSQL):** migrations
  `0001…0040` contiguous, no duplicate prefixes, every file transaction-safe
  under the runner's per-file transaction (no `CONCURRENTLY`, no top-level
  `BEGIN/COMMIT`); runner keeps its bounded advisory lock (60 s), per-file
  transaction with the `schema_migrations` insert, rollback, SHA-256 drift
  refusal and lock-wait reporting; hot-path indexes present. Production
  `applied = expected = 40` remains **unverified** (no production probe).
- **Defect fixed in #163 (not deployed):** `createPool()` had no listener for
  the Pool `'error'` event, which `node-postgres` emits for an idle client the
  server or network drops and documents as must-handle — without it the event
  is an uncaught exception and the API process exits. Routine on Neon/poolers.
  Fix: listener (sanitized one-line default), bounded 10 s connection
  acquisition, TCP keepalive. Reproduced: the embedded-PostgreSQL test fails
  with `failureType: 'uncaughtException'` when the listener is removed. The
  November 10 Render handover timeout remains unresolved and is **not**
  attributed to this.
- **Neon transfer allowance:** still **owner-reported** as reset; this pass
  had no Neon access (egress blocked, no credential). Owner action: Neon →
  Usage.
- **Billing (audited, 1,165 tests / 0 fail across core, api, paystack):**
  signature over raw body (constant-time), receiver order (404 without
  provider → rate limit → IP allowlist → signature → one ledger row → 500 so
  the provider retries), server-side `transaction/verify` before any grant,
  amount/currency/plan reconciliation, deterministic idempotency keys, live
  mode guard, externally pinned **empty** identity allowlist (file SHA pinned
  in code and matching), authenticated-approval identity, separation of duties
  in app and schema, append-only approvals (UPDATE/DELETE/TRUNCATE refused),
  exact-rate fingerprint binding, one-hour expiry, single-use under
  concurrency, DBA role script that grants nothing until run. **Externally
  unstarted:** Paystack test configuration, sandbox plan provisioning, DBA
  roles, allowlist entries, FX approval/publication, live mode (not
  authorized). Exact steps: `runbook.md` §7.
- **Observability:** health endpoints, secret-free structured logs and
  in-process worker liveness are in place; **external uptime alerting is not
  evidenced** (owner action); an operational **runbook did not exist and was
  added** (`docs/runbook.md`).
- **Trading safety unchanged and verified by construction:**
  `users.automation_enabled` defaults to false; the composition fence, gates
  and kill switch refuse; the only MT5 transport ever constructed is
  `DisabledMT5Transport` (submit throws `unavailable`); paper-only; Gold v8
  paused.
- **Blockers to "deployed and verified":** (1) Render live SHA, (2)
  production `/api/health/ready` = `40/40`, `pending []`, `checksumsMatch
  true`, (3) Neon usage read, (4) deployed-web smoke on a Free account.
  **Then** merge #163 and redeploy so the pool fix is live.

## Engineering checkpoint (2026-12-02) — Days 1–2 pass on `main` @ `c4feaf9`

This checkpoint records the Days 1–2 engineering pass carried in **PR #162**
(branch `arena/563f594b-veltrixeye`, based on `main`
`c4feaf959e5656ca9e8084409d593e520e850111`, the PR #161 merge). It is a
repository-and-local-test record. It does not authorize production operations
and makes no production claim. Evidence categories are kept separate below.

### What was audited (read-only, at `c4feaf9`)

Default-branch tip, the 392-commit history, open PRs and their CI state,
`README.md`, this roadmap, `docs/security.md`, `docs/scanner.md`,
`docs/billing.md`, `docs/deployment.md`, the CI workflow, and the code paths
the brief named: API validation / authorization / session security / rate
limits / migrations / error handling / audit logging; scanner correctness,
timeframe handling, ingestion, evaluation and failure recovery; dashboard and
strategy-editor loading/error states; billing checkout idempotency,
amount/currency and entitlement consistency. Findings that were **already
sound** and are recorded as verified-not-changed: every non-public route is
session-, worker-token- or signature-guarded (no unguarded tenant route
found); URL ids are parameterized and masked 404s; the migration runner keeps
its advisory lock, per-file transaction and checksum-drift refusal; the
central error handler never logs a raw error; the billing checkout's
pricing-lock/snapshot/epoch race handling is atomic and fail-closed. The
defects found and fixed are listed next; nothing else was refactored.

### Implemented and locally tested in PR #162 (not deployed, not externally verified)

1. **Strategy editor — HTTP errors were parsed as vocabulary (web).** Raw
   `fetch(...).json()` with no `res.ok` check: a 401/5xx resolved the error
   body as `meta`, so the first render threw a `TypeError` (blank page) and
   the "Failed to load strategy vocabulary." state was unreachable. Both reads
   now go through the shared API client (`lib/strategy-form-data.ts`).
2. **Dashboard — a Free account lost its billing panel (web).** The two
   optional reads were combined with `Promise.all`; `GET /api/scanner/health`
   answers **403 for every Free account**, so the successful billing read was
   discarded and both optional panels showed a perpetual "Loading…". Each read
   now settles on its own (`scannerUnavailable: 'forbidden' | 'error'`,
   `billingUnavailable`), and the widgets render settled states.
3. **Scanner — dead cursor read (core).** `scanPairCore` read the cursor
   before fetching candles and discarded it; one wasted query per
   strategy × instrument pair per sweep. Removed.
4. **Scanner — the long role timeframes were unusable (contracts + core).**
   (a) `normalizeTimeframe('1M')` returned `'1m'`: a monthly role was scanned
   on 1-minute candles. (b) The fixed 500-candle role window exceeds the
   1825-day retention window for `1w` and `1M`, so ingestion refused every
   range and every pair failed every sweep. (c) The `1d`/`3d`/`1w`/`1M`
   staleness thresholds were below two periods while age is measured from the
   candle's open, so a just-closed daily bar was stale for half of every day.
   Fixed in `packages/contracts/src/timeframes.ts`,
   `packages/contracts/src/scanner.ts` and `packages/core/src/scanner/service.ts`
   (`scannerRoleWindowCandles`); `docs/scanner.md` and `docs/timeframes.md`
   updated. The intraday staleness table is untouched.

### Verification record (local, embedded PostgreSQL, synthetic fixtures)

| Gate | Baseline `c4feaf9` | PR #162 head |
| --- | --- | --- |
| `npm run typecheck` (8 projects) | exit 0 | exit 0 |
| `npm run lint` | exit 0 | exit 0 |
| `npm test` | 3,919 pass / 0 fail | **3,948 pass / 0 fail** (+29) |
| `npm run build` (API + web) | exit 0 | exit 0 (22/22 pages) |

Per workspace at PR #162 head: contracts 381 · core 2,151 ·
provider-twelve-data 36 · provider-paystack 190 · provider-bank-of-ghana 30 ·
api 579 · web 418 · diagnostics 163. Every new regression test was run with
its fix reverted and fails as intended. `git diff --check` clean; no secret,
generated file or unrelated edit in the diff (15 files, 4 code/test commits).

### PR hygiene applied

- **PR #150 — CLOSED as superseded** by merged #151 (which replaced its
  comment-marker sandbox identity trust with the pinned identity allowlist,
  DB roles and migration 0040). It was `CONFLICTING`; nothing in it is
  unreconciled; its branch `arena/b14ddeba-veltrixeye` is preserved. Reason
  recorded on the PR.
- **PR #104 — CLOSED as superseded** by merged #144 (which remediates its
  review findings, rebuilds on `main` and is tested in CI). It was
  `CONFLICTING` and its own description said "not approved for merge"; its
  branch `arena/33fb2786-veltrixeye` is preserved. Gold v8 remains **paused**.
  Reason recorded on the PR.
- **Open PRs after this pass: none** other than #162.

### Status categories after this checkpoint

- **Implemented and tested locally:** the four fixes above; all prior
  milestones (M1–M9.2, M10.0 / Gate 9 / B1 / B2, billing sandbox foundation
  through Step 9b-R1 and the November security remediation) as recorded
  below.
- **Deployed:** production still runs the commits recorded in the November 14–15
  evidence below (`9b1de75` / `3881bed` era). **Nothing from PR #162 is
  deployed**, and no deployment is requested by this checkpoint.
- **Externally verified:** nothing new. No production database, health
  endpoint, Render/Vercel deployment, Paystack operation or provider call was
  performed or observed for this checkpoint.
- **Owner-reported, not independently verified:** the Neon free-tier monthly
  network-transfer allowance has reset. The roadmap previously recorded
  production verification as BLOCKED on that allowance; the technical
  blocker is reported cleared, but the **owner-authorization** condition on
  any production read-only check is unchanged and no such check was made.

### Remaining gaps and the Phase 2 handoff

Phase 2 (production-readiness verification and release preparation) must:

1. **Merge #162 only after** CI is green on its final head and the review
   notes in its description (the `1d/3d/1w/1M` staleness-threshold reading;
   the `assetClass` cast) are independently confirmed.
2. **Production read-only verification, owner-authorized and bounded:**
   `GET /api/health/ready` (expects `applied = expected = 40`, `pending []`,
   `checksumsMatch true`), one Render deployment record check, and — only if
   the owner explicitly authorizes a database session — a read-only
   `schema_migrations` count. Record results as a new evidence category;
   until then production state is "last observed November 14–15".
3. **Deploy the merged head** through the normal Render (API) and Vercel
   (web) paths; preserve build/start logs for any recurrence of the November
   10 handover timeout, which remains an open reliability investigation.
4. **Billing operational steps remain owner-gated and unstarted:** the PR #151
   database identity allowlist ships empty and the DBA roles are
   unprovisioned; no FX publication, sandbox plan provisioning or live
   credentials exist. Nothing in this pass changes that.
5. **Known minor follow-ups (not defects, not blocking):** the core scanner
   wrapper `normalizeTimeframe` still carries an unreachable `1M` special
   case at its tail (the contract now handles it first) — harmless, can be
   tidied in a later housekeeping PR; the password-change route updates the
   hash and rotates sessions outside one transaction (tiny window, DB-only,
   unchanged since M1).
6. **Unchanged by this pass:** automation OFF for every plan, live/broker
   execution impossible by construction, Gold v8 paused, Starter not sold,
   legal copy still draft, AI Strategy Builder still last.

## Current roadmap and release-status reconciliation (2026-11-15)

This is the canonical roadmap/status record. Implemented code, merged PRs,
successful deployments, production health, and release approval are distinct
evidence categories. This checkpoint is based on the current `main` tip
`3881bedfed3e8847f9e7ab2c8904ad0d5856fd10` (PR #160 merge; follows PR #159 and
includes the reconciled November 14–15 deployment status), GitHub PR
metadata, Render deployment records, and the owner's Vercel dashboard
screenshot. It is a read-only reconciliation; it does not authorize production
operations. No overall completion percentage is stated because the roadmap
mixes delivered milestones, external validations, deferred product decisions,
and blocking gates without a stable denominator.

### Current repository and PR status

- **Latest main:** `3881bedfed3e8847f9e7ab2c8904ad0d5856fd10`, verified from
  GitHub's `main` branch record. It is the merge commit for PR #160, which
  corrects the stale Paystack `describe()` event contract in
  `packages/providers/paystack/src/provider.ts` and advances the checkpoint
  after PR #159.
- **PR #160 — Paystack `describe()` event-contract correction: MERGED.**
  Paystack adapter metadata-contract correction and regression tests. Updated
  `describe()` to report event normalization accurately. No payment
  confirmation, entitlement activation, execution-granting or webhook-processing
  behaviour changed. The adapter's `describe()` no longer reports
  the stale `events.receiver: 'none'` / `events.signatureVerification: 'none'`
  (which wrongly implied no webhook handling existed); it now reports the
  adapter's real event-normalization contract (`events.normalizer:
  'implemented'`), with `confirmsPayment`/`grantsExecution` still pinned
  `false`. The platform webhook receiver (core `BillingWebhookReceiver` +
  `/api/billing/webhook`) was already fully wired through `buildApp()` →
  `billingRoutes()` → `registerBillingWebhookRoutes()`, so no webhook repair
  was necessary. No payment-confirmation, entitlement-activation, execution-granting or webhook-processing behaviour, environment or secret change.
- **PR #159 — startup timing, bounded DB waits, and migration-lock reporting:
  MERGED.** Adds a configurable overall database startup timeout
  (`DATABASE_STARTUP_TIMEOUT_MS`, default 60 s) with per-probe/retry clamping
  to the overall deadline, and migration-lock timing reporting. No billing,
  execution or production-configuration change.
- **PR #158 — optional CA certificate support for the database pool SSL
  config: MERGED.** Adds an optional `ca` to the PostgreSQL pool config. No
  billing, execution or production-configuration change.
- **PR #157 — roadmap checkpoint advance after PR #156: MERGED.**
  Documentation-only checkpoint advancement. No application code or production
  operation.
- **PR #156 — November 14 deployment-status reconciliation: MERGED.**
  Documentation-only update to `docs/deployment.md` and `docs/milestones.md`;
  no application code or production operation.
- **PR #155 — post-PR #154 roadmap checkpoint advancement: MERGED.**
  Documentation-only update to the canonical main SHA and the PR #154 merge
  relationship; no application code or production operation.
- **PR #153 — production infrastructure audit documentation: MERGED.**
  The documentation-only change records the November 14 Render/Vercel
  deployment evidence, the unresolved November 10 Render timeout, startup
  migration coupling, and the PostgreSQL SSL compatibility warning.
- **PR #151 — consolidated billing security remediation: MERGED.**
  It supersedes PR #150. The merged implementation adds a fail-closed,
  externally pinned database identity allowlist; authenticated PostgreSQL
  approval identity and separation of duties; append-only approval evidence;
  exact-rate fingerprint binding; one-hour expiry and single-use approval;
  and a live-target guard. The allowlist is empty by default and the DBA role
  provisioning script has not been run. **Do not merge PR #150**; it remains
  open as a historical/audit record and must not be treated as an active
  implementation branch.
- **PR #152 — dashboard detail-fetch optimization: MERGED.**
  Dashboard strategy detail is fetched only for the three displayed cards.
  The owner's November 14 browser screenshot showed the dashboard rendering
  and its three strategy-detail requests returning 200 at that time; this is
  a historical visual/network smoke check, not a current production health
  guarantee.
- **PR #134 — notification worker lease fencing: MERGED.**
  The implementation is on main. Delivery remains at-least-once; a provider
  acceptance followed by a lost response/lease can still lead to a duplicate.
  Production inbox delivery and exactly-once delivery are not established.
- **PR #150 — billing Step 4 sandbox audit remediation: OPEN, Draft,
  superseded by #151.** Preserve for history; do not merge it.
- **PR #104 — Gold v8 read-only diagnostic safety fixes: OPEN, Draft,
  explicitly not approved for merge.** Gold v8 remains paused; this PR is not
  authorization to resume, execute, or amend that investigation.

### Production deployment and verification status

- **Render API:** latest observed live deployment
  `dep-dbs8nc15efls73efnrrg` runs commit
  `9b1de75a5e8f83c9e43beae969fc410e5e602826` (PR #151 merge) and completed
  at `2026-11-14T16:27:17.558055Z`.
- **Vercel web:** the owner's November 14 dashboard screenshot shows the same
  short commit `9b1de75` as Production / Ready. It also shows PR #152 merge
  `bdab81a` as Production / Ready and visible Preview deployments as Ready.
  The Vercel evidence is owner-provided screenshot evidence, not direct
  connector inspection.
- **Cross-platform alignment:** Render and Vercel showed the same latest
  production commit `9b1de75`. This confirms deployment alignment only;
  it does not establish general application health, end-to-end correctness,
  billing readiness, or current database health.
- **Production migration side effect:** the Render startup logs for the
  November 14 PR #151 deployment reported that migration
  `0040_billing_fx_source_approvals.sql` was applied automatically during
  API startup. This was a deployment-startup action, not a manual migration
  command issued during the documentation audit. Do not rerun it or query
  production to re-verify it as part of this roadmap task.
- **Historical Render timeout:** the November 10 deployment for commit
  `8ec2fe978f49e57cb74c7748f6e566b7f94af0f4` built successfully but ended
  `update_failed` after Render logged `Timed Out`. Readiness returned 200
  before the timeout and a replacement process subsequently started. The
  available logs do not establish the exact cause. Keep this as an unresolved
  historical handover/readiness investigation; the successful November 14
  deployment does not prove the cause is fixed.
- **Production verification remains BLOCKED.** Do not use the production
  `DATABASE_URL`, run schema/migration-status queries, call production
  `/api/health` or `/api/health/ready`, or claim current worker/retention
  health until Neon access is restored and the owner explicitly authorizes a
  bounded read-only check. Deployment records and local tests are not
  production health evidence.

### Neon resource constraint and development mode

- **Public network transfer: EXHAUSTED (owner-provided Neon alert,
  2026-11-14).** Neon reported 100% of the monthly 5 GB public network
  transfer allowance used and warned that application connections and
  database operations may fail until reset or plan change.
- **Compute:** a prior October report recorded Free compute usage above the
  monthly allowance. The current remaining compute balance was not remeasured.
- **Operating mode:** local-first development only. Use local embedded
  PostgreSQL for tests and development. Avoid production Neon queries,
  health probes, migration checks, database writes, and repeated Render
  requests that depend on Neon. Do not upgrade the Neon plan or migrate
  providers without explicit owner approval.
- This transfer exhaustion is separate from database storage capacity. It
  should not be described as proof that the database has been deleted or that
  every possible connection is already failing; it means the provider warns
  that application connections/operations may fail until allowance reset or
  plan change.

### Current delivery and release gates

- **Merged, repository/CI verified:** M1–M9.2 and M10.0/Gate 9/B1/B2 are
  implemented on main, along with the merged billing sandbox/test foundation,
  read-only portal/payment records, notification lease fencing, dashboard
  optimization, and the November 14 billing security remediation. This is
  repository/test evidence, not proof every feature is production-verified.
- **Billing / Paystack:** sandbox/test scope only. PR #151 is merged, but its
  database identity allowlist ships empty by default and required DBA roles
  and ownership separation remain unprovisioned. Migration 0040 was observed
  applying at API startup during the November 14 deployment. No FX rate
  publication, sandbox plan provisioning, production Paystack credentials,
  or live billing go-live is evidenced or authorized by this checkpoint.
  PR #150 is superseded; do not merge both.
- **FX:** no authoritative FX rate publication is evidenced here. Publication
  and dependent plan provisioning remain deliberate operator actions behind
  their separate approvals; do not run them as part of local development.
- **Execution safety:** automation remains OFF; live execution remains
  unavailable/impossible by the enforced boundary. Trading remains paper-only.
  Gold v8 remains PAUSED. No broker orders, live/demo connectivity, or Gold v8
  work is authorized by this roadmap.
- **Legal / commercial:** customer-facing legal/risk copy remains draft and
  awaits legal approval. Customer-facing cancellation remains deferred under
  C-1. Starter is not sold. Production billing credentials, provider
  provisioning, FX publication, and unapproved pricing/plan changes remain
  gated. Do not represent the product as legally or commercially launch-ready.
- **External execution transport:** a validated MT5/Exness bridge and approved
  external secret manager remain absent. The transport foundation does not
  establish broker connectivity or live execution.
- **AI / ChatGPT Strategy Builder:** remains a final roadmap feature, after
  operational safety, production validation, legal, commercial, and release
  readiness gates. It is not implemented or approved to displace them.

### Next work sequence — local-first, no production Neon dependency

1. **Reconcile stale roadmap sections and PR references** as part of this
   documentation change; keep the historical milestone descriptions below
   intact unless an individual claim is independently revalidated.
2. **Choose the next implementation slice only after a local repository audit**
   identifies a bounded defect or feature that can be implemented and tested
   without production Neon, live provider credentials, FX publication,
   billing provisioning, or broker connectivity.
3. Use local embedded PostgreSQL and synthetic fixtures for relevant tests.
   Record exact commands, test totals, and commit SHA; do not treat these as
   production evidence.
4. Have Arena independently review the exact PR head. Keep the PR Draft until
   its review and CI evidence are complete; obtain explicit owner authorization
   before merge.
5. Keep deployment and production verification separate. Do not trigger or
   request a production deployment/health probe while Neon transfer is
   exhausted unless the owner explicitly authorizes a plan and safe procedure.

### Guardrails

No production Neon query, health probe, migration command, FX publication,
Paystack operation, DBA role provisioning, secret/configuration edit, or
deployment is authorized by this roadmap reconciliation. Billing operations
remain out of scope for the next local-first implementation selection.
Gold v8 remains paused, paper-only, and automation OFF.


### PR #121 / Vercel Preview status

PR #121's original head was
`e0ce6473b0e00324b30dc3279503e95e8b999f48`. GitHub's Vercel status for that SHA
said “Canceled by Ignored Build Step”; there is no Preview deployment record for
that SHA. The owner reported Root Directory `apps/web` and disabling/saving the
project root-directory-change skip filter. The replacement PR #125 carried
forward #121's documentation-only policy, reconciled this roadmap, and produced
a successful Preview on final PR head
`78088b96c0ae2e25bc0ca5997a104b8936a46575`: GitHub deployment 7142752223,
environment `Preview`, status `success`, URL
`https://veltrixeye-mcdomur37-shadrachampah123s-projects.vercel.app`. The
reported filter change plus earlier “Canceled by Ignored Build Step” statuses
and subsequent completed Preview supports the root-directory skip filter as
the blocker; the exact setting-change timestamp remains unverified because the
Vercel activity log was not accessible. The Production Override was left
untouched. A read-only health probe was blocked by Vercel deployment protection;
the dashboard's literal “Ready” label and Preview `API_INTERNAL_BASE` presence
were not independently observed. PR #125 passed CI and was merged as
`a931167ed6bf43ce4b3fd7809a3298431db20ccb`; PR #121 was closed as superseded,
not merged. Post-merge CI passed; GitHub recorded Vercel deployment 7142851056
for the merge SHA as `Production` / `Deployment has completed`. No Production
health probe was performed. `apps/web/vercel.json` specifies framework/build
wiring but cannot prove live dashboard or environment-variable values.

### Paused investigation and preserved evidence

Gold Break & Retest v8 remains **PAUSED**. Preserve its existing evidence and
versions as-is; do not run, resume, amend, or reopen that investigation here.
Open PRs #103/#104 concern the read-only diagnostic and are not authorization to
resume the paused work. Automation stays OFF and execution stays paper-only.

### Remaining validation sequence (gates, not completion claims)

1. **Notification worker lease-fencing implementation — merged via PR #134.**
   The independent review and merge gate are complete. The implementation
   addresses active-job lease expiry with per-job claims, renewal and owner
   fencing. SMTP acceptance/inbox delivery and duplicate prevention after an
   external provider side effect remain separate, unverified evidence gates;
   delivery is at-least-once, not exactly-once.
2. **BLOCKED — Render deployment diagnosis.** GitHub reports main deployment
   `7146335883` for `a5a36fd4e9df53056e991311d1ccbbfbf91ddd22` as failed,
   without a cause in the deployment record. The later read-only deployment
   evidence recorded in [deployment.md](./deployment.md) (including the
   owner-provided Render dashboard snapshot) was not revalidated by this
   reconciliation. An authorized owner must provide sanitized Render
   build/deploy logs for the failed and current deployments before any
   deployment remediation; no Render setting, environment variable, deployment
   or database may be changed to clear this block.
3. **BLOCKED — production verification:** after compute is restored and an
   authorized owner permits a read-only check, verify the current production
   schema/health and operational monitoring without changing production
   configuration. Until then, keep all production database/health checks
   blocked; keep billing sandbox and FX publication behind their explicit owner
   approvals. No such check was performed for this checkpoint.
4. Close legal approval, commercial policy, retention/monitoring, CI reliability
   and release-readiness gaps with evidence. Billing Step 9b-R1 is delivered as
   a local, read-only verified-payment view; C-1 cancellation remains deferred.
5. Consider the AI/ChatGPT Strategy Builder only after the preceding gates.

This repository currently contains **Milestones M1 + M2 + M3 + M4 + M5,
M6 Phases 1–4, M7.1, M7.2, M7.3, M7.4, M7.5, M8.1, M8.2, M8.3, M8.4, M8.5,
M8.6, M8.7, M9.1, M9.2, the M10.0 / Gate 9 execution-transport program
(transport foundation, Gate 9 protocol + persistence, B1, B2), and billing's
sandbox/test payment flow plus read-only portal and verified-payment records.
Production billing and any change to prices or authority remain gated. The
boundaries below are deliberate and enforced: M1 shipped foundations and
contracts; M2 added real historical
market data; M3 added deterministic strategy evaluation; M4 added
deterministic setup detection and lifecycle management; M5 added
deterministic setup quality scoring; M6 Phases 1–3 add the backtest
engine/service and explicit setup alerts with a **stub-only** delivery
ledger; M6 Phase 4 adds the backtest and alert surfaces in the web app; M7.1
adds the core browser trading workflow (evaluate → detect → score →
transition → alert → acknowledge); M7.2 hardens the whole surface for
commercial readiness (reference-data protection, audit attribution,
credential-endpoint limiting, session hygiene). M8.3 adds an **internal,
deterministic paper execution simulator** — simulated fills and positions
only, no broker, no demo account, no live execution. Still, nothing that
schedules, streams, sends real notifications, or executes a real trade.

## M1 — delivered (Product Foundation & Architecture)

- **Monorepo & stack** — npm workspaces, TypeScript ESM, Fastify 5 API,
  Next.js 15 web shell, plain `pg`, zod, embedded Postgres for dev/test.
- **Database foundation** — 7 migrations with indexes, FKs, uniqueness and
  timestamps; idempotent, non-destructive, run at boot and in tests.
- **Auth foundation** — argon2id password hashing, server-side hashed
  sessions, owner-scoped authorization boundary, no user enumeration.
- **User/account model** with SaaS-tier readiness (`free`/`pro`/`premium`
  column) — **no billing**.
- **Strategy domain model** — User, Strategy, StrategyVersion,
  StrategyCondition, RuleGroup, Timeframe, MarketScope, SessionFilter,
  RiskConfiguration, FilterConfiguration.
- **Extensible condition registry** — 19 types, 4 classifications, code
  not DB-enum (additive, no fragile list).
- **Immutable, traceable versioning** — enforced at service + DB-trigger +
  append-only layers.
- **Multi-timeframe roles** — assigned, never hard-coded.
- **Provider abstraction** — interfaces + empty registry + normalized
  instrument model; **no provider implemented**.
- **Quality-score foundation** — 0–100 bands + `qualityGrade`; **no
  scoring logic**.
- **Setup-lifecycle foundation** — 8 states + append-only events/scores;
  **no scanner**.
- **Risk-config foundation** — min RR 1:2, SL/TP, min quality; **no engine**.
- **Security baseline** — helmet headers, rate limiting, audit log, strict
  input validation, same-origin web↔API.
- **UI shell** — auth, dashboard, strategy list/create/edit, settings.
- **Production deployment target for the API** — `Dockerfile` (multi-stage,
  non-root, pinned by the lockfile) plus a `render.yaml` Blueprint declaring
  the Docker web service, its health check and its environment; the production
  web app reaches the API through the same-origin `/api` rewrite configured by
  `API_INTERNAL_BASE`. Migrations apply at boot under a Postgres advisory
  lock (or explicitly via `npm run db:migrate`), and
  `GET /api/health/ready` reports database connectivity **and** migration /
  schema state. Runbook: [deployment.md](./deployment.md).
- **Documentation** — 11 topics (this directory).
- **Automated tests** — 77 passing (contracts 20, core 30, api 27) plus
  clean typecheck, lint and production build.

## M2 — delivered (Historical Market Data)

- **First real provider** — `packages/providers/twelve-data` implements
  `MarketDataProvider` (historical OHLCV; `realtime: false`), registered at
  boot when `TWELVE_DATA_API_KEY` is set. All 14 canonical timeframes served
  (native vendor intervals + deterministic resampling for 3m/12h/3d).
- **8-instrument universe** — EURUSD, GBPUSD, USDJPY, XAUUSD, BTCUSD, ETHUSD,
  AAPL, SPY with provider-symbol mappings. `index/SPX500` keeps its M1
  identifier but is **excluded from ingestion** (S&P index licensing).
- **Global shared candle store** — migration 0008 (`candles` + ingestion
  ledger `ingestion_runs`); idempotent upserts, CHECK-enforced OHLC
  invariants, provenance per row.
- **Fetch-through reads** — `GET /api/market-data/candles` fills missing
  head/tail from the provider, persists, then serves from the store.
- **Explicit manual backfill** — `POST /api/market-data/backfill` (bounded,
  audited). **No scheduler/cron.**
- **Retention policy** — 1m 30d, 5m 90d, 15m 180d, 1h 1y, daily 5y
  (neighbors interpolate); enforced on read, backfill, and write-prune.
- **Coverage ledger** — `GET /api/market-data/coverage` (counts +
  earliest/latest per instrument × timeframe).
- **Markets UI** — provider status, coverage grid, candle viewer (UTC),
  manual backfill card, vendor attribution. No raw-data export.
- **Licensing verified + recorded** — [provider-licensing.md](./provider-licensing.md):
  storage, Venture+-gated commercial display, and non-reverse-engineerable
  derived signals are permitted; redistribution is not (and not shipped).
- **Provider-agnostic failures** — 502/429/400/404 mapping with no vendor
  internals leaked; unkeyed deploys boot and answer 502 on market routes.
- **Docs + deployment** — [market-data.md](./market-data.md), environment and
  deployment runbooks extended, `Dockerfile`/`render.yaml` carry the provider
  (key as a platform secret).
- **Automated tests** — 167 passing (contracts 27, core 54, provider 33,
  api 43, web 10) plus clean typecheck, lint and production build.

## M3 — delivered (Deterministic Strategy Evaluation)

- **Evaluation contracts** — `packages/contracts/src/evaluation.ts`: the
  evaluation request, per-condition/per-group/per-direction/per-instrument
  result DTOs, the deterministic `engineVersion`
  (`m3-deterministic-eval-1`), and scope caps — exported from the contracts
  index.
- **Pure indicator primitives** — `packages/core/src/strategies/evaluation/indicators.ts`:
  Wilder ATR, strict-fractal swing/pivot detection, candle anatomy,
  engulfing, ATR displacement, level touches, zones, order blocks, FVG,
  supply/demand, break/retest, HTF trend/structure classification, and UTC
  session windows — all pure functions, explicit edge cases, no clock, no
  I/O.
- **Condition handlers** — exactly one handler per one of the 19 registry
  types, keyed by `conditionType`; direction-sensitive types evaluated per
  direction; unknown types / invalid params → `unsupported`; short history →
  `insufficient_data`; `news_filter`/`spread_filter` **always fail closed**
  (no data source, never faked); the engine never silently passes.
- **Deterministic engine** — pure
  `(config, candlesByRole, asOfMs) → result`: group AND/OR under a top-level
  AND, `required`/`confirmation` must satisfy, `disqualifying` vetoes,
  `optional` reported only, fail-closed inside OR groups, per-direction
  outcomes, deterministic candidate entry/SL/TP for `rr_requirement`
  (LONG-convention levels; per-direction levels deferred to M4).
- **Evaluation service + API** — `POST
  /api/strategies/:strategyId/versions/:versionId/evaluate`: session auth,
  owner-scoped with masked 404s, **published versions only** (draft → 400),
  zod-validated `{ asOf? }` body, ≤ 50 instruments per evaluation, dedicated
  20 req/min rate limit, `strategy.evaluated` audit event, generic safe
  errors.
- **Store-only data access** — evaluation reads the shared candle store and
  **never triggers provider fetch-through**: it works identically with no
  provider key, and unseeded instruments answer 200 with
  `insufficient_data`. Explicit `asOf` anchor; only closed candles; no wall
  clock inside the engine (same inputs → byte-identical result).
- **Read-only guarantee** — evaluation writes nothing: zero rows in
  `setups` / `setup_scores` / `setup_state_events`, enforced by tests.
- **Docs** — [strategy-engine-contract.md](./strategy-engine-contract.md)
  rewritten to the implemented M3 semantics and the M3/M4 boundary.
- **Automated tests** — 253 passing (contracts 27, core 106, provider 33,
  api 77, web 10) plus clean typecheck, lint and production build.

## M4 — delivered (Setup Detection)

- **Detection contracts** — `packages/contracts/src/detection.ts`: the
  eight repo-defined lifecycle states, the explicit transition table, the
  pinned `detectorVersion` (`m4-setup-detect-1`), detection/transition/list
  zod schemas, and setup/event/detection response DTOs — exported from
  the contracts index.
- **Setup detection service** — `SetupService` consumes the M3
  `EvaluationService` (never condition logic of its own): ownership
  masking, published-only (deprecated detects, matching M3), and
  store-only reads are all inherited. Qualifying directions (`passed`)
  persist exactly one `confirmed` setup plus one `NULL → confirmed` event;
  anything else writes nothing and returns the M3 failure reasons.
- **Per-direction levels** — long setups keep the M3 LONG-convention
  candidate; short setups mirror every leg around the entry (same risk
  distance, stop above, targets below) via the pure `detectionLevels`
  function; null/degenerate candidates degrade to nulls, never fabrications.
- **Explicit state machine** — forward chain plus
  invalidated/expired exits from every non-terminal state; terminal states
  absorbing. Every transition validates first, runs under
  `SELECT … FOR UPDATE` in a transaction, and records exactly one event;
  invalid transitions roll back with zero partial writes.
- **Idempotency** — migration 0009 adds `as_of_ms` plus
  `UNIQUE (strategy_version_id, instrument_id, direction, as_of_ms)`;
  repeats return the existing setup and concurrent duplicates serialize on
  the constraint (one setup, one event per key, proven by tests).
- **Determinism** — `asOf` is required on every detection/transition call;
  no `Date.now` exists anywhere in the M4 decision path. Same version +
  instrument + direction + anchor + candles ⇒ same setup.
- **Setup API** — `POST …/versions/:versionId/detect` (20 req/min,
  `setup.detected` audit), `GET /api/setups` (owner-scoped filters),
  `GET /api/setups/:setupId` (setup + lifecycle history), and
  `POST /api/setups/:setupId/transitions` (60 req/min,
  `setup.transitioned` audit); foreign/malformed ids are masked 404s.
- **No scoring, no providers, no scheduler** — `setup_scores` is never
  written and `quality_score` stays NULL (M5 owns scoring); M4 performs no
  provider call and detection is explicitly invoked (no cron/workers).
- **Docs** — [setup-detection.md](./setup-detection.md) specifies the
  implemented M4 semantics and the M4/M5 boundary.
- **Automated tests** — 295 passing (contracts 37, core 116, provider 33,
  api 99, web 10) plus clean typecheck, lint and production build.

## M5 — delivered (Setup Quality Scoring)

- **Scoring contracts** — `packages/contracts/src/scoring.ts` extended on
  the M1 foundation (grade bands, `qualityGrade`, `ScoreComponent`,
  `QualityScoringEngine`): the pinned engine version
  `m5-quality-score-1`, score/history/request zod DTOs, and the typed M5
  scoring context (M3 direction evaluation + `minRr` + anchor).
- **Deterministic engine** — pure
  `(direction evaluation, minRr, asOfMs) → score` in
  `@veltrixeye/core`: seven pinned components whose weights sum to 100
  (required 25, confirmation 15, disqualifier clearance 20, optional
  support 15, directional alignment 10, setup completeness 10, data
  sufficiency 5); gate components treat "none declared" as vacuously
  clear, evidence components award nothing for absence of declaration;
  directions that do not pass their M3 evaluation are capped at 64
  (grade `ignore`), so insufficient data can never manufacture quality.
  No clock, no randomness, no I/O inside scoring logic.
- **Idempotency key** — additive migration **0010** adds
  `setup_scores.as_of_ms` + `UNIQUE (setup_id, engine_version, as_of_ms)`;
  concurrent duplicates serialize via `INSERT … ON CONFLICT DO NOTHING`
  (the conflict path never aborts a transaction); replays return the
  stored row without re-evaluating. Migrations 0001–0009 untouched.
- **Scoring service + API** — `ScoringService` rebuilds the context
  through the existing M3 `EvaluationService` (ownership masking,
  published-only, store-only reads — never a provider); terminal setups
  are refused, never mutated. `POST /api/setups/:setupId/score`
  (20 req/min, `setup.scored` audit) and
  `GET /api/setups/:setupId/scores` (append-only history); both
  session-authenticated with masked 404s.
- **Append-only persistence** — score row + `setups.quality_score`
  refresh commit atomically; history rows are never updated or deleted
  (0007 trigger); scoring never transitions a setup (M4 owns lifecycle).
- **Robustness fix in M4's duplicate path (semantics unchanged)** — M4's
  `insertOrGetSetup` now resolves detection-key races with
  `ON CONFLICT DO NOTHING` instead of catching `23505`: under load the
  error-based path could rarely leave a pooled client in an aborted
  transaction (flaky 500s, pre-existing and reproduced on the M4-only
  tree). Observable behaviour is identical — one setup and one event per
  key, losers return the winner's row — and all M4 tests remain green.
- **Docs** — [setup-scoring.md](./setup-scoring.md) specifies the pinned
  formula, missing-data rules, idempotency, API, and the M4/M5/M6
  boundaries.
- **Automated tests** — 341 passing (contracts 45, core 138, provider 33,
  api 115, web 10) plus clean typecheck, lint and production build.

## M6 Phases 1–4 — delivered (Backtests + Setup Alerts, explicitly invoked)

M6 has four planned phases, all delivered. Nothing in M6 runs automatically: there is **no scheduler, scanner,
worker, queue, cron, polling loop or background job** anywhere in the API or
core packages, and no real alert delivery of any kind.

### Phase 1 — contracts + migrations (PR #10)

- **Backtest contracts** — `packages/contracts/src/backtest.ts`: pinned engine
  version `m6-backtest-1`, bounds, exit/cost policies, run/trade/metrics DTOs.
- **Alert contracts** — `packages/contracts/src/alerts.ts`: statuses
  (`pending`/`acknowledged`/`suppressed`), eligible trigger states
  (`confirmed`/`triggered`), channels (`stub` + reserved
  `email`/`webhook`/`push`), delivery statuses, the skipped reason
  (`below_min_quality`), request/response/DTO schemas.
- **Migrations 0011 (backtests) + 0012 (alerts)** — additive only; 0001–0010
  untouched. `0012` adds `alerts` (dedup `UNIQUE (setup_id, trigger_state)`,
  owner/strategy indexes, status + score CHECKs) and the append-only
  `alert_deliveries` ledger (idempotency key
  `(alert_id, channel, payload_hash)`, reusing `append_only_guard()`); no
  migration changed in Phase 3.

### Phase 2 — services + API (PR #11)

- **Pure backtest engine** (`runBacktest`) with a canonical `config_hash`, plus
  `BacktestService` (store-only, owner-scoped, idempotent, bounded) and
  `POST/GET /api/backtests*` (20/min, audited, masked 404) —
  see [backtesting.md](./backtesting.md).
- **`AlertService`** (`packages/core/src/alerts/service.ts`) and the alert HTTP
  surface — see [alerts.md](./alerts.md).

### Phase 3 — stub delivery boundary + lifecycle correctness (this change)

- **`AlertSender` + `StubAlertSender`** (`packages/core/src/alerts/sender.ts`):
  the single delivery boundary, rendering a deterministic sha256 payload hash
  locally. `AlertService` **refuses any non-`stub` sender at construction**
  (`NonStubSenderError`), so real email/webhook/push delivery cannot be enabled
  by configuration, environment variable or a one-line wiring change.
- **Pinned generation gates** (order enforced and tested): ownership + masked
  404 → eligible state (`confirmed`/`triggered`; terminal states get a
  dedicated 400, pre-confirmation states get the state message) → required M5
  score at the detection anchor (400) → `risk.minQualityScore` gate (silent
  200 + `skippedReason: 'below_min_quality'`, no rows) → trigger-state
  progression rule.
- **Replay-safe ledgering**: the delivery payload is rendered from the
  **persisted** alert, so a replay (or any later upstream change) can never
  mint a second `alert_deliveries` row, and the sender is not even called on a
  replay. A missing ledger row is repaired exactly once and reported via
  `deliveryCreated`, so audit events stay truthful. Replay returns the
  original alert, title, body and `createdAt`.
- **Accurate audit events**: `alert.created`, `alert.replayed`,
  `alert.delivery_recorded` (only on a real ledger insert), `alert.skipped`
  (with score/grade/gate context) and `alert.acknowledged`.
- **Idempotent acknowledgement**: one `UPDATE` on the first call; repeats are
  accepted no-ops that preserve the original `acknowledgedAt`, with no extra
  ledger or state rows.
- **Tiered rate limits**: generation 20/min, acknowledgement 60/min, both with
  boundary 429 tests; a 429 writes nothing.
- **Zero external I/O** is proven, not asserted: API and core tests spy on
  `fetch`/`http`/`https`/`tls`/`dns`/`net` and verify a full
  generate → acknowledge flow touches only the local Postgres pool (the spy's
  liveness is checked with a deliberate local probe).
- **Docs** — [alerts.md](./alerts.md) rewritten for the Phase 3 semantics
  (gates, stub-only delivery, acknowledgement, audit events, future channel
  architecture) and [security.md](./security.md) extended with the alert rate
  limits, audit events and the stub-only delivery guarantees.
- **Automated tests** — 457 passing (contracts 68, core 187, provider 33,
  api 159, web 10) plus clean typecheck, lint and production build. The alert
  suite alone covers authentication, owner isolation, masked 404, eligible and
  terminal states, the missing-score 400, the `minQualityScore` boundary, dedup,
  8-way concurrent generation, ledger invariants, the defensive repair path,
  acknowledgement idempotency, rate limits, audit accuracy, zero network I/O,
  absence of stray DB writes, and non-collapse of distinct setups/triggers.

### Phase 4 — backtest + alert UI (this change)

Frontend only: `apps/web` consumes the Phase 2/3 API and adds **no endpoint,
migration, service, provider or delivery channel**.

- **Backtests** — `/backtests` (history, strategy filter), `/backtests/new`
  (published-version + instrument + range + exit/cost/sizing inputs, built from
  the shared `backtestRequestSchema`), `/backtests/:id` (run summary, metrics,
  engine notes, truncation indicators, trade table with paging).
- **Alerts** — `/alerts` (list, status/strategy filters, explicit generation
  from an owned setup) and `/alerts/:id` (trigger state, score/grade, delivery
  ledger, idempotent acknowledgement).
- **Outcome honesty** — a backtest replay (`created: false`) is labelled as a
  replay; an alert dedup replay is "alert already exists"; a
  `below_min_quality` gate result is "no alert generated". None of the three is
  presented as a new result.
- **Stub-delivery messaging** — every alert surface states that delivery is a
  local stub ledger record and that no email, webhook, push, SMS or broker
  notification is sent; there is no notification-provider configuration in the
  UI, because none exists in M6.
- **Authorization** — unchanged and enforced by the API: every list is
  owner-scoped, foreign/unknown ids stay masked 404s, and no page infers
  ownership from a URL id.
- **Docs** — [backtesting.md](./backtesting.md#web-ui-m6-phase-4) and
  [alerts.md](./alerts.md#8-web-ui-m6-phase-4) gained a Phase 4 UI section.
- **Automated tests** — 531 passing (contracts 68, core 187, provider 33,
  api 160, web 83) plus clean typecheck, lint and production build. The 73 new
  web tests cover form defaults/validation, the submitted request body against
  the shared contract, metric and trade rendering (including null metrics and
  truncation), history/detail, alert list/detail, the created / replayed /
  skipped outcomes, acknowledgement idempotency, the API client's request
  shapes and error copy, and the truthfulness of the stub-delivery wording.

## M7.2 — delivered (Commercial Readiness Hardening)

M7.1 (PR #14) delivered the core browser workflow
(evaluate → detect → score → transition → alert → acknowledge, frontend
only). M7.2 is the hardening pass over the whole M1–M7.1 surface: every
finding below was **verified against the current code** before changing
it; the rest of the audit surface (authorization/owner scoping,
server-side validation, state-machine and idempotency behaviour, error
handling, rate-limit pinning, production env handling, stub-only
delivery) was re-verified and already met the bar, so it is unchanged.

- **Platform-managed `instruments` table** — a strategy version may only
  *reference* instruments that already exist in the shared platform
  universe. The previous upsert let any user create new instrument rows
  (which then appeared in every other user's scope-`all` evaluations and
  market lists) and rewrite a platform instrument's `display_name` for
  everyone. Unknown symbols are now rejected with a 400 at version write
  time; user-supplied `displayName` no longer mutates the shared table.
- **Audit attribution on strategy lifecycle events** — `strategy.created`,
  `strategy.updated`, `strategy.deleted`, `strategy.version_created`,
  `strategy.version_updated`, `strategy.version_published` and
  `strategy.version_deprecated` now record the acting request's IP and
  user agent (previously NULL, unlike every other audit event). A
  `strategy.updated` event is also written now (the update route
  previously audited nothing).
- **Password-change rate limit** — `POST /api/users/me/password` (a
  credential endpoint: it verifies the current password) is limited to
  5/min per IP, like login and register (previously only the global
  300/min applied).
- **Session hygiene** — expired sessions are deleted at API boot
  (`runStartupHousekeeping`; the platform runs no scheduler by design),
  and the per-user session list is capped at 100 newest sessions plus the
  caller's current session whenever it would otherwise be cut off, so
  `GET /api/users/me` stays bounded while the user can always see and
  revoke their own device.
- **No schema change**: all four fixes are additive at the service/route
  layer; migrations 0001–0012 are untouched.
- **Docs** — [security.md](./security.md) (rate limits, session hygiene,
  reference-data protection, audit attribution).
- **Tests** — `apps/api/test/commercial-hardening.test.ts` (11 tests:
  pollution attempts, display-name overwrite, unknown-symbol swap,
  legitimate workflow, cross-user isolation, unauthenticated access, audit
  IP/UA for create/update/publish/delete, the 5-then-429 password boundary
  with a separate-IP control, housekeeping, and the bounded
  current-inclusive session list) plus core service-level regressions for
  the instrument guard and the session cap/cleanup.

## M7.3 — delivered (Alert Delivery Infrastructure)

M7.3 makes alert delivery reliable, observable, retryable and extensible
**without** coupling the strategy engine (or the alert service) to any external
notification provider. Alert generation still performs zero external I/O: it
writes a durable outbox row in the same transaction as the alert, and a worker
delivers it. Full design: [notification-delivery.md](./notification-delivery.md).

- **Durable outbox** — migration `0013_notification_outbox.sql` adds
  `notification_deliveries`: one job per `(alert_id, channel)` (UNIQUE) plus a
  UNIQUE `idempotency_key`, with `attempts <= max_attempts` as a CHECK, the
  rendered payload stored verbatim, the recipient snapshotted from
  `users.email`, provider receipt columns, `failure_category`, `last_error`,
  `next_attempt_at` and a `locked_at`/`locked_by` lease.
- **Idempotent by construction** — a replayed generation request, a retried
  HTTP call, a concurrent twin, a crashed worker and a second worker process all
  collapse onto the one row (`ON CONFLICT DO NOTHING` +
  `FOR UPDATE SKIP LOCKED` claiming + a stable per-job `Message-ID` so a
  receiver can suppress a duplicate caused by a provider timeout).
- **Worker** — `DeliveryWorker.runOnce()` (bounded batch): recover stale →
  re-queue `unavailable` jobs whose provider is now configured → claim → send →
  record. Exponential backoff with deterministic per-job jitter, a bounded
  attempt budget, transient vs permanent vs timeout vs configuration
  classification, dead-lettering on exhaustion, and lease-based crash recovery
  (also run once at API boot).
- **Invocation that fits the platform** — an in-process ticker
  (`NOTIFICATION_WORKER_ENABLED`, default on, overlap-guarded, `unref`'d) AND a
  token-protected `POST /api/internal/notifications/deliveries/run` for an
  external scheduler (Render Cron Job). Both are safe to run at the same time;
  nothing depends on a process that may be asleep.
- **Provider abstraction** — `NotificationProvider` +
  `NotificationProviderRegistry`; the only adapter in this milestone is
  **email / SMTP** (`nodemailer`, no transitive dependencies), configured
  entirely through `SMTP_*` / `NOTIFICATION_FROM`. Unconfigured ⇒ jobs are
  recorded `unavailable`, never `delivered` — no fake success, no silent drop.
- **Security** — internal worker routes return **404** when no
  `NOTIFICATION_WORKER_TOKEN` is set, otherwise compare it in constant time
  (SHA-256 + `timingSafeEqual`) and accept only `batchSize` / retention days
  (ids, recipients, channels and payloads are 400s). Owner-scoped
  `GET /api/alerts/:alertId/notifications` returns status/attempts/category
  only — never a recipient, payload or provider error. Credentials stay
  server-side, are absent from `describe()`/logs, and are redacted out of
  stored provider errors.
- **Observability + cleanup** — every attempt is recorded on the row
  (attempt, status, provider, response code, failure category, redacted
  error, timestamps); structured worker log lines carry ids and categories
  only; `…/maintenance` recovers stale work, applies retention (delivered 30 d,
  failed 120 d — never pending/processing/unavailable) and reports queue depth.
- **Unchanged M6/M7.1/M7.2 behaviour** — `AlertSender`/`StubAlertSender`, the
  `NonStubSenderError` guard, the stub ledger row, the generation gates, dedup,
  acknowledgement idempotency, the generate response schema and the web copy
  are all untouched; every pre-existing test still passes (two assertions in
  `packages/core/test/m6-migrations.test.ts` were updated for the longer
  migration chain: `expectedCount` 12 → 13, `latestApplied` → `0013`).
- **Tests** — **690 passing** (contracts 73, core 229, provider 33, api 188,
  web 167) vs 630 before the milestone (+5 contracts, +38 core, +17 api);
  clean typecheck, lint and production build. New suites:
  `packages/contracts/test/notifications.test.ts`,
  `packages/core/test/notification-outbox.test.ts` (29 tests: enqueue
  idempotency, transactional enqueue, SKIP LOCKED claiming, delivery,
  backoff, budget exhaustion, permanent failure, timeout de-duplication, stale
  recovery, concurrent workers, unavailable/re-queue, retention, rendering,
  redaction), `packages/core/test/m7-notification-migrations.test.ts`
  (9 schema tests) and `apps/api/test/notifications.test.ts` (17 HTTP tests:
  one job per alert, replay, no in-request delivery, zero I/O, owner scoping,
  token protection, run/maintenance endpoints, credential hygiene).

## M7.4 — delivered (Subscription / Entitlement Foundation)

- `subscriptions` table (migration 0014) with plan/status/period and provider
  id columns; unique per user; backfilled from the M1 `users.plan` column.
- Server-authoritative `getEntitlements(plan, status)`: Free/Pro/Premium
  limits (strategies, backtests/month, alerts/month, saved setups) plus
  `canAccessScanner`, advanced-strategy/alert placeholders and
  `canAccessAutomation` (false for every plan).
- Atomic limit enforcement (`SELECT … FOR UPDATE` on the subscription row)
  for strategies, setups and alerts; route-level backtest limit.
- `GET /api/billing/me` read-only surface; **no mutation path exists** — a
  client cannot change plan, status or limits. Billing provider integration
  is a later milestone.

## M7.5 — delivered (Live Scanner / Production Market Flow)

Production scanner over real Twelve Data market data through the full
pipeline (normalization → validation/freshness → M4 detection → M5 scoring →
quality-gated alerts → notification outbox). Advisory locking, cursors,
four-layer dedup, stale-data policy, restart recovery, entitlement-gated API
and the `/scanner` UI. Full design: [scanner.md](./scanner.md).

## M8.1 — delivered (Automated Trading Execution Architecture)

Execution **architecture and safety boundary only** — no broker, MT5 or
Exness connectivity; no real, demo or simulated order can be placed.

- Domain model: execution profiles, idempotent execution requests, order and
  position schemas, append-only execution audit trail, kill switches,
  explicit automation switch (`users.automation_enabled`, default OFF).
- Live execution impossible by construction (service refusal + DB CHECK);
  no credentials modeled anywhere.
- Provider abstraction (`ExecutionProvider`) with normalized failure
  taxonomy; exactly one provider registered (paper), which in M8.1 reports
  not-ready and refuses every trading operation (the internal simulator
  shipped later, in M8.3, behind the same boundary).
- Pinned order state machine with absorbing terminals; invalid transitions
  rejected.
- 15 ordered safety gates, fail-closed; in M8.1 the risk-decision and
  exposure gates can never pass, so no intake can be accepted.
- Idempotency from stable derived identity (user + setup + profile +
  action), enforced by unique constraints.
- Read/status API surface + `/trading` readiness page; no order-placement
  endpoint exists. Full design: [execution.md](./execution.md).

## M8.2 — delivered (Risk Management Engine)

Central server-side risk engine that produces the decision M8.1's
`risk_decision` / `exposure_limits` gates consume. Full design:
[risk.md](./risk.md).

- Deterministic, fail-closed engine (`m8.2-risk-engine-1`): account risk,
  trade-requirement checks, UTC session controls, strategy tighten-only
  overrides, position sizing, RR (floor 1:2), daily/weekly/consecutive
  loss limits, open-exposure limits, optional correlation groups.
- Platform safety ceilings are immutable and CHECK-enforced; a user may
  only request a value inside the envelope.
- Server-issued decisions only — a client `{ approved: true }` is not a
  risk approval.
- Advisory-locked evaluation + reservations so concurrent twins cannot
  both pass on stale exposure.
- Read/bounded PATCH `/api/risk/policy` + decision history; Trading page
  risk panel. **No order is executed.** Automation stays OFF.

## M8.3 — delivered (Paper / Demo Execution Simulator)

An **internal, deterministic execution simulator**. Signals now travel the
whole pipeline inside the platform: strategy signal → risk engine →
execution decision → paper order → fill → position → SL/TP → P&L →
reconciliation. Full design: [execution.md](./execution.md).

- **No broker, MT5, Exness or external trading API is contacted anywhere.**
  No credential is stored or accepted, and no live order can be created:
  the simulator's only market data is the platform's own `candles` table.
- Server-issued inputs only: a simulation request carries identifiers, and
  the server rebuilds the decision and calls the M8.2 risk engine before an
  order can exist. A client `{ approved: true }` (or price/size/P&L/state)
  is a 400.
- Deterministic fills on the M8.2 `Dec` bigint arithmetic: market BUY/SELL,
  long/short, full fills, adverse slippage, optional deterministic costs,
  SL exits, TP exits and explicit closes; first-touch SL/TP detection with a
  conservative stop-wins rule on a conflicted candle.
- Order lifecycle driven through the pinned M8.1 state machine; positions
  opened/closed with entry, exit, quantity, direction, fees, slippage and
  realized/unrealized/net P&L recorded server-side.
- Migration `0018_paper_execution.sql` (additive): order provenance +
  simulated-provenance CHECK, position exit/mark columns + exit-state CHECK,
  append-only `execution_fills` (exactly-once per order+sequence, unique
  idempotency key) and append-only `execution_reconciliations`.
- Idempotency preserved end to end: a repeated submission replays the
  stored result, repeated fill/close processing is a no-op, and no duplicate
  order or position is created.
- Reconciliation **foundation** for M8.5: expected-vs-simulated order and
  position state is compared, inconsistencies are recorded and fail closed —
  never silently corrected.
- Deterministic failure paths, all auditable: invalid or non-positive price,
  stale or missing market data, rejected order, fill failure, duplicate
  fill, SL/TP conflict, missing position, inconsistent state.
- API + UI: `/api/execution/paper/*` (status, simulate, orders, positions,
  fills, close, evaluate, reconciliations, reconcile) and a Trading-page
  paper panel showing simulated orders/positions, entry/exit, open and
  closed P&L and the reconciliation trail. **No live-trading control, no
  broker credential form, no MT5/Exness configuration, no demo-account
  connection.**
- Automation remains **OFF** for every plan (`canAccessAutomation` false on
  all tiers); the automated path is blocked at the entitlement gate.
- Paper results are simulations, not broker fills, and are not a guarantee
  of future performance.

## Explicitly NOT in M1–M8.3 (by design, deferred)

- Setup **realtime** updates (the scanner polls; no streaming).
- **Realtime streaming / WebSockets**; session calendar and market-state
  feeds (provider honestly reports gaps).
- **Channels other than email** (webhook, push, SMS/Telegram): M7.3 built the
  outbox, the worker and the provider boundary they plug into, and shipped the
  email adapter only. **TradingView integration** is likewise not built.
- **User notification preferences** (per-channel opt-in, quiet hours,
  per-strategy routing): deliberately not built in M7.3 — an alert goes to the
  owner's account email.
- **Automated trade EXECUTION against a broker** — M8.1 built the execution
  architecture and safety boundary, M8.2 the risk engine that feeds those
  gates, and M8.3 the internal paper simulator that exercises the whole
  chain. **No broker is contacted and no real or demo order can be placed**;
  automation stays OFF and alerts remain suggestions, never orders.
- **Operational broker/demo connectivity** — M8.4 provides the MT5 provider
  and disabled transport boundary only. A validated bridge and approved
  external secret-management integration remain future work.
- **Live reconciliation against a broker** — M8.5 delivered the
  provider-neutral machinery (runs, findings, snapshots, local resolution,
  uncertain-outcome preservation) against the providers that exist (paper);
  *broker-side* import and repair still await an operational transport, and
  **destructive corrective actions remain gated OFF by design**.
- **Billing integration** — M7.4 built the subscription/entitlement
  foundation. PR1 (see [Billing — in progress](#billing--in-progress-pr1-catalogue--pr2-persistence--provider-seam))
  establishes the authoritative commercial catalogue and selects Paystack; PR2
  adds the persistence model (migration 0031), the billing contracts and the
  provider seam. No Paystack API call, checkout, portal, webhook or
  subscription synchronization exists yet.
- **AI** in the signal path — evaluation is deterministic rules; AI is
  never the core signal engine.
- **Marketplace** with paid plans or revenue sharing.
- **Second provider implementation** (EODHD approved as fallback, not built).
- **Raw-data export / redistribution** (needs an Enterprise/add-on license).
- **Production deployment hardening** (TLS termination, WAF, secret
  manager, least-privilege DB roles) — an operational task for deploy
  time, not a code deliverable.

## After M8.4 (historical outline)

M8.4 once closed the section with this outline: reconciliation (M8.5), safety
controls (M8.6), then channels/billing. Both M8 milestones were delivered as
described below; the superseded forward-looking list now lives in
[After M8.6](#after-m86-later-work-outline-only). Each milestone is additive —
no rewrite of the schema, contracts, or UI — and M8.6 continues that property:
safety controls were added alongside the existing gates, never inside them.

## M8.4 — delivered (Broker / MT5 Integration Boundary)

Provider-neutral broker contracts now cover normalized health, account and
instrument metadata, orders and positions. `MT5Provider` depends only on
`MT5Transport`; no hosting topology or vendor protocol is invented. Exness is
an example MT5 broker/server, not a separate engine.

- Production composition uses `DisabledMT5Transport`: MT5 reports unconfigured,
  unavailable and unhealthy. No real transport or broker connectivity is
  operational, and no successful response is fabricated.
- Paper and broker demo remain separate. Disabled demo metadata profiles and
  explicit canonical-to-broker symbol mappings are owner-scoped; no plaintext
  credentials or secret references are stored because a production broker
  secret manager does not yet exist.
- Broker constraints and quote freshness are additional fail-closed checks;
  risk-safe volume is never increased to satisfy a broker minimum.
- Stable client ids, pre-submit lookup, normalized errors, and explicit
  uncertain/lost-response handling prepare M8.5 reconciliation without blind
  retries.
- Safe authenticated provider/profile status and connection-test routes plus
  minimal Trading UI were added. There is no broker order route or live button.
- Defense in depth now pins 18 execution gates, ending with environment,
  broker, and account authorization. The original live-profile DB prohibition,
  provider hard-stop, automation OFF state, and `canAccessAutomation: false`
  all remain intact.

**M8.4 does not enable live trading.** M8.5 adds full reconciliation, M8.6
strengthens kill-switch/safety controls, and M8.7 is the earliest milestone
that may consider controlled live automation after all validation is complete.

## M8.5 — delivered (Order & Position Reconciliation)

Provider-neutral reconciliation of platform execution state against an
execution provider's actual order/position state. Full surface:
`packages/contracts/src/reconciliation.ts`,
`packages/core/src/execution/reconciliation*.ts`,
`/api/execution/reconciliation/*` and the Trading-page panel.

- Runs are **idempotent and concurrency-safe** (per-user/profile advisory
  locks), carry the pinned `m8.5-reconciliation-1` version and a persisted
  expected-vs-provider snapshot; matching is by **stable identifiers only** —
  never a guess, and ambiguous matches become findings instead of merges.
- Classifies mismatches with stable machine-readable codes (missing-order/
  position either way, status, quantity, direction, price, stale state,
  uncertain outcome, provider unavailable, tenant mismatch) and surfaces
  `synchronized` / `mismatch_detected` / `uncertain` / `provider_unavailable`
  / `manual_resolution_required` summaries.
- **Fail-closed recovery policy:** uncertain broker outcomes are never
  auto-rejected or blind-retried; M8.4's durable `execution_provider_intents`
  are reconciled, not discarded. Composition dispatches the owner-scoped paper
  snapshot provider for paper profiles; the disabled MT5 transport honestly
  reports `provider_unavailable`.
- Findings support **local resolution bookkeeping only** (`acknowledge` /
  `mark_resolved` / `ignore` with an audit note). Destructive correction —
  cancel/resubmit/close at the provider — is explicitly gated OFF.
- Migration `0020_order_position_reconciliation.sql` (additive):
  `reconciliation_runs`, `reconciliation_findings`, `reconciliation_snapshots`
  with tenant FKs, CHECK-enumerated statuses/codes, and indexes. **No
  credentials, no live path; automation stays OFF.**

## M8.6 — delivered (Kill-Switch & Safety Controls)

Strengthens the emergency-stop machinery M8.1 introduced into a full,
user-operable safety-control surface. Design: [execution.md](./execution.md)
§ “Safety controls (M8.6)”.

- **Provenance + history:** `kill_switches` records `source`
  (`operator | user | circuit_breaker`), the acting user and the activation
  moment; a new **append-only `kill_switch_events` ledger** records every
  change attempt — including redundant calls (`changed = false`) — with
  scope, target, resolved owner, actor, reason and source. A trigger stamps
  missing activation times, so even raw operator SQL keeps history honest.
- **User-facing kill-switch API:** arm/clear the account, any owned strategy,
  or any owned execution-profile switch with a REQUIRED reason
  (`/api/execution/safety/kill-switch/activate|clear`), an owner-scoped
  status read model, and switch history. Stopping never requires an
  entitlement; cross-tenant targets are masked 404s. The **global scope is
  never user-mutable** — service and schema both refuse it.
- **Deployment-level global switch:** `EXECUTION_GLOBAL_KILL_SWITCH=true`
  pins the platform-wide stop ON regardless of database state — every account
  fails gate 6 (automation) and the paper `kill_switch` gate, status/automation
  read models name the environment as the reason, and no API can clear the
  pin. It can only stop; it grants nothing.
- **Emergency stop:** one atomic call (advisory-locked) arms the user switch,
  forces `automation_enabled` OFF (the safe direction — always allowed) and
  disables every execution profile; mirrored into `audit_events` (ip
  attribution) and `execution_events`. Position exits and other
  risk-reducing actions deliberately remain available — a stop must never
  strand exposure.
- **Automatic loss-limit circuit breaker:** when the M8.2 risk engine rejects
  on a daily/weekly/consecutive-loss breach, the user kill switch is TRIPPED
  durably (source `circuit_breaker`) instead of the refusal being
  per-decision-only; explicit, reason-carrying clearing is required and the
  trip is idempotent (no reason overwrite, no event spam). The trip can never
  crash the risk call, and the breaker cannot be disarmed by user policy
  input (`risk_policies.circuit_breaker_enabled` is platform-owned).
- **Automation asymmetry hardened:** turning automation OFF is a safety
  control and is always allowed; turning it ON additionally refuses (409)
  while any kill switch is armed — the switch outranks any plan claim, and
  the entitlement guarantee (`canAccessAutomation: false` on every plan) is
  untouched.
- Migration `0021_safety_controls.sql` (additive; no prior constraint
  altered). Trading-page panel with arm/clear + confirmed EMERGENCY STOP +
  append-only history; UI can only ever add stops.
- **M8.6 changes no execution capability**: live execution remains impossible
  (0016 CHECK intact), no broker connectivity, no credentials, alerts remain
  suggestions.

## M8.7 — delivered (Advanced Risk Circuit Breakers & Safety Completion)

Completes the final M8 milestone with all remaining risk/safety controls.

- **Drawdown protection:** daily/weekly/maximum drawdown limits computed from authoritative internal account data (paper equity + cumulative realized P&L). Deterministic, fail-closed: missing/stale/uninitialized data produces `EQUITY_DATA_UNAVAILABLE` and refuses automation.
- **Configurable thresholds:** warning and hard-stop levels for each drawdown type. Safe defaults (daily 2%/3%, weekly 4%/6%, max 8%/10%); platform ceilings (daily ≤10%, weekly ≤15%, max ≤25%); CHECK constraints enforce warning ≤ hard-stop. User-editable within platform ceilings; cannot bypass global kill switch.
- **Circuit-breaker integration:** new codes `DAILY_DRAWDOWN_LIMIT`, `WEEKLY_DRAWDOWN_LIMIT`, `MAX_DRAWDOWN_LIMIT`, and `EQUITY_DATA_UNAVAILABLE` all trip the M8.6 circuit breaker (durable user kill switch with append-only event). Warnings surface in the safety status without tripping.
- **Safety status extended:** the safety panel now shows drawdown protection state (current account value, peak equity, drawdown percentages, warning/hard-stop active flags).
- **Migration 0022** (additive; no prior constraint altered): drawdown columns on `risk_policies` and `risk_account_states` (peak equity, daily high, weekly open, cumulative realized P&L, initialization flag).
- **M8.7 changes no execution capability**: live execution remains impossible (0016 CHECK intact), no broker connectivity, no credentials, automation OFF for every plan, DisabledMT5Transport disabled.

## M8.8 — delivered (Subscription Entitlement / Catalogue Alignment)

Merged via **PR #133 — "Align strategy entitlements with subscription
catalogue"** (branch `arena/2c4fe40e-veltrixeye`, merged 2026-11-01). This
slice aligns the server-enforced active-strategy ceilings with the commercial
catalogue and was missing from this roadmap; the implementation is on `main`.
Evidence report: [m8.8-entitlement-alignment.md](./reports/m8.8-entitlement-alignment.md).

- **Aligned strategy ceilings** — `packages/core/src/billing/entitlements.ts`
  maps Free/Starter to `maxStrategies: 1`, Pro to `maxStrategies: 5`, and
  Elite/internal `premium` to the explicit unlimited sentinel `null`
  (`maxStrategies: null`). Other quota values and feature flags are unchanged;
  automation remains disabled (`canAccessAutomation` false on every plan).
- **Kept internal plan identifiers and existing customer/subscription/strategy
  records intact** — no data migration, no production database change, no
  price-catalogue change (Pro GH₵451.62/mo · GH₵4,516.20/yr; Elite
  GH₵1,146.42/mo · GH₵11,464.20/yr unchanged).
- **Concurrency safety** — strategy creation is serialized per account with a
  transaction-scoped PostgreSQL advisory lock acquired before entitlement and
  count reads (a Free account with no `subscriptions` row would otherwise not
  be locked by `SELECT … FOR UPDATE`, letting two concurrent creations both
  see a below-limit count). A real-PostgreSQL regression test starts two
  concurrent Free creations for a user with no subscription row: exactly one
  succeeds, one is refused at the Free limit, and the persisted count is one.
- **Honest UI** — the billing entitlement DTO and subscription UI represent
  unlimited accurately and clarify that Starter is not separately purchasable
  even though the free fallback shares its one-strategy allowance.
- **Scope boundary** — this is the entitlement/catalogue alignment slice only.
  It is not a production-readiness assessment: notification delivery
  reliability, Paystack test-mode end-to-end operational audit, scanner/data
  freshness and paper-trading validation, health checks, security/backups/
  monitoring/deployment and the comprehensive production-readiness report
  remain separate work. The AI/ChatGPT Strategy Builder remains deferred.
- **No execution capability change** — automation stays OFF, trading stays
  paper-only, payments stay test-only; no live payment or trading activation.

## M9.1 — delivered (Notification Preferences, Routing, Webhook Tenant Integrity, Durable Fairness)

Completes the second notification channel and preference system, plus durable fairness remediation.

- **Preferences:** `notification_preferences` table (owner-scoped, channel `email|webhook`, enabled, endpoint_url, signing_secret) + `notification_user_settings` (quiet hours start/end minute + timezone) + `strategy_notification_preferences` (per-strategy mute + channel routing, null = all enabled). Migration `0023_notification_preferences.sql` + `0024_notification_routing.sql`.
- **Webhook outbox:** `notification_webhook_deliveries` separate table (because `0013` email-only CHECK), with tenant integrity FKs composite `(alert_id,user_id)` and `(alert_id,strategy_id)` enforced in `0025_webhook_tenant_integrity.sql` via unique indexes on `alerts(id,user_id)` and `alerts(id,strategy_id)`.
- **Webhook provider:** `createWebhookNotificationProvider` with SSRF protection (`webhook-security.ts` HTTPS only, no URL creds, resolves all DNS, rejects private/loopback/link-local/multicast/reserved/special-purpose IPv4/IPv6 including IPv4-mapped IPv6, pinned address, no redirect, bounded deadline), HMAC `x-veltrixeye-signature` from per-destination signing secret, outcome mapping 2xx delivered, 408/429/5xx retryable, else permanent, timeout handling.
- **Durable fairness (remediation):** `notification_delivery_fairness` singleton table `0026` with `last_channel`, advisory lock `611_231_008` + `FOR UPDATE` + `FOR UPDATE SKIP LOCKED` claim, lifetime counters `email_claims, webhook_claims` added in `0027_notification_fairness_ledger.sql` (additive ALTER TABLE). Counters only grow inside claiming transaction, rollback-safe, immune to cleanup/cascade/retries/stale recovery/restart. Single-row and batch claims both use durable ledger, not `sum(attempts)`.
- **API:** `GET/PUT /api/notifications/preferences`, `GET/PUT /api/notifications/preferences/strategies/:strategyId`, owner-scoped, rate-limited 30/min, audit logged, DTOs never contain secrets.
- **Tests:** 1407-line `notification-outbox.test.ts` covering ledger byte-identical across cleanup/cascade, batch fairness durable, 5-round balanced, worker-id bias, retries/stale no disturb, 4-way concurrent, invalid limits, rollback, plus `m91-migrations.test.ts` fresh 27 and upgrade 0022→0027.
- **Historical production observation (not current verification):** a prior
  check recorded `https://veltrixeye-api.onrender.com/api/health/ready` →
  `applied 27 expected 27 latest 0027_notification_fairness_ledger.sql pending [] checksumsMatch true`.
  It is superseded by the current **BLOCKED** production database/health gate;
  it does not prove the current schema, readiness or operational health.

## M9.2 — delivered (Push Channel + Preferences UI + Secret Hardening + 3-Way Fairness)

Extends M9.1 with third channel, UI, and application-level secret encryption at rest.

- **Contracts:** `NOTIFICATION_CHANNELS = ['email','webhook','push']`, max channels 2→3 in `notificationPreferencesResponseSchema`, `notificationPreferencesRequestSchema`, `strategyNotificationPreferenceSchema`, `strategyNotificationPreferenceRequestSchema`. New strict schemas `pushSubscriptionKeysSchema` (`p256dh` base64url 20-512, `auth` base64url 10-512), `pushSubscriptionSchema` (`endpoint` https URL max 2048 + keys), `pushSubscriptionRequestSchema`, `vapidPublicKeyResponseSchema`. No generic unvalidated JSON blob, secrets excluded from response DTOs.
- **Secret management:** `SecretManager` abstraction `packages/core/src/notifications/secret-manager.ts` — AES-256-GCM, 32-byte key `WEBHOOK_SECRET_ENCRYPTION_KEY` (base64 32B), random IV 12B per encryption, authTag 16B, versioned format `v<version>:<base64(iv+tag+ciphertext)>`, key-version column. `EnvKeySecretManager` production, `NoopSecretManager` test/dev only. Production fails closed if key missing/invalid in `NODE_ENV=production` — `createSecretManager` throws, boot fails, no silent fallback. Redaction includes encryption key and decrypted values. Render's encrypted env vars alone do NOT constitute DB secret protection (explicitly documented).
- **Migration 0028:** `0028_push_channel_and_secret_hardening.sql` additive/data-preserving, safe from production 0027 applied. Creates `notification_push_deliveries` (same shape as webhook, channel push, recipient push endpoint, signing_secret JSON keys, encrypted columns, FKs to strategies/users/alerts composite, indexes claim/processing/status/user, trigger `set_updated_at`). Adds `signing_secret_encrypted` + `signing_secret_key_version` to `notification_preferences`, `notification_webhook_deliveries`, `notification_push_deliveries` with length checks. Extends channel CHECKs safely via DO blocks inspecting `pg_constraint` definition (no assumed names): drops old `channel IN ('email','webhook')` and replaces with `IN ('email','webhook','push')`, drops `cardinality(channels) <=2` → `<=3` and `channels <@ ARRAY['email','webhook']` → include push, drops `last_channel IN ('email','webhook')` → include push. Adds `push_claims bigint NOT NULL DEFAULT 0 CHECK >=0` to `notification_delivery_fairness`. Existing data preserved, existing plaintext webhook secrets have safe migration path: app reads prefer encrypted, fallback plaintext, new writes encrypted and null out plaintext.
- **Push provider:** `packages/core/src/notifications/push.ts` reuses `NotificationProvider` interface, uses `web-push` package (or transport seam for tests). Config `VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT, PUSH_ENABLED, PUSH_PROVIDER_TIMEOUT_MS`. `configured` honest (VAPID keys + subject present). `describe()` never contains private key. `send()` validates endpoint HTTPS, parses subscription JSON (p256dh/auth), payload JSON (idempotencyKey, template, subject, text, data), VAPID JWT, outcome 200/201 delivered, 404/410 permanent subscription failure, 429 retryable, 5xx retryable, timeout/network retryable, redaction of private key and subscription keys via `describeError`.
- **Three-way fairness:** extends ledger to `push_claims`, `last_channel IN ('email','webhook','push')`. Decision uses lifetime claim counts: queue with fewer lifetime claims preferred, balanced queues continue round-robin from `last_channel` (canonical order email→webhook→push, distance from last). Every committed claim increments its counter transactionally under advisory lock `611_231_008` + `FOR UPDATE`, rollback rolls back counter, cleanup never decrements, retries/stale never increment, restart cannot reset. Batch: quotas distributed fairly (e.g. limit 5 → [2,2,1] in preference order), unused capacity of drained queue goes to others, so capacity not stranded. No worker-ID hash/parity logic.
- **Preferences:** `NotificationPreferenceService` now takes `SecretManager`, encrypts webhook signing secrets and push keys on write (stores in `signing_secret_encrypted`, nulls plaintext), decrypts on `deliveryTargets` (prefers encrypted, fallback plaintext for migration), owner-scoped, HTTPS-only validation for webhook/push, write-only API perspective. `upsertPushSubscription` validates strict schema, encrypted persistence. GET responses never return webhook secret, push p256dh/auth, encryption key, VAPID private key. Preserves quiet hours, strategy routing, email fallback.
- **API:** extended `GET/PUT /api/notifications/preferences` to support push, `GET/PUT /api/notifications/preferences/strategies/...` supports push max 3. New `GET /api/notifications/push/vapid-public-key` authenticated returns `{publicKey}` (404 when not configured). New `POST /api/notifications/push/subscriptions` authenticated owner-scoped validates strict schema, encrypted at rest, audit `notification.push_subscription_created` with truncated endpoint (no keys). New `DELETE /api/notifications/preferences/:channel` narrowly scoped for push/webhook/email. Preserves constant-time worker token checking, rate limiting 30/min, 404 masking, authentication, tenant scoping.
- **Web UI:** `apps/web/components/notification-preferences.tsx` added to Settings: email toggle (always enabled fallback), webhook configuration (URL + write-only secret input placeholder ••••), push permission state (unsupported/default/granted/denied), push subscribe/unsubscribe (serviceWorker registration, `pushManager.subscribe` with VAPID public key, `subscriptionToRequest`, POST to API, unsubscribe via `unsubscribe()` + DELETE), quiet hours (start/end minutes + timezone), strategy routing display, clear error/loading states, never displays stored secrets/keys, uses centralized `BRAND`. Service worker `apps/web/public/sw.js` handles push events (showNotification with subject/text, data alertId/url, tag idempotencyKey) and notificationclick (focus/open `/alerts/:id`), pushsubscriptionchange resubscribe best-effort.
- **Configuration/Render:** `render.yaml` adds `WEBHOOK_SECRET_ENCRYPTION_KEY sync:false`, `VAPID_PUBLIC_KEY sync:false`, `VAPID_PRIVATE_KEY sync:false`, `VAPID_SUBJECT sync:false`, `PUSH_ENABLED true`, `PUSH_PROVIDER_TIMEOUT_MS 15000`. Docs updated, no secrets in repo. Production config requires encryption key when secret encryption enabled, VAPID private server-only.
- **Tests:** contracts push accepted/invalid, channel max 3, invalid HTTP rejected, secrets excluded; migrations fresh through 0028 and upgrade 0027→0028, data preserved, constraints correct, push_claims 0, checksumsMatch; secret manager encryption/decryption, random IV, wrong key fails, key version, malformed fails, production missing-key fail-closed, redaction; preferences push ownership, encrypted persistence, webhook encrypted, no leakage, routing, quiet hours; push provider configured/unconfigured, success 201, 404/410 permanent, 429 retryable, 5xx retryable, timeout retryable, private-key redaction; outbox push enqueue/claim, 3-way fairness balanced, one empty queue fills capacity, cleanup durability, retries/stale, cascade, concurrent, rollback, invalid limits; API auth, owner scoping, rate limits, no secret leakage; web rendering, permission denied, subscribe/unsubscribe, SW behaviour, no hard-coded branding; regression all workspaces.
- **M8.7 unchanged, M9.1 fairness preserved, automation OFF, live execution impossible, VAPID private server-only, secrets encrypted at rest, production fails closed.**

## M10.0 / Gate 9 — non-live execution transport foundation + durable provider mutation persistence

Foundation work only: **no broker, bridge, demo or live connectivity and no
order leaves the platform.** See [m10-execution-transport.md](./m10-execution-transport.md)
and [m10-verification.md](./m10-verification.md).

- **M10.0 transport foundation:** provider-neutral `ExecutionTransport` contracts,
  a server-only dispatcher (fresh gates + a separate execution authorization
  before every submit/cancel), an opaque one-use request-bound capability, a
  bounded in-process idempotency ledger, sanitized errors/audit events, and two
  non-live adapters (`MT5ExecutionTransport` permanently unavailable,
  `DryRunExecutionTransport` for tests). `EXECUTION_TRANSPORT_MODE=mt5-live`
  always fails startup.
- **Gate 9 Step 2 (pre-provider validation):** the `veltrixeye.mt5-bridge`
  protocol contract at `1.0.0` (strict, bounded, no credential field, live
  environment refused), a single readiness interpretation, durable client-order
  identity (`ve-<24 hex>` / `ve-<20 hex>-rN`) checked before anything else,
  two-sided quote freshness, instrument/volume validation, and provider-status
  normalization that keeps unknown states unknown.
- **Gate 9 persistence step ([gate9-provider-mutation-persistence.md](./gate9-provider-mutation-persistence.md)):**
  durable persistence and recovery safety for **provider order-submit
  mutations only** (cancel/modify/close out of scope).
  - migration **`0029_provider_mutation_persistence.sql`** (additive; `0028`
    byte-identical) extends `execution_provider_intents` and adds the mutation
    reservation, sanitized receipt, reconciliation-observation, resolution and
    append-only event tables, with trigger-enforced state machines, DELETE
    guards for unresolved rows, optimistic-concurrency versioning and a
    database-side credential-key guard;
  - `ProviderMutationLedger` implements the pre-provider persistence barrier
    (intent + reservation committed before the provider call, no transaction
    held open across it), outcome normalization (timeout/lost/malformed/unknown
    ⇒ `uncertain`, never `rejected`), retry lineage, observation-only
    reconciliation, evidence-bearing operator resolution and restart recovery;
  - the existing 60-second risk-reservation TTL keeps its risk-exposure meaning
    but can never erase unresolved mutation safety;
  - **no secret-manager integration, no live wiring, no automatic
    repair/retry/cancel/close**, and no change to order-status vocabulary or to
    risk/notification/entitlement/kill-switch behavior.
- **B1 — authorization/composition layer (delivered).** `ExecutionAuthorizationService`
  hands a one-shot, TTL-bounded, request- and context-bound authorization to the
  provider call, with the context handoff, gate evaluation over the *existing*
  gates, and honest uncertainty (never projected as accepted). Composition is
  server-side only; `MT5ExecutionTransport` stays permanently unavailable and
  `EXECUTION_TRANSPORT_MODE=mt5-live` still fails startup.
- **B2 — one authoritative provider-submit boundary (delivered).** A single
  canonical path (prepare → Gate 9 barrier → execute → provider) around the Gate 9
  `ProviderMutationLedger`; durable state is committed before the provider call,
  the projected outcome carries the real provider order id, replay/forgery are
  refused before any transport call, and the disabled transport still fails
  closed as `uncertain` — never `accepted`. Backward compatibility is preserved
  for compositions that have not wired the handoff.
- **Status:** B1 ✅ complete, B2 ✅ complete, Gate 9 ✅ complete (protocol +
  persistence + invariants), M10 transport foundation ✅ complete. None of them
  is connected to a broker, and **no live, demo or simulated order leaves the
  platform through the transport**; execution remains unavailable to every plan.

## Billing — in progress (PR1: catalogue · PR2: persistence + provider seam)

Reconciled with the current repository state: **B1, B2, Gate 9, M9.2 and the
M10 transport foundation are complete; billing is the active work stream.**
PR1 is documentation/roadmap reconciliation plus the authoritative commercial
catalogue. PR2 adds the billing persistence model (migration `0031`), the
canonical billing contracts and the Paystack provider seam — see
[billing.md](./billing.md).

- **Decided:** Paystack is the payment provider; the catalogue is priced in
  **USD**; development uses **sandbox/test credentials only**; no secrets in
  source control; **Render stays on the Free plan**.
- **Catalogue (single authoritative source, deeply frozen, validated at module
  load):** Pro $39/mo · $390/yr (5 active strategies, forex + crypto + stocks,
  real-time) and Elite $99/mo · $990/yr (unlimited strategies, forex + crypto +
  stocks, real-time + priority execution) are what is **sold**; **Starter**
  $15/mo · $150/yr (1 active strategy, 1 market category, delayed/limited) is a
  **catalogue concept only** — not sold, not purchasable and with no enforced
  entitlement tier, shown in the UI as "Not available yet" while it stays in the
  catalogue as a documented future concept (**Billing Step 10a**).
- **Three layers kept separate:** the *commercial catalogue* (what is sold),
  *entitlement enforcement* (`getEntitlements`, unchanged), and *future
  execution capabilities* (still OFF for every plan). Elite's "priority
  execution" is a commercial descriptor only: it enables nothing, bypasses no
  gate, and leaves `canAccessAutomation` false.
- **Compatibility boundary:** the database still stores `free`/`pro`/`premium`;
  the catalogue is `starter`/`pro`/`elite`. Nothing is renamed and no user is
  migrated (`pro` → Pro, `premium` → Elite, `free` → no commercial tier).
  Migration 0031 keeps both CHECKs untouched and persists the commercial
  identity in a separate `subscriptions.catalogue_plan` column bound to that
  mapping, so **Starter is still not sellable** — it needs an internal plan
  value *and* an entitlement definition, which is an entitlement change and
  stays deferred. **Billing Step 10a records that decision** (Starter is not
  sold in this build) and inventories the **twelve gates** that would all have
  to be widened before it could be — see
  [billing.md](./billing.md#starter-disposition-billing-step-10a).
- **PR2 (delivered): persistence + seam, no integration.** Migration
  `0031_provider_billing.sql` extends the ONE authoritative `subscriptions` row
  (catalogue plan, interval, currency, provider identifiers, canonical provider
  state, cancellation and synchronization bookkeeping) and adds
  `billing_customers` plus the append-only `billing_provider_events` idempotency
  ledger. It is additive and forward-only: migrations 0001–0030 are
  byte-identical, no row is rewritten, and no second entitlement system exists.
  `packages/contracts/src/billing-provider.ts` defines the canonical,
  provider-neutral contracts and `packages/core/src/billing/provider.ts` the
  `BillingProvider` seam with an EMPTY registry and a fail-closed placeholder.
  **No Paystack API call, HTTP request, checkout, portal, webhook, signature
  verification, synchronization worker, credential or route was added**, and no
  new column has a writer yet.
- **Delivered since PR2 (all sandbox only, none granting execution):** PR3 added
  USD→GHS pricing, the FX authority, provider-plan epochs and the sandbox
  Paystack adapter (migration `0032`); PR-C added checkout initialization;
  Step 4 added the plan-provisioning workflow (the operator run itself is still
  pending; the consolidated PR #151 remediation (which supersedes the still-open
  historical PR #150) replaced the comment-marker trust with a committed,
  pin-verified database identity allowlist and added a database-enforced FX
  source approval: authenticated approver and publisher
  database logins, append-only approval evidence, exact-rate fingerprint binding,
  one-hour single-use approvals and transactional publication (migration `0040`);
  the production target policy for live registration is documented alongside
  it, see [billing.md](./billing.md#sandbox-plan-provisioning-step-4)); Step 5.1/5.2 added the verified webhook event contract and the
  secure, receipt-only webhook receiver; Billing Step 6 added customer
  provisioning; Billing Step 7 added transaction verification and durable
  payment evidence (migration `0033`); Later-billing-PR #7 added verified
  subscription synchronization; and **Billing Step 8 added the ACTIVATION
  AUTHORITY** (migration `0034`, `BillingActivationService`,
  `npm run billing:activate`) — the only payment-confirmation authority in the
  build. An activation is an out-of-band operator action: there is no
  activation route, no admin role, no operator endpoint and no activation
  token, and `paymentConfirmed` on `GET /api/billing/me` is derived from the
  immutable activation fact rather than stored or client-supplied. **Billing
  Step 9 added the sandbox checkout surface** (`/settings`: four catalogue
  choices, server-priced disclosure, the verbatim payment link, an explicit
  verification click and no polling), and **Billing Portal v1 added the
  READ-ONLY billing overview** (`GET /api/billing/portal` plus the `/settings`
  card: six states, server-stated plan/interval, trusted persisted renewal,
  authoritative cancellation state, `null` when the server cannot state it —
  no renewal arithmetic, no request-supplied identity and no action of any
  kind). It adds no migration, no provider operation and no authority change:
  `canAccessAutomation` / `grantsExecution` stay `false`. **Migration `0036`
  added the NON-COMMERCIAL OPERATOR GRANT** (`BillingEntitlementGrantService`,
  `npm run billing:grant`) — a separate, append-only, operator-named authority
  (`billing.entitlement_granted` audit event) that lets a designated
  owner/super-admin account hold a commercial tier **without a purchase**. It
  exists because the payment path is deliberately closed to any account that has
  not paid (activation requires verified evidence, and evidence requires a real
  provider read), so reaching the owner benefit that way would mean fabricating
  payment evidence. The grant is beside the payment path, not through it: no
  provider call, no key, no `PAYSTACK_MODE`, no subscription/evidence/activation/
  epoch/FX write, no HTTP surface (no route, no admin role, no token), no
  payment-shaped column in the fact table at all, and `paymentConfirmed` still
  derived from the 0034 activation fact alone — so a granted account reads
  `paymentConfirmed: false`, permanently. `canAccessAutomation` / `grantsExecution`
  stay `false` and automation, live and broker execution stay OFF. It is
  disclosed read-only as `entitlementGrant: { plan }` — the tier, no operator, no
  reason, no id, no payment field — and has no revoke: a re-grant, a tier change
  or a mistake is a manual review, exactly like a mistaken activation fact. A
  grant may only **add** a tier: one that would narrow a higher tier the account
  already holds is refused (`would_narrow_paid_tier`, resolved through the same
  paid-tier rule the readers use, inside the grant transaction and in the dry
  run), so the authority can never be used to take an entitlement away. The
  owner case is unaffected — an account with no subscription row, which is the
  normal state since Model C, resolves to free and is never refused. See
  [billing.md](./billing.md#non-commercial-operator-grant-npm-run-billinggrant).
- **Billing Step 9b — R-1 delivered; C-1 remains deferred.** The read-only
  **Verified Payment Records** view uses only `billing_verified_transactions`
  and is scoped by the authenticated user and server-configured provider mode.
  `GET /api/billing/verified-payment-records` returns at most the 25 newest
  stored GHS minor-unit amounts and paid/verified instants in a strict DTO; it
  does not create invoices/receipts, call Paystack, recalculate FX or alter
  confirmation, entitlements or execution. It discloses that it is not complete
  invoice, renewal, failure or refund history. C-1 still defers customer-facing
  cancellation; adapter lookup/cancellation are not customer-facing
  authorization. Payment-method management, plan changes, provider-issued
  invoices, refunds/proration/dunning, production credentials and go-live stay
  out. This change adds no migration, provider operation or billing authority.
  See [billing.md](./billing.md#self-serve-billing-management-scope-billing-step-9b).
  The Starter **sellability** decision (Billing Step 10a: Starter is **not
  sold**) still requires all twelve gates and two unresolved product decisions
  documented in [billing.md](./billing.md#starter-disposition-billing-step-10a)
  before any future reconsideration.
- **Billing Step 9b-R1 local verification (2026-10-17):** `npm test` passed all
  3,370 tests across contracts, core, providers, API and web; full workspace
  `npm run typecheck`, `npm run lint` and `npm run build` passed. Database tests
  used local embedded PostgreSQL and synthetic evidence only; no provider was
  contacted. `git diff --check` is recorded after the patch was staged. No
  production database, health endpoint or migration status was accessed.
- **Not started / not planned in the billing stream:** broker or MT5/Exness
  connectivity, live execution, automation, and any change to Gate 9, B1, B2 or
  paper-execution behaviour.

## After M9.2 (later work, outline only)

1. **Operational broker transport** — validate a concrete MT5 bridge and an approved external secret manager on demo infrastructure. M8.4 deliberately ships neither and makes no connectivity claim. M8.5/M8.6/M8.7/M9.1/M9.2 prepare reconciliation, safety plumbing, drawdown protection, notification fairness and secret hardening for it; the transport itself is gated on external validation.
2. **Billing** (provider adapter, webhooks, checkout/portal) — provider, catalogue, persistence model and provider seam are in place (Paystack, USD, Starter/Pro/Elite, migration 0031), and the sandbox path runs through verified evidence and out-of-band activation (Steps 6–8, migrations 0033–0034), with checkout and read-only portal surfaces delivered. Billing Step 9b-R1 now adds a bounded, authenticated-user/provider-mode-scoped **Verified Payment Records** view from `billing_verified_transactions`; it is not an invoice feature and does not call Paystack, recalculate FX or change authority. C-1 continues to defer customer-facing cancellation; provider-issued invoices are not approved; payment-method management and plan changes are out of scope. Refunds/proration/dunning execution, production credentials and Starter sellability (Step 10a records Starter as **not sold** and "Not available yet"; see [the Starter disposition](./billing.md#starter-disposition-billing-step-10a)) remain deferred; see [billing.md](./billing.md#later-billing-prs).
3. **More channels** (SMS/Telegram) behind same registry if needed.

## Production infrastructure & deployment reliability (2026-11-15)

**Status: deployment baseline observed; reliability follow-ups remain open.** This workstream is separate from billing and does not authorize production database checks, migrations, configuration changes, or deployments.

- **Latest verified deployed commit:** `3881bedfed3e8847f9e7ab2c8904ad0d5856fd10` (PR #160 merge). The owner-verified baseline confirms the Render API deployment for this commit was live. This is the current verified deployment checkpoint and is distinct from the historical evidence below; it does not establish end-to-end application health, billing readiness, or current database health (production verification remains BLOCKED — see the Neon resource-constraint note above).
- **Render API (historical evidence):** an earlier observed live deployment `dep-dbs8nc15efls73efnrrg` ran commit `9b1de75a5e8f83c9e43beae969fc410e5e602826` (PR #151 merge), completed successfully at `2026-11-14T16:27:17.558055Z`. This remains historical deployment-alignment evidence, not current production health.
- **Vercel web (historical evidence):** owner-provided dashboard evidence shows the same short commit `9b1de75` in Production / Ready. PR #152 merge (`bdab81a`) is also shown as Production / Ready, with Preview deployments visible as Ready. This establishes deployment alignment for that commit, not end-to-end or database health.
- **Historical Render issue:** the November 10 deployment for `8ec2fe978f49e57cb74c7748f6e566b7f94af0f4` built successfully but timed out during deployment handover. Logs do not establish the root cause. Keep this as an unresolved reliability investigation; do not claim it is fixed merely because the November 14 deployment succeeded.
- **Startup/migration coupling:** API startup waits for the database and runs migrations before listening. The migration runner has advisory-lock, transaction, rollback, and checksum-drift safeguards. Startup-coupled migrations may nevertheless delay readiness on the Free single-instance service. Evaluate a controlled release/deploy migration step as future architecture work; no implementation change is included in this audit.
- **SSL warning:** PostgreSQL connection-string parsing emitted a compatibility warning for SSL mode aliases in November 10 and November 14 logs. Current Render configuration uses `DATABASE_SSL_MODE=require`; no causal link to the timeout is established. Track for deliberate dependency/configuration review, without changing production settings in this workstream.
- **Next work:** (1) preserve targeted Render deploy/build/start logs for any recurrence of the handover timeout; (2) decide whether migration execution should move to a controlled release step, considering Free-plan constraints; (3) review the PostgreSQL SSL warning against installed driver/parser versions and provider TLS guidance; and (4) avoid production probes while Neon Free resource headroom is constrained.
- **Guardrails unchanged:** no billing work in this milestone; no production Neon query, health probe, migration, secret/config edit, or deployment was performed by this documentation reconciliation. Gold v8 remains paused, paper-only, and automation OFF.

## Production release reconciliation — 2026-12-09

_Recorded by Arena on the owner's instruction; evidence-based. Supersedes no prior section; the append-only record below stands. Live gate for launch remains [launch-evidence.md](./launch-evidence.md)._

**Baseline after this date:** `main` = `21e1c7efede861aea03742c2f48236e1c0f0714e` (merge of PR #189). CI on `main` after #189 (run `48415354594`, node 22, ubuntu-24.04, embedded PostgreSQL): **`test` success**, **`e2e` success** (the real-process E2E journey runs as a CI job — see the corrected note in [day-5-7-release-readiness.md](./day-5-7-release-readiness.md) §7), `report test failure` skipped. Vercel status context `success` ("Deployment has completed") on `6cf687c` (#187), `a26a440` (#188) and `21e1c7e` (#189). **Render remains unverifiable from the repository** (it reports nothing to GitHub; no dashboard access) — the API deployment SHA is unverified and production probes are unauthorized.

### Merged since the Batch C note (all into `main`, 2026-12-08 → 2026-12-09)

| PR | Merge SHA | What it does | Evidence on the merge commit |
| --- | --- | --- | --- |
| #186 Batch C — commercial-readiness documentation reconciliation | `ef2dbd6` (2026-12-08 15:47Z) | docs only | CI run `48097824971` success (`test` + `e2e`); monitoring probes `48142253798` (schedule) / `48140197591` (dispatch) success; Vercel success |
| #185 — monitoring #9 fix (`backup_schedule` false alarm) | `e38ce31` (2026-12-08 14:07Z) | grace 600 min; exit-code split; delivery-aware advisory | CI success (`48077756874`); see [notifications-and-monitoring.md §19](./notifications-and-monitoring.md#19-checkpoint--2026-12-08-monitoring-9-backup_schedule-false-alarm) |
| #187 — monitoring prober emits contract-legal report payloads (`latencyMs`, `evidence`) | `6cf687c` (2026-12-08 22:31Z) | `scripts/monitoring/lib.mjs` + `run-checks.mjs` payload now matches the `monitoringReportSchema` contract (unblocked API `422`s) | CI `48177215715` success (`test` + `e2e`); monitoring probes `48188791669` (dispatch) / `48226741683` (schedule) green on `main`; Vercel success |
| #188 — admin-alert severity rendering fix | `a26a440` (2026-12-09 07:29Z) | `AdminAlertService.enqueue()` now carries the freshly computed incident severity into the queued `message_deliveries.payload` (subject, body text, `data.severity`, WhatsApp parameters). Fired **and** repeated-escalation paths fixed at the single call site; RESOLVED stays `[INFO][RESOLVED]`; no state-machine/cooldown/DB changes | CI `48252502225` success (`test` + `e2e`); monitoring probe `48367590954` (schedule, 17:55Z) success on `main`; Vercel success. **Render deployment of this commit is unverified**; the API-side fix has **not yet been observed live** because no controlled fire has been authorized since the merge |
| #189 — monitoring schedule offset + queue | `21e1c7e` (2026-12-09 21:59Z) | cron `*/10 * * * *` → `3/10 * * * *` (off minute-0 congestion); concurrency `cancel-in-progress: true` → `false` + `queue: max` (up to 100 pending runs, FIFO by wait-start time) | CI `48415354594` success (`test` + `e2e`); Vercel success |

### Controlled monitoring fire / restore test (owner-run, 2026-12-09)

Owner-reported evidence (Arena did **not** send these, production remains read-only to Arena):

1. A controlled test FIRE was posted to the API with a failing `website` check and `severity: critical`. The API answered `deliveries=1`; the owner's records show the delivery job was accepted (**Resend HTTP 200**) and the **alert email was received** by the named admin mailbox.
2. The received email rendered **`[INFO][DOWN]`** while the check carried `severity: critical` — the exact pre-#188 stale-severity defect (`enqueue()` consumed the pre-update `admin_alert_states` row). Root cause, repro and fix are recorded in [notifications-and-monitoring.md §20](./notifications-and-monitoring.md).
3. The owner then posted a RESTORE intended as a healthy `ok` report. The API answered `resolved=[]` with `suppressed=[website]` — the payload was **not** a validated healthy check for `website`, so it deterministically suppressed the failing re-post instead of resolving the incident. The `website` admin alert remains `firing` with `consecutive_failures = 2`.
4. Recovery therefore requires a validated `ok` report for `website` (through the normal monitoring pipeline); the RESOLVED email then fires (no cooldown applies on the ok path). **Recovery has not occurred and is not authorized to be forced.**

**Consequences recorded:** alert **API-path** delivery is evidenced (above); the alert transport never delivered the correct severity until #188, and correct post-fix delivery has not been observed. Direct-fallback delivery and acknowledgment ownership remain OPEN ([launch-evidence.md](./launch-evidence.md) F2b/F2c). The `backup_*` end-to-end path remains unproven (D5 stays OPEN).

### Monitoring reliability status (not proven)

PR #189 (offset cron + `queue: max`) reduces GitHub schedule congestion exposure and stops pending-run replacement, but **no post-#189 scheduled run had been observed at the time of writing** (latest Monitoring run on `main`: `48367590954` at 2026-12-09T17:55Z, on `a26a440`, i.e. before the #189 merge). Scheduled monitoring reliability therefore remains **unproven**; the incident and the external-scheduler proposal are in [operations-scheduling.md](./operations-scheduling.md). Do not claim it until repeated post-merge scheduled runs are observed.

### What this reconciliation did not do

No production probe, no monitoring report, no test alert/email, no DB write, no secret/config change, no scheduler activation, no deploy, no merge of this reconciliation PR. All gates A–H in [launch-evidence.md](./launch-evidence.md) except the rows explicitly flipped to EVIDENCED (F1, F2a, E3, H1) remain OPEN; legal, Paystack live-mode, Twelve Data licensing, production restore-drill and owner-approval gates were not closed by this work.
