# VeltrixEye Operations Runbook (Days 3–4, 2026-12-02)

**Who this is for:** the owner/operator verifying a release and running the
platform. **What it is not:** authorization. Every step marked *owner* requires
the owner's explicit decision; nothing here changes production, secrets,
plans, or the trading boundary. "Verified" below means verified against the
repository at the stated commit; external state (Render, Vercel, Neon,
Paystack) is owner-observed.

Release under verification in this pass: `main` `0bc8c7b662e63ccbded10f5cd6b023b7e330f52e` (PR #162 merge) plus the Days 3–4 branch (PR #163 — see `day-3-4-production-readiness.md`).

---

## 1. Release verification checklist (read-only, owner-run)

Run from any machine with browser access; the only secret used is the owner's own provider login. Record each result (SHA, deploy id, HTTP status, timestamp) in `docs/milestones.md` under a new evidence entry.

| # | Where | Step | Expected |
| --- | --- | --- | --- |
| 0 | Local QA (before merge) | `npm ci && npm run typecheck && npm run lint && npm test && npm run build && WITH_WEB=1 node scripts/qa/e2e-journey.mjs` | All exit 0. The last command boots the **real** API against an isolated embedded PostgreSQL and a synthetic market-data stub, runs the whole user journey (register → strategies → ingestion → evaluation/detection → setup → alert → scanner → billing gating → execution boundary → DB outage/recovery → sessions) and, with `WITH_WEB=1`, the production web build against it (143 checks at the time of writing; results in `.test/e2e-journey/`). No network, provider, broker or payment is touched. This journey also runs as the dedicated `e2e` job in `.github/workflows/ci.yml` on every push/PR (green on `main` since 2026-12-09: runs `48177215715`, `48252502225`, `48415354594`); making it a required status check is an owner branch-protection action ([operations-scheduling.md](./operations-scheduling.md) §5). |
| 1 | GitHub | `gh run list -R shadrachampah123/veltrixeye --branch main --limit 3` | CI `success` on the release SHA (typecheck, lint, test). At the time of writing: `0bc8c7b` → run 46950557226 **success**. |
| 2 | Vercel | Dashboard → Project `veltrixeye` → **Deployments → Production**; read the commit SHA and state. Cross-check from GitHub: the `Vercel` status on the `main` commit reads *Deployment has completed* / success (readable with `gh api graphql` on the commit's `statusCheckRollup`). | Production SHA == release SHA, state **Ready**. At the time of writing GitHub shows Vercel success for `0bc8c7b` at 2026-12-02T19:21Z. |
| 3 | Render | Dashboard → API service → **Events** / **Deploys**: the *Live* deploy's commit SHA, status `live`, no `Timed Out`. | Live SHA == release SHA. **Render does not report to GitHub; this can only be read in Render.** Last verified live: `3881bed` (Nov 15). |
| 4 | API liveness | `curl -sS https://<api-host>/api/health` | 200 `{ "status": "ok", "workers": {…}, "retention": {…} }`. `workers.*.lastSuccessAt` must be recent for the scanner / notification / FX workers (a stale value = that worker is not cycling). |
| 5 | API readiness | `curl -sS -i https://<api-host>/api/health/ready` | 200 `{ "status": "ready", "database": "up", "schema": { "applied": 43, "expected": 43, "pending": [], "checksumsMatch": true } }`. Any 503 → §4. |
| 6 | Web (signed out) | Open `https://<web-host>/dashboard` | Redirect to login; no blank page / error overlay. (The redirect is client-side — pages are gated by `RequireAuth`, which calls `/api/users/me` and sends the browser to `/login` on 401; the page shell itself answers 200 and contains no user data.) |
| 7 | Web (Free account) | Sign in with a **Free** test account | Dashboard renders; scanner card says *Requires Pro or Elite* (not *Loading…*); Subscription panel shows the plan (not *Loading billing state…*); Strategy → New renders the form (not blank). This confirms PR #162 is live. |
| 8 | Neon | Console → Project → **Usage** (current month) and **Settings → Backups** | Network transfer below the plan allowance (the November exhaustion has reset if usage is near zero at month start); compute hours within allowance; a backup/history policy present. See §6. |
| 9 | Database (optional, read-only) | `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "SELECT count(*) AS applied, max(version) AS latest FROM schema_migrations;"` | `43 | 0043`. Costs a few KB of Neon transfer; skip if the allowance is constrained. |
| 10 | Encrypted backups (R2) | `gh run list -R shadrachampah123/veltrixeye --workflow neon-r2-backup.yml --limit 3` | Latest run `success` and **less than 25 h old**, with the dump, encrypt/verify, upload/verify, *recovery rehearsal* and retention steps all green in its log. A red or missing run means no fresh off-platform backup: see `neon-backup-recovery.md` §7 and §4 Phase 3. |

`<api-host>`: the API's public URL (historically `https://veltrixeye-api.onrender.com`). `<web-host>`: Vercel → Project → Settings → Domains.

---

## 2. Deploying a release commit (owner)

1. **Render (API).** If *Auto-Deploy* is on for `main`, the merge already deployed — verify with checklist #3. Otherwise: *Manual Deploy → Deploy latest commit*. Keep the **Events** tab open during the deploy; if Render logs `Timed Out` after the build succeeded, capture the build log and the first ~200 lines of the runtime log before anything else (§4, "Deploy handover timeout").
2. **Vercel (web).** Auto-deploys production from `main`. If the Production SHA lags, *Deployments → ⋯ → Redeploy* on the release commit.
3. **Order:** API first (it runs pending migrations at boot), then web. Never deploy a web build that calls routes the API at the previous SHA does not have.
4. **Record** both SHAs, Render deploy id, Vercel deployment id and the #4/#5 outputs in `docs/milestones.md`.

---

## 3. Reading the health endpoints

| Field | Meaning | Act on |
| --- | --- | --- |
| `GET /api/health` → 200 | Process answers HTTP. Includes the **in-memory** worker liveness registry and retention liveness. Not a readiness signal by itself. | `workers.<name>.lastSuccessAt` older than the worker's expected interval × 3 → worker not cycling; check logs for that worker. |
| `GET /api/health/ready` → 200 | DB reachable **and** schema complete: `applied == expected`, `pending == []`, `checksumsMatch == true`. | — |
| `/api/health/ready` → 503 `database: down` | DB unreachable from the API (Neon suspended/exhausted, wrong `DATABASE_URL`, TLS/allow-list). | §4. |
| `/api/health/ready` → 503 `reason: pending migrations` | The running build has migration files not yet applied. Boot applies them; if this persists, boot-time migration failed — read the startup log. | §4. |
| `/api/health/ready` → 503 `reason: migration checksum mismatch` | An applied migration file was edited after apply. The runner refuses; **never** edit applied files. | §6. |
| `/api/health/ready` → 503 `reason: migration state could not be read` | The DB answered the liveness check but the schema-status query failed (`database: up`, `schema: null`) — typically a connection dropped between the two queries. Re-probe; persistent → §6. | §6. |
| `/api/scanner/health` → 403 | Entitlement-gated (Pro/Elite). **Expected** for Free accounts; the dashboard shows "Requires Pro or Elite". | — |

---

## 4. Failure → action

| Symptom | Likely cause | Action (owner) |
| --- | --- | --- |
| Render deploy: build OK, then `update_failed` with `Timed Out` | The November 10 handover pattern. Readiness had answered 200 earlier; the cause was never established. The startup path is bounded (`DATABASE_STARTUP_TIMEOUT_MS`, migration lock wait 60 s) and times every phase. | Capture logs. In the API log look for `[startup] API ready on … after Nms` — if it is present and Render still timed out, the delay is on Render's handover side, not the app's; if it is absent, find the last `[startup]` phase line (`db-connect`, `migrations`, `startup-housekeeping`) and the error that names the failing phase. Redeploy; if it recurs twice, open an infrastructure incident (§7). |
| `/api/health/ready` 503 `database: down` after an idle period | Neon compute suspended (free tier) and the first connection is slow, **or** transfer/compute allowance exhausted. | Retry after 30 s (wake-up). If persistent: Neon → Usage. If exhausted: wait for the monthly reset or change plan (owner decision — do not change plan as a workaround without deciding it). |
| API process restarted (Render Events shows a new instance) | Check the previous runtime log for `[db] idle pooled connection error (continuing): …` lines. **Before PR #163's fix** an idle backend dropped by Neon/pooler crashed the process (uncaught `error`); after the fix the same event is one log line and the process continues. | If restarts persist after the fix, capture the last 200 log lines — the cause is something else and must be diagnosed, not restarted around. |
| `/api/health/ready` 503 `pending migrations` | Migration failed at boot (look for `Migration 00NN_… failed: …` in the startup log). | Do **not** edit the file. Fix forward with a new migration; if the failure is a live-data condition, the DBA decides. |
| Web shows blank page on Strategy → New | Pre-#162 behaviour (error body parsed as vocabulary). | Confirm the Vercel Production SHA is ≥ `0bc8c7b`. |
| Free dashboard stuck on *Loading billing state…* | Pre-#162 behaviour. | Same as above. |
| Web `/api/*` 500 | `API_INTERNAL_BASE` wrong at build time, or API asleep. | Vercel → Settings → Environment Variables → redeploy; wait for Render wake. |
| `429` on login/register | Rate limit (10/min, 5/h per IP). | Expected. |
| Paystack webhook not arriving | `PAYSTACK_SECRET_KEY` empty (route is **not registered**, 404), wrong URL, or source IP not in the effective allowlist (Paystack's documented IPs when `PAYSTACK_WEBHOOK_ALLOWED_IPS` is empty). | §7.1. |

---

## 5. Log lines that matter (all secret-free by construction)

| Line | Meaning |
| --- | --- |
| `[startup] API ready on 0.0.0.0:10000 after Nms` | Boot completed; `N` is the whole boot. Phases above it carry per-phase timings. |
| `[startup] migration lock acquired in Nms` | Another process held the migration lock; `N` > 0 means contention during a rolling deploy. |
| `[db] applied N migration(s): …` | Boot applied migrations (expected once per release that ships them). |
| `[db] idle pooled connection error (continuing): <code> <message>` | An idle DB connection was dropped by the server/network; logged and the next query opens a fresh one. **Normal on Neon/poolers.** Many per minute = pooler restarting; not an application fault. |
| `[api] billing is unavailable — <reason>` | Billing composition refused to start (no key, bad mode). Expected when Paystack is not configured. |
| `[api] TWELVE_DATA_API_KEY is not set — market-data ingestion is unavailable (502)` | Market data off. Scanner cannot run. |
| `[notifications] …` / `[scanner] …` | Worker progress with ids and failure categories only. |
| `Unhandled 'error' event` / `ERR_UNHANDLED_ERROR` | **Must not appear** after PR #163. If it does, capture the stack. |

---

## 6. Database operations policy

- **Migrations run at API boot** (`runMigrations`: session advisory lock with a 60 s bounded wait, one transaction per file that also writes the `schema_migrations` row, rollback on failure, SHA-256 drift refusal). A controlled manual run exists: `npm run db:migrate -- --status` (read-only) and `npm run db:migrate` (apply), both needing `DATABASE_URL`. **Never** run either against production as part of a routine deploy — boot does it.
- **New migration:** next zero-padded number (`0041_…`), plain SQL, transaction-safe (no `CONCURRENTLY`, no top-level `BEGIN/COMMIT`), add its expectations to the migrations tests, run `npm run typecheck && npm test`. All 40 current files satisfy this (verified 2026-12-02: contiguous `0001..0040`, no duplicate prefixes, no top-level transaction statements).
- **Backups / recovery:** see `neon-backup-recovery.md`. Off-platform encrypted dumps run nightly via `.github/workflows/neon-r2-backup.yml` (PR #165; §7 there has the restore runbook) **once the owner has set the six secrets and run it once** — until then there is no such backup. **No restore into Neon has ever been performed or evidenced**; Phases 1–3 there (history retention, restore drill into a child branch, snapshot policy) are owner actions. Until a drill is recorded, treat RPO as unknown.
- **Neon free-tier limits:** monthly public network transfer and compute hours. When exhausted, the API fails readiness (`database: down`) — this is an availability event, not data loss. Development stays local-first (embedded PostgreSQL) so that repo work never consumes the allowance.
- **Never:** destructive production migrations, data resets, role/ownership changes, plan changes — without an explicit owner decision recorded in `docs/milestones.md`.

---

## 7. Billing operations (all owner-gated, in order)

The implementation is complete and tested locally; **none of these steps has been performed.** The platform is fail-closed until they are: with no Paystack key the webhook route does not exist (404); the database-identity allowlist ships **empty** (`config/billing/database-identity-allowlist.json`, SHA-256 pinned in `packages/core/src/billing/database-identity.ts`, verified matching); the DBA roles are unprovisioned (migration 0040 grants nothing); FX publication is refused without an approval.

### 7.1 Provider configuration (Render → Environment, owner)
1. `PAYSTACK_SECRET_KEY` = Paystack **test** secret key (prefix `sk_test_`). `PAYSTACK_MODE` stays `test` (default). The key prefix must match the mode; `live` additionally requires explicit mode + matching prefix.
2. `PAYSTACK_WEBHOOK_ALLOWED_IPS` — **optional** (comma- or whitespace-separated IPs or CIDRs). Leave it **empty** (the default): that pins Paystack's documented webhook source addresses (52.31.139.75, 52.49.173.169, 52.214.14.220 — the same set in test and live mode), so a delivery from any other address is refused with 403. Set it only to widen or replace that list (e.g. loopback for local testing); a `/0` entry is refused at boot. The `x-paystack-signature` HMAC check remains the authority either way.
3. Paystack Dashboard → Settings → API Keys & Webhooks → add `https://<api-host>/api/billing/webhook` with the **test** secret.
4. Redeploy; confirm the startup log no longer says `[api] billing is unavailable`.

### 7.2 Sandbox plan provisioning (owner, dry run first)
```
npm run billing:provision:sandbox -- --fx-rate-version <uuid> --by <operator-id> --reason "<text>" --evidence '<json>'          # dry run: validates, writes nothing
npm run billing:provision:sandbox -- --fx-rate-version <uuid> --by <operator-id> --reason "<text>" --evidence '<json>' --apply  # registers the four sandbox epochs + one audit row
```
Requires `DATABASE_URL` to the target database and an FX rate version (see 7.4). Test-mode only; never `billing:provision:live`.

### 7.3 DBA role separation (privileged database operator, owner-authorized)
Run `scripts/billing/fx-approval-roles.sql` **as a privileged operator** (Neon SQL Editor as the project owner). It is idempotent and creates three NOLOGIN group roles — `veltrixeye_fx_approval_owner`, `veltrixeye_fx_approver`, `veltrixeye_fx_publisher` — transfers ownership of the protected approval objects to the owner role, and grants the two duties. Then, as the operator:
```
GRANT veltrixeye_fx_approver  TO "<approver-login>";   -- a person who records approvals
GRANT veltrixeye_fx_publisher TO "<publisher-login>";  -- a DIFFERENT person who publishes
```
One login holding both roles cannot approve and publish its own approval (enforced in the application and in the schema). The application login cannot write rate versions directly.

### 7.4 FX rate publication (approver + publisher, two people)
1. Read-only observation: `npm run billing:fx:source:probe`, `npm run billing:fx:validate` (no writes).
2. Approver records an approval (authenticated as a member of `veltrixeye_fx_approver`) against the **exact** rate fingerprint; it is valid for **one hour** and for **one** publication.
3. Publisher (member of `veltrixeye_fx_publisher`) publishes inside the window. A different rate, an expired approval, a replay, or a publisher equal to the approver is refused.

### 7.5 Database identity allowlist (owner, reviewed change)
Any sandbox/live provisioning run must name an allowlisted database identity. Add an entry to `config/billing/database-identity-allowlist.json` (name, cluster system identifier, environment) **and** update `DATABASE_IDENTITY_ALLOWLIST_SHA256` in `packages/core/src/billing/database-identity.ts` to the new file's SHA-256 (`sha256sum config/billing/database-identity-allowlist.json`) in the same reviewed PR — the tests pin the match. A sandbox entry can never authorize a live write.

### 7.6 Live billing — **not authorized**
`PAYSTACK_MODE=live`, `billing:provision:live`, live plan creation, and real customer charges are out of scope until the owner separately authorizes go-live with a recorded decision.

---

## 8. Trading safety (verified, do not change)

- `users.automation_enabled` is `NOT NULL DEFAULT false`; the composition refuses when the switch is off, when entitlements lack automation, when the kill switch is set, and for any environment other than the profile's own.
- The only MT5 transport constructed anywhere in the application is `DisabledMT5Transport`, whose `submitOrder` throws `unavailable: MT5 transport is not configured; no broker communication was attempted`. No broker credential, bridge or live plan exists. **Live execution is impossible by construction.**
- Paper trading and the scanner run on synthetic data in the test suite (3,967 tests at the Days 3–4 head, including the `1d/3d/1w/1M` scanner fixes).
- Gold v8 remains paused. Do not resume, run, or amend it from this runbook.

---

## 9. Incident handling

1. **Capture first:** Render runtime log (last 200 lines), `/api/health` and `/api/health/ready` bodies, the Render deploy id and SHA, timestamps (UTC).
2. **Classify:** availability (DB down / Neon allowance) · deploy failure (handover timeout) · data (checksum mismatch, failed migration) · billing (webhook, FX approval) · security (suspected credential or allowlist issue).
3. **Stabilise:** redeploy the last verified SHA (Render keeps previous deploys); do not edit migrations; do not change roles or plans mid-incident.
4. **Record:** a new entry in `docs/milestones.md` with the evidence categories kept separate (implemented / tested / deployed / externally verified / blocked).

## 10. Account recovery & e-mail verification (Batch 2)

Read [account-recovery.md](./account-recovery.md) first. Owner-only steps,
none of which this repository change performs:

1. **Before deploy:** nothing to configure — `RESEND_API_KEY`,
   `NOTIFICATION_FROM` and `PUBLIC_APPLICATION_ORIGIN` are already set on
   Render. Confirm `RESEND_BASE_URL` is **not** set (production boot refuses a
   custom value).
2. **After deploy:** `/api/health/ready` must report 43/43 migrations
   (`0043_legal_consents_and_data_requests.sql` applied: additive — two new tables (`legal_document_consents`, `account_data_requests`) with check constraints and triggers; no existing row is rewritten).
3. **Smoke test (team mailbox only):** `/forgot-password` → mail from the
   verified sender → `/reset-password#token=…` (token in the URL fragment) →
   new password works, other devices signed out. Registration → verification
   mail → `/verify-email#token=…`
   → Settings shows **Verified**. Opening the same link again shows
   "Already verified".
4. **If reset mail does not arrive:** Render log, grep `account-email`.
   `unavailable` → e-mail adapter not registered; `failed category=permanent`
   → Resend rejected (sender domain / recipient); `failed … retryable` after
   the retry → transient, ask the user to request again after 60 s. Never
   paste the token or the address into a ticket.
5. **A user locked out with an unverified address** is not a thing: verification
   is not an access gate. Reset their password through the normal flow.
6. **Abuse:** per-IP and per-account limits are the first line; audit rows
   `auth.password_reset_requested` with `metadata.link = throttled` show
   accounts being hammered. There is no manual token invalidation endpoint —
   a password change revokes reset links; a new verification request revokes
   older verification links.

---

## 11. Reading a red Monitoring run (added 2026-12-08, Batch C)

A red `Monitoring` run on the Actions tab is **a request for attention, not a
diagnosis**. In 2026-12 it failed on 12-06, 12-07 and 12-08 while nothing about
the website, API or database was actually wrong (12-08: the only failing check
was `backup_schedule=missed`, raised because GitHub `schedule:` had not
delivered the 02:00 tick yet; the backup ran at 12:50 and passed everything).

**What exit code 1 means after #185** (`scripts/monitoring/lib.mjs`,
`run-checks.mjs`): at least one check was `fail`/`missed` **and** its report was
not confirmed delivered — no API response accepted the report and no direct
fallback send was confirmed by every configured provider. A failing check
*with confirmed delivery* is labelled advisory and stays green. If reporting is
unconfigured (today's state), every failing check fails the job — deliberately,
as a last-resort signal.

**Triage order (owner-run; Arena has no production access):**

| # | Question | Where |
| --- | --- | --- |
| 1 | Which check failed — `website`, `api_ready`, `backup_schedule`, `backup_workflow`, `backup_r2_upload`, `backup_rehearsal`? | The run's **Summary** tab (`renderSummary` output) or job log |
| 2 | If `backup_*`: did the backup run today at all? | `gh run list -R shadrachampah123/veltrixeye --workflow neon-r2-backup.yml --limit 3` |
| 3 | If `website`/`api_ready`: are they actually down? | Bounded read-only probe **only with explicit authorization** — see `docs/deployment.md` gate. A red prober alone proves nothing about either. |
| 4 | Was a report delivered anywhere (API endpoint, Resend/WhatsApp)? | Run log lines `report delivered to API` / `direct fallback:` |
| 5 | Is this the known 03:00–12:00 dead window before a late tick? | Compare now with the last successful backup run; if < 10 h late, this is expected (see below) |

**The 2026-12-08 case study (all facts verified against run metadata):**

- 12-05/12-06/12-07 ticks delivered at 10:15 / 09:56 / 10:59 UTC (~8–9 h late).
- 12-08: no tick by 07:03 → probes at 07:03 (and earlier) reported
  `backup_schedule=missed`; exit 1 because delivery is unconfigured.
- 12-08 12:50:20Z: the tick landed (run `48063757078`, full pipeline green).
- 12-08 14:07: `#185` merged: missed-backup deadline moved to 12:00 UTC;
  failing checks may never pass silently; dedupe only on confirmed delivery.
- After #185, any day the tick has not arrived by 12:00 the prober correctly
  reports `missed` — and, with reporting configured, *re-reports every probe
  until a backup succeeds*. An unconfigured `MONITORING_REPORT_TOKEN`/alert
  path therefore converts to a red Actions run you must look at; it does not
  page anyone.

**Never conclude a customer-facing impact from a red Monitoring run without
steps 1–3 above.** If the API is confirmed down, escalate to §4 of this
runbook; if the backup is genuinely late (past 12:00, no run), the owner may
dispatch `neon-r2-backup.yml` manually (`gh workflow run neon-r2-backup.yml`)
— an owner action, not this repository's, and not done by any automation in
this pass.
