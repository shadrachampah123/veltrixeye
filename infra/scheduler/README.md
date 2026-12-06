# VeltrixEye external scheduler (Cloudflare Worker, Free plan)

Free-tier replacement for GitHub Actions `schedule` delivery, and a keep-alive
for the Render free API instance. Rationale, options considered and the
Render/internal-endpoint analysis: [`docs/operations-scheduling.md`](../../docs/operations-scheduling.md).

**Status: implemented, not activated.** Nothing runs until the owner completes
the setup below. Activating the keep-alive changes how fast the Neon Free
compute-hour and data-transfer allowances are consumed — read "Before
activation" first.

## What it does (UTC)

| cron | action | effect |
|---|---|---|
| `*/10 * * * *` | `GET <API_HEALTH_URL>` (bounded by `KEEPALIVE_TIMEOUT_MS`, default 60 s), then `POST …/workflows/monitoring.yml/dispatches` | keeps the Render instance awake (it sleeps after ~15 min without inbound traffic) so the in-process scanner/notification tickers keep running; produces one Monitoring run |
| `0 2 * * *` | `POST …/workflows/neon-r2-backup.yml/dispatches` | one encrypted Neon backup run (the workflow's own `concurrency` serialises it with any GitHub-scheduled run) |
| `0 4 * * *` | `GET …/workflows/neon-r2-backup.yml/runs?per_page=5` | dead-man's switch: if no run concluded `success` in the last **24 h**, `GET DEAD_MANS_SWITCH_FAIL_URL` (when configured) |

Why the window is 24 h and not "24 h + 2 h grace": backups finish about a
minute after the 02:00 schedule, so at the 04:00 check yesterday's success is
already ~26 h old. A 26 h window would still count it as recent and a single
missed day would never be reported (the check would only fire after two
consecutive misses, and never if the job resumed meanwhile). With 24 h only a
run that finished after 04:00 UTC yesterday satisfies the check — in
practice today's. `worker.test.mjs` pins this scenario.

The GitHub `schedule:` entries remain in both workflows as a fallback; an
extra Monitoring run is harmless (it has `concurrency: monitoring` with
cancel-in-progress; the backup has `concurrency: neon-r2-backup`, so two
backup runs are serialised, never parallel — but see "Database egress and
backup duplication" below: a duplicate backup is *not* free).

Every tick logs one JSON line (action names, HTTP statuses, durations — never
a token, a capability URL or a response body). A failed tick rejects its
`waitUntil` promise, so the Cloudflare dashboard shows the Cron Event in red.
That includes an unknown cron expression (wrangler.toml and `worker.mjs`
disagree → "no handler … nothing was done") and a keep-alive that did not
answer within `KEEPALIVE_TIMEOUT_MS` ("no answer within … ms").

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
4. **Dead-man's switch (optional, recommended)**: create a free healthchecks.io check ("Cron", schedule `0 2 * * *`, grace ≈ 4 h) and put its `/fail` URL into `DEAD_MANS_SWITCH_FAIL_URL`. Also set the repository secrets `BACKUP_DEAD_MANS_SWITCH_URL` (success ping) and `BACKUP_DEAD_MANS_SWITCH_FAIL_URL` on the backup workflow so the job itself pings on success/failure; the Worker's 04:00 check then covers a job that never started (and, with healthchecks.io unconfigured, is the only layer).
5. **Deploy**: `cd infra/scheduler && npx wrangler deploy`. Note the printed `workers.dev` URL — it only answers `{"status":"ok","service":"veltrixeye-scheduler"}`.
6. **Verify** (within ~15 minutes; trigger propagation is not instant):
   * Cloudflare dashboard → Workers → `veltrixeye-scheduler` → Settings → Trigger Events → **View events**: invocations appear every 10 minutes; a red invocation means a tick reported a failure (expand the log line: `results[].detail` says what).
   * `gh run list --workflow monitoring.yml --limit 3` → `workflow_dispatch` runs every ~10 minutes with actor = the PAT's user.
   * Next day: a `workflow_dispatch` backup run at ~02:00 UTC, and the healthchecks.io check green.
   * Render: `/api/health` `uptime` keeps growing past 15 minutes during quiet periods (it resets only on deploys).

## Before activation: free-tier capacity checks (owner; read-only, ~10 minutes)

The keep-alive keeps the API process awake, and the process polls Neon every
60 s (notification worker, `NOTIFICATION_WORKER_INTERVAL_MS=60000`), every 5 min
(scanner, `SCANNER_INTERVAL_MS=300000`) and every 15 min (candle ingestion).
Neon suspends its compute after 5 minutes without a query; today, with the
instance asleep most of the time, that scale-to-zero is what keeps the Neon
Free allowances almost untouched. An always-awake instance removes it.

| check | where | why |
|---|---|---|
| Neon **plan**, compute size (min/max CU, autoscaling) and **month-to-date CU-hours** | Neon → Project → Usage / Settings | Neon's current Free plan includes **100 CU-hours per project per month** (CU-hours = CU × active hours; 0.25 CU running 24/7 is ≈ 6 CU-hours a day, ≈ 180 a month — exhausted around the middle of the month, earlier if autoscaling goes above 0.25 CU). The legacy Free plan lists 191.9 compute hours, which fits 0.25 CU 24/7 and nothing more. **When the allowance is used up, Neon suspends the compute until the next billing period** — the API then fails readiness (`database: down`): a full outage, worse than the spin-down this Worker fixes. |
| Neon **data transfer** month-to-date (Free: 5 GB per month; it was 100 % exhausted on 2026-11-14, see `docs/deployment.md`) | Neon → Project → Usage | an awake instance reads continuously (scanner fetch-through, candle cache), and every backup `pg_dump` downloads the database over the public endpoint; all of it is egress. |
| Twelve Data plan **daily credit allowance** vs the always-on demand | provider dashboard / `docs/provider-licensing.md` | the scheduled ingestion warm cycle runs every 15 min (`INGESTION_MIN_INTERVAL_MS=900000`) with up to 8 provider requests per cycle (`INGESTION_MAX_REQUESTS_PER_CYCLE=8`) → **up to 768 requests a day**, plus scanner fetch-through misses. A sleeping instance used a fraction of that. |
| R2 bucket usage (Free: 10 GB) | Cloudflare → R2 | while both the Worker (`0 2 * * *`) and GitHub `schedule:` fire, there are **two dumps a day**; with 30-day retention that is up to 60 objects. |

Record the numbers (plan, CU size, CU-hours and transfer month-to-date, the
provider's daily limit) next to the activation date. If the Neon projection
already exceeds the allowance, **do not activate the `*/10` trigger**; raise
the trade-off with the owner first (see "Downstream free-tier budgets" below).

## After activation: inspect usage after 24 hours and after 7 days

* **After 24 h** — Neon → Usage: compute should read ≈ 6 CU-hours for the day
  at 0.25 CU (more if autoscaling went higher); multiply by 30 and compare
  with the monthly allowance. Note the day's data transfer. Compare Twelve
  Data's daily consumption with the plan's limit. If the projection exceeds
  an allowance, disable the keep-alive (`*/10` trigger) until the owner has
  decided — Monitoring then falls back to GitHub `schedule:`; the backup
  dispatch and the 04:00 check keep running.
* **After 7 d** — re-read the same numbers, confirm the trend is linear (no
  leaks such as a growing scan window), confirm one backup run per day (two
  while `schedule:` remains) and that the healthchecks.io check is green.
* Watch for `no answer within … ms` keep-alive lines (the instance was asleep
  or deploying) and for red `no handler for "…"` lines (wrangler.toml and the
  code disagree — fix before anything else).

## Downstream free-tier budgets (what the keep-alive changes, and the options)

| budget | before (instance sleeps) | after (always awake) | if exceeded |
|---|---|---|---|
| Neon compute hours (Free: 100 CU-hours/project/month; legacy 191.9 h) | near zero — compute scales to zero between rare requests | ≈ CU × 24 h/day continuously, because the 60 s notification poll never lets it suspend | Neon suspends the compute until the next billing period → API down |
| Neon data transfer (Free: 5 GB/month) | low | continuous reads + one (or two) `pg_dump` downloads a day | Neon suspends the compute until the next billing period → API down |
| Twelve Data credits | low | up to 768 warm-cycle requests/day + fetch-through misses | market-data routes answer 429/502 until the next day |
| Render instance hours (Free: 750 h/month) | low | ≈ 730 h — fits one instance, no headroom for a second | Render pauses the service until the next month |
| GitHub Actions minutes | `schedule:` only | 144 Monitoring runs/day | free while the repository is **public**; otherwise drop the Monitoring trigger to hourly first |

Options if a projection does not fit — **each is an owner decision, none is
done by this repository change**: lengthen the API's own polling
(`NOTIFICATION_WORKER_INTERVAL_MS`, a production environment change that lets
Neon scale to zero between polls at the price of slower delivery); lower the
ingestion cadence or per-cycle request cap (`INGESTION_*`, fewer provider
credits at the price of staler candles); remove the backup's GitHub
`schedule:` so only one dump runs per day; or a paid Neon plan (paid
infrastructure — requires explicit approval).

## Permissions and security

| item | value | why |
|---|---|---|
| PAT scope | single repository; Actions RW + Metadata RO | the minimum for `workflow_dispatch` and run listing; cannot read code, secrets or issues |
| storage | Cloudflare Worker secret (encrypted at rest) | never in the repository, logs or `wrangler.toml` |
| Render API | **no credential at all** — one unauthenticated GET on `/api/health` | the internal worker endpoints stay unexposed; no token leaves Render |
| logs | action names, HTTP statuses, durations | never a token, never a capability URL, never a response body |
| cost | Workers Free: 100k requests/day, 5 cron triggers/account, 10 ms CPU per run | 3 triggers used; each tick is 1–2 `fetch` calls (waiting does not count as CPU) |

Rotate the PAT before it expires (repeat step 3 and `npx wrangler secret put
GITHUB_TOKEN`). An expired PAT makes every Monitoring dispatch fail (red
ticks); Monitoring then silently depends on GitHub's unreliable `schedule:`
again, while the backup is still covered by the dead-man's switch.

## Limitations

* Cron Triggers are UTC and do **not** retry a failed tick — the next one is the retry (10-minute cadence). Only the *propagation* of trigger changes is documented to take up to 15 minutes; firing delay is not guaranteed either way, and a tick delayed by more than ~5 minutes would let the instance sleep until the next one (the Monitoring probes hit the API too and act as a second keep-alive).
* **Neon scale-to-zero is indirectly disabled** by the keep-alive (the awake process polls every 60 s). See "Downstream free-tier budgets": this is the largest cost of the design, and it is paid out of Neon's Free allowances, not in dollars.
* **GitHub Actions minutes:** 144 Monitoring dispatches a day are free because this repository is **public** (Actions is free on standard runners for public repositories). If the repository ever becomes private, that cadence would exceed the Free plan's monthly minutes — reduce the Monitoring trigger to hourly before flipping visibility.
* **Database egress and backup duplication:** while GitHub `schedule:` stays on the backup workflow alongside the Worker's 02:00 dispatch, two dumps run per day — twice the Neon egress and twice the R2 objects. The duplicates are serialised (never parallel), so they are safe, but they are not free; remove the backup's `schedule:` once the Worker has proven reliable for a week (owner decision). Keep Monitoring's `schedule:` — a duplicate probe is harmless.
* Each Monitoring run saves a tiny Actions cache entry (`monitoring-dedupe-<run id>`); GitHub evicts the least-recently-used entries beyond the 10 GB repository limit, so no housekeeping is needed.
* The free tier sleeps nothing on Cloudflare's side, but a Render outage or deploy restart still pauses scans/delivery until the instance is back (the next keep-alive wakes it; the waking request may take ~1 min, which the 60 s bound accommodates).
* Keep-alive counts as inbound traffic for Render's sleep timer only; it does not change the free plan's 750 instance-hours/month (one always-on instance ≈ 730 h).
* A keep-alive timeout, an unknown cron expression, a missing token or an unreadable run listing all produce a **red** Cron Event on purpose; a missing success ping never fails the backup job itself.

## Alternatives (also free)

* **cron-job.org** (or any HTTP cron): one job every 10 minutes → `POST https://api.github.com/repos/shadrachampah123/veltrixeye/actions/workflows/monitoring.yml/dispatches` with the same headers the Worker sends, plus a plain GET keep-alive job. Same PAT, stored in that service instead of Cloudflare.
* **UptimeRobot** free: HTTP keyword monitor on `/api/health` every 5 minutes — keep-alive only; does not dispatch workflows. (It has the same Neon scale-to-zero consequence.)

## Rollback

`npx wrangler delete` (or remove the `[triggers]` block and redeploy). GitHub `schedule:` keeps running as before; nothing in the repository or on Render depends on the Worker.
