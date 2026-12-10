# VeltrixEye external scheduler (Cloudflare Worker, Free plan)

This Worker is prepared for a **bounded-wake** design. The repository change
does not deploy the Worker, change Cloudflare settings, create secrets, or
activate cron triggers. Do not deploy until the owner completes the setup and
explicitly authorizes activation.

Rationale and trade-offs: [`docs/operations-scheduling.md`](../../docs/operations-scheduling.md).

## What it does (UTC)

| cron | action | effect |
|---|---|---|
| `*/15 * * * *` | POST `/api/internal/scanner/run` with `SCANNER_WORKER_TOKEN`, then dispatch `monitoring.yml` | wakes Render only for one bounded delivery batch and one advisory-locked scanner cycle; Render can sleep between ticks |
| `0 2 * * *` | dispatch `neon-r2-backup.yml` | requests the encrypted Neon backup |
| `0 4 * * *` | read recent backup workflow runs | if none succeeded in the last 24 h, ping the optional dead-man's-switch fail URL |

The API route already implements the bounded work: it drains one bounded
notification outbox batch and runs one scanner cycle under advisory lock. It
uses the single `SCANNER_WORKER_TOKEN` header
(`x-veltrixeye-worker-token`). **Do not put `NOTIFICATION_WORKER_TOKEN` in
Cloudflare**; the API route does not require it for this combined operation.
The route returns 404 when the server-side scanner token is not configured.

The 24 h backup window is deliberate. At the 04:00 UTC check, yesterday's
02:00 backup is already about 26 h old; a 26 h window could miss one skipped
backup day. A 24 h window requires a success from today's run.

GitHub `schedule:` entries remain as fallback. Duplicate backup dispatches
are serialized by the workflow concurrency group but still consume egress;
do not remove the GitHub schedule until the Worker has demonstrated reliable
operation and the owner approves that change.

## Required secrets

Set these only through Wrangler's secret prompt, never in `wrangler.toml`,
source files, command-line arguments, or logs:

- `GITHUB_TOKEN`: fine-grained PAT restricted to this repository, Actions
  read/write and Metadata read-only; used for workflow dispatch and run listing.
- `SCANNER_WORKER_TOKEN`: the same strong random value configured as the API's
  `SCANNER_WORKER_TOKEN` environment secret on Render. It is sent only in the
  `x-veltrixeye-worker-token` header to the fixed internal scanner route.
- `DEAD_MANS_SWITCH_FAIL_URL`: optional healthchecks.io fail capability URL.

No `NOTIFICATION_WORKER_TOKEN`, database credential, market-data key, or
Render API credential belongs in this Worker.

## Owner activation procedure (NOT part of this PR)

1. Confirm the Render API has a strong `SCANNER_WORKER_TOKEN` configured.
   Do not paste it into GitHub, chat, or a committed file.
2. In `infra/scheduler/`, set the Cloudflare secret interactively:
   `npx wrangler secret put SCANNER_WORKER_TOKEN`.
3. Confirm the existing `GITHUB_TOKEN` and optional dead-man secret are set.
4. Review the cron list and explicitly approve deployment; only then run
   `npx wrangler deploy`. Trigger propagation can take about 15 minutes.
5. Inspect Cloudflare Cron Events and GitHub Actions dispatch runs. Confirm
   scanner/notification worker liveness through `/api/health`, and check Neon
   compute hours and transfer after 24 hours and again after 7 days.
6. If the Worker reports missing token, 401/404, timeout, or scanner failure,
   do not treat the tick as healthy. GitHub `schedule:` remains the fallback.

## Capacity and latency

This design removes the permanent 10-minute health GET. A successful tick
wakes the Render API for a bounded scanner/delivery operation; Render's idle
window can then elapse and Neon can suspend after its configured idle period.
The exact compute cost depends on cold-start time, scan duration, autoscaling,
and user traffic. The earlier 10–25 CU-hours/month estimate is a planning
estimate, **not a measured guarantee**. Verify actual Neon usage after
activation before relying on the Free allowance.

The trade-off is up to 15 minutes of scheduled scanner/notification latency
instead of the previous always-awake in-process polling cadence. Monitoring
workflow dispatch remains on the same 15-minute tick. The backup and
04:00 dead-man's-switch schedules are unchanged.

## Security and observability

- Scanner endpoint is protected by the existing constant-time token check and
  per-IP rate limit.
- Worker sends only `SCANNER_WORKER_TOKEN` to the internal scanner route.
- Logs contain action names, HTTP status and safe detail only; never tokens,
  response bodies, or capability URLs.
- Missing secrets, non-2xx responses, timeouts, unknown cron expressions, and
  unreadable backup history make the Cron Event fail visibly.
- This PR does not set Render secrets, Cloudflare secrets, or deploy triggers.

## Rollback

Disable the Cloudflare Worker cron triggers or delete the Worker through
Wrangler after owner approval. GitHub `schedule:` remains available as the
fallback; this repository change does not alter Render or GitHub schedules.
