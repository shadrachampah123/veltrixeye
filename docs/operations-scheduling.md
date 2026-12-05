# Operations: external scheduling, free-tier keep-alive and branch protection

Status: **implemented in the repository, not yet activated** — every piece is
inert until the owner completes the setup in
[`infra/scheduler/README.md`](../infra/scheduler/README.md). Nothing here
changes Render, production environment variables, secrets or billing.

## 1. The two problems

| problem | evidence | consequence |
|---|---|---|
| GitHub Actions `schedule` events are delivered late or dropped | Monitoring workflow (`*/10 * * * *`) registered 2026-12-05 12:05 UTC: **0 scheduled runs** in 8 h; the only `schedule` run repo-wide (Neon backup, `0 2 * * *`) started at 10:15 UTC, 8 h 15 m late; GitHub documents delays at high load and that queued runs may be dropped, with no "missed" state in the UI | the external prober never runs on its own; a dropped backup tick is **silent** (no run, no log, no notification) |
| Render free instances spin down after ~15 min without inbound traffic (`render.yaml` `plan: free`; `deployment.md` "Free instance caveats") | scanner and notification workers are **in-process tickers** (`apps/api/src/server.ts`, `scanner-worker.ts:204`, 60 s notification worker) | while the instance sleeps: no scans, no alert e-mails, no outbox delivery until something wakes it |

Both are solved without paid infrastructure by one tiny external scheduler
plus a keep-alive.

## 2. Options considered

| option | cost | keeps GitHub Actions as executor? | verdict |
|---|---|---|---|
| GitHub `schedule:` (status quo) | $0 | yes | **insufficient** — observed late/dropped delivery |
| **Cloudflare Worker + Cron Triggers (Free)** calling `workflow_dispatch` and a keep-alive GET | $0 (100k req/day, 5 cron triggers/account, 10 ms CPU per tick) | yes | **recommended** — same account already owns the R2 backup bucket; no new vendor |
| cron-job.org (or any HTTP cron) calling the same GitHub endpoint | $0 | yes | valid alternative; token stored in that service instead of Cloudflare |
| UptimeRobot free monitor on `/api/health` | $0 | n/a | keep-alive only — fine as a second keep-alive, does not dispatch workflows |
| Vercel Cron (Hobby) calling a Vercel function that dispatches | $0 | yes | not suitable for a 10-minute cadence on Hobby (once-per-day precision); more code in `apps/web` for no gain |
| Render Cron Job | paid | no | excluded by decision (Render stays free) |
| Trigger the internal worker endpoints (`/api/internal/scanner/run`, `/notifications/messages/run`) from outside | $0 | n/a | **not recommended** — see §4; the keep-alive achieves the same without exposing a credential |

## 3. Design

```
Cloudflare Worker "veltrixeye-scheduler" (infra/scheduler/worker.mjs, Free plan)
  */10 * * * *  GET https://veltrixeye-api.onrender.com/api/health      → Render stays awake → in-process tickers keep running
                POST …/actions/workflows/monitoring.yml/dispatches        → one Monitoring run (workflow_dispatch)
  0 2 * * *     POST …/actions/workflows/neon-r2-backup.yml/dispatches    → one backup run (concurrency: neon-r2-backup serialises with any scheduled run)
  0 4 * * *     GET  …/actions/workflows/neon-r2-backup.yml/runs           → dead-man's switch: no success in 26 h → GET DEAD_MANS_SWITCH_FAIL_URL
```

* GitHub `schedule:` entries stay in both workflows as a fallback. Duplicate
  runs are harmless: Monitoring has `concurrency: monitoring` (cancel-in-progress),
  the backup has `concurrency: neon-r2-backup` (queued, never parallel).
* **Backup dead-man's switch, two layers:** (a) the backup job itself pings
  `secrets.BACKUP_DEAD_MANS_SWITCH_URL` on success and
  `secrets.BACKUP_DEAD_MANS_SWITCH_FAIL_URL` on failure (new optional steps in
  `neon-r2-backup.yml`; no-op while unset) — this is the only signal that does
  not depend on GitHub's schedule *or* on the Monitoring workflow having run;
  (b) the Worker's 04:00 check covers a job that never started.
* **Permissions:** one fine-grained PAT — this repository only, **Actions:
  Read and write**, Metadata: read (mandatory). Stored as a Worker secret
  (`wrangler secret put GITHUB_TOKEN`), never committed. The Worker's only
  Render call is the unauthenticated `GET /api/health`; **no Render credential
  exists in the Worker**.
* **Logs:** action names, HTTP statuses and durations only — never a token,
  capability URL or response body. A failed tick rejects its `waitUntil`
  promise so the Cloudflare dashboard shows the Cron Event in red.
* **Cost:** $0 — Cloudflare Workers Free, and GitHub Actions on standard runners is free for **public** repositories. Caveat: 144 Monitoring dispatches a day would not fit a private repository's Free-plan minutes; if visibility changes, drop the Monitoring trigger to hourly first. **Rollback:** `npx wrangler delete` — GitHub `schedule:` continues.
* **Backup dead-man's-switch pings are non-fatal:** a ping service outage produces a `::warning::`, never a failed job, because the Monitoring prober classifies the backup by job conclusion (a failed ping must not turn a successful backup into `backup_workflow = fail`).

Setup, verification and rotation: [`infra/scheduler/README.md`](../infra/scheduler/README.md).
Tests: `npm run test:scheduler` (pure decision table with a fake `fetch`; also
part of `npm test`).

## 4. Keeping the workers alive on Render Free — assessment

### 4.1 Recommended: keep-alive GET every 10 minutes
A single unauthenticated `GET /api/health` every 10 minutes is below Render's
~15-minute idle threshold, so the instance — and with it the in-process
scanner ticker (default every 5 min, `SCANNER_INTERVAL_MS`) and the
notification worker (every 60 s) — keeps running unchanged. It needs **no
code change in the API, no credential anywhere, no new network surface**
(the health endpoint is already public and read-only).

What it guarantees / does not:

| aspect | with keep-alive |
|---|---|
| Idle spin-down | prevented |
| Deploys / Render restarts | instance restarts (~1 min); the ticker resumes on boot; the next keep-alive wakes it if it slept |
| Render outage | nothing runs until Render is back; pending e-mails are delivered on the next worker tick (outbox backoff, 5 attempts) |
| Instance-hours | Render free allowance is 750 h/month; one always-on instance is ≈ 730 h — within the allowance, but **no headroom for a second instance** |
| Cost | $0 |

### 4.2 Alternative considered: external trigger of the internal worker endpoints
`POST /api/internal/scanner/run` was built as a "sleep-safe external scheduler
trigger" (`routes/scanner.ts` route table). It is **safe by construction**:

| property | how it holds |
|---|---|
| authentication | 404 unless `SCANNER_WORKER_TOKEN` / `NOTIFICATION_WORKER_TOKEN` is set; `x-veltrixeye-worker-token` compared in constant time over SHA-256 digests; per-IP limit 30/min |
| idempotency | a trigger while a scan is running returns `200 {skipped: true}` (advisory lock); the notification `run` endpoint performs one bounded claim-and-deliver pass — repeating it delivers nothing new |
| concurrency protection | PostgreSQL advisory lock around the scan; `consecutive_failures`/lease (`SCANNER_LEASE_MS`, default 30 min) bound a crashed run |
| duplicate scans | the lock plus `scanner_runs` lease make two overlapping system scans impossible; two sequential triggers inside one interval produce two scans (harmless, but wasteful) |
| missed-execution recovery | the route recovers stale runs first (`recoverStaleRuns`), then runs one cycle — there is no "catch-up burst" after a sleep |
| notification retries | outbox semantics: 5 attempts, 30 s base backoff, 1 h cap, 60 s worker interval; failures never lose a job (dead-letter after the last attempt) |
| operational cost | $0 |

It is **still not the recommendation**, because it requires placing the worker
token — which also authorises `broadcast`, `replay` and `maintenance` — in a
third-party scheduler, and because the first request to a sleeping instance
wakes it but can itself time out. The keep-alive gives the same availability
with zero credentials. Keep this path as the documented fallback if a future
requirement needs *exact* scan timing instead of "the ticker runs whenever
the process is awake".

### 4.3 Owner decision needed
Approve the Worker setup (§3) and the keep-alive cadence (10 min). If a second
always-on instance is ever needed, Render Free's 750 h/month cannot hold two —
that is the point at which a paid plan becomes necessary; it is not necessary
for one instance.

## 5. Verifying branch protection on `main` (owner; read-only)

Arena's token cannot read branch protection (403 "Resource not accessible by
integration"), so the owner verifies from the UI or with an admin token:

**UI** — GitHub → `shadrachampah123/veltrixeye` → **Settings → Branches**:
`main` should have a rule (classic protection or a ruleset) with:
* **Require a pull request before merging** → *Required approvals: ≥ 1*,
  *Dismiss stale approvals* on; this is what blocks direct pushes.
* **Require status checks to pass before merging** → required: **`test (Node 22, ubuntu, embedded-postgres)`** and **`e2e (real-process journey, Node 22, ubuntu, embedded-postgres)`** (the latter is new in this batch; make it required once its first run is green), *Require branches to be up to date* on.
* **Do not allow bypassing the above settings** (include administrators) — otherwise a token with admin rights can push to `main` directly.
**Settings → Rules → Rulesets** does the same job; one mechanism is enough.

**CLI** (needs an admin token; read-only queries):
```bash
gh api repos/shadrachampah123/veltrixeye/branches/main/protection \
  --jq '{checks: .required_status_checks.contexts, reviews: .required_pull_request_reviews.required_approving_review_count, enforce_admins: .enforce_admins.enabled}'
gh api repos/shadrachampah123/veltrixeye/rulesets --jq '.[] | {name, enforcement, target}'
```
Expected: `checks` contains both job names, `reviews >= 1`, `enforce_admins: true`
(or equivalent ruleset with `enforcement: active`). Then confirm empirically:
a direct `git push origin main` must be rejected by the server.

## 6. Pending owner decisions

1. Create the fine-grained PAT (Actions RW, this repo only) and the Worker secrets; deploy the Worker — `infra/scheduler/README.md`.
2. Optional: healthchecks.io check + the two backup repository secrets for the dead-man's switch.
3. Branch protection: enable/verify per §5; add the `e2e` check as required.
4. Keep GitHub `schedule:` as the fallback (recommended) or remove it once the Worker has run reliably for a week (removing it eliminates the occasional 8-hour-late duplicate run).
