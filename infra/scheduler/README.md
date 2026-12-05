# VeltrixEye external scheduler (Cloudflare Worker, Free plan)

Free-tier replacement for GitHub Actions `schedule` delivery, and a keep-alive
for the Render free API instance. Rationale, options considered and the
Render/internal-endpoint analysis: [`docs/operations-scheduling.md`](../../docs/operations-scheduling.md).

## What it does (UTC)

| cron | action | effect |
|---|---|---|
| `*/10 * * * *` | `GET <API_HEALTH_URL>` then `POST …/workflows/monitoring.yml/dispatches` | keeps the Render instance awake (it sleeps after ~15 min without inbound traffic) so the in-process scanner/notification tickers keep running; produces one Monitoring run |
| `0 2 * * *` | `POST …/workflows/neon-r2-backup.yml/dispatches` | one encrypted Neon backup run (the workflow's own `concurrency` serialises it with any GitHub-scheduled run) |
| `0 4 * * *` | `GET …/workflows/neon-r2-backup.yml/runs?per_page=5` | dead-man's switch: if no run concluded `success` in the last 26 h, `GET DEAD_MANS_SWITCH_FAIL_URL` (when configured) |

The GitHub `schedule:` entries remain in both workflows as a fallback; an extra run is harmless (Monitoring has `concurrency: monitoring` with cancel-in-progress; the backup has `concurrency: neon-r2-backup`).

## One-time setup (owner; ~15 minutes, $0)

1. **Fine-grained personal access token** (GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens):
   * Resource owner: your account; **Repository access: only `shadrachampah123/veltrixeye`**.
   * Permissions → Repository: **Actions: Read and write**, **Metadata: Read-only** (mandatory). Nothing else.
   * Expiration: 90 days (rotate by repeating step 3).
   * The token's user must have write access to the repository (required for `workflow_dispatch`).
2. **Create the Worker**: from `infra/scheduler/`, run `npx wrangler deploy` (the committed `wrangler.toml` is complete; it contains no secrets). Log in with `npx wrangler login` when prompted. The same Cloudflare account that owns the R2 backup bucket is fine; Workers Free needs no payment method.
3. **Set secrets** (prompted, never written to disk):
   ```bash
   npx wrangler secret put GITHUB_TOKEN
   npx wrangler secret put DEAD_MANS_SWITCH_FAIL_URL   # optional
   ```
4. **Dead-man's switch (optional, recommended)**: create a free healthchecks.io check ("Cron", schedule `0 2 * * *`, grace ≈ 4 h) and put its `/fail` URL into `DEAD_MANS_SWITCH_FAIL_URL`. Also set the repository secrets `BACKUP_DEAD_MANS_SWITCH_URL` (success ping) and `BACKUP_DEAD_MANS_SWITCH_FAIL_URL` on the backup workflow so the job itself pings on success/failure; the Worker's 04:00 check then only covers a job that never started.
5. **Deploy**: `cd infra/scheduler && npx wrangler deploy`. Note the printed `workers.dev` URL — it only answers `{"status":"ok","service":"veltrixeye-scheduler"}`.
6. **Verify** (within ~15 minutes; trigger propagation is not instant):
   * Cloudflare dashboard → Workers → `veltrixeye-scheduler` → Settings → Trigger Events → **View events**: invocations appear every 10 minutes; a red invocation means a tick reported a failure (expand the log line: `results[].detail` says what).
   * `gh run list --workflow monitoring.yml --limit 3` → `workflow_dispatch` runs every ~10 minutes with actor = the PAT's user.
   * Next day: a `workflow_dispatch` backup run at ~02:00 UTC, and the healthchecks.io check green.
   * Render: `/api/health` `uptime` keeps growing past 15 minutes during quiet periods (it resets only on deploys).

## Permissions and security

| item | value | why |
|---|---|---|
| PAT scope | single repository; Actions RW + Metadata RO | the minimum for `workflow_dispatch` and run listing; cannot read code, secrets or issues |
| storage | Cloudflare Worker secret (encrypted at rest) | never in the repository, logs or `wrangler.toml` |
| Render API | **no credential at all** — one unauthenticated GET on `/api/health` | the internal worker endpoints stay unexposed; no token leaves Render |
| logs | action names, HTTP statuses, durations | never a token, never a capability URL, never a response body |
| cost | Workers Free: 100k requests/day, 5 cron triggers/account, 10 ms CPU per run | 3 triggers used; each tick is 1–2 `fetch` calls (waiting does not count as CPU) |

Rotate the PAT before it expires (repeat step 3 and `npx wrangler secret put GITHUB_TOKEN`).

## Limitations

* Cron Triggers are UTC, take up to 15 minutes to propagate, and do **not** retry a failed tick — the next one is the retry (10-minute cadence).
* **GitHub Actions minutes:** 144 Monitoring dispatches a day are free because this repository is **public** (Actions is free on standard runners for public repositories). If the repository ever becomes private, that cadence would exceed the Free plan's monthly minutes — reduce the Monitoring trigger to hourly before flipping visibility.
* Each Monitoring run saves a tiny Actions cache entry (`monitoring-dedupe-<run id>`); GitHub evicts the least-recently-used entries beyond the 10 GB repository limit, so no housekeeping is needed.
* The free tier sleeps nothing on Cloudflare's side, but a Render outage or deploy restart still pauses scans/delivery until the instance is back (the next keep-alive wakes it).
* Keep-alive counts as inbound traffic for Render's sleep timer only; it does not change the free plan's 750 instance-hours/month (one always-on instance ≈ 730 h).

## Alternatives (also free)

* **cron-job.org** (or any HTTP cron): one job every 10 minutes → `POST https://api.github.com/repos/shadrachampah123/veltrixeye/actions/workflows/monitoring.yml/dispatches` with the same headers the Worker sends, plus a plain GET keep-alive job. Same PAT, stored in that service instead of Cloudflare.
* **UptimeRobot** free: HTTP keyword monitor on `/api/health` every 5 minutes — keep-alive only; does not dispatch workflows.

## Rollback

`npx wrangler delete` (or remove the `[triggers]` block and redeploy). GitHub `schedule:` keeps running as before; nothing in the repository or on Render depends on the Worker.
