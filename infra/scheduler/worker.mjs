/**
 * VeltrixEye external scheduler — a dependency-free Cloudflare Worker.
 *
 * Why it exists (see docs/operations-scheduling.md):
 *   • GitHub Actions `schedule` events are delivered late or dropped (the
 *     Monitoring workflow received no scheduled tick for 8 h after
 *     registration; the backup's only scheduled run arrived 8 h 15 m late).
 *   • The API runs on a Render free instance, which spins down after ~15
 *     minutes without inbound traffic. The scanner and notification workers
 *     are in-process tickers, so a sleeping instance scans and delivers
 *     nothing. A tiny authenticated-free GET every 10 minutes keeps it awake.
 *
 * Three cron triggers (UTC, Cloudflare Workers Free allows 5 per account):
 *   every 10 min  keep-alive GET on the API health endpoint (bounded by
 *                  KEEPALIVE_TIMEOUT_MS), then dispatch the Monitoring workflow
 *                  (workflow_dispatch; the workflow's own `concurrency:
 *                  monitoring` makes a duplicate harmless).
 *   0 2 * * *      dispatch the encrypted Neon backup workflow (its own
 *                  `concurrency: neon-r2-backup` serialises duplicates).
 *   0 4 * * *      dead-man's switch: unless a backup workflow run CONCLUDED
 *                  SUCCESS within the last BACKUP_MAX_AGE_HOURS (24), ping
 *                  DEAD_MANS_SWITCH_FAIL_URL (optional; no-op when the secret
 *                  is unset). The window is deliberately shorter than 26 h:
 *                  measured back from 04:00, yesterday's on-time success
 *                  (~02:01) is already ~26 h old, so with 26 h it would still
 *                  count as "recent" and a single missed day would never be
 *                  reported. With 24 h only a run that finished after 04:00
 *                  UTC yesterday satisfies the check — i.e. today's.
 *   (The exact expressions — including the every-10-minutes one — are the
 *   CRON_* constants below and the `[triggers]` block in wrangler.toml; they
 *   must match character for character because Cloudflare routes by string.
 *   An expression with no handler is reported as a FAILED tick, never as a
 *   silent success.)
 *
 * GitHub's own `schedule:` entries stay in place as a fallback. An extra
 * Monitoring run is harmless; an extra backup run is serialised by the
 * workflow's concurrency group and safe, but not free (a second pg_dump
 * download counts against Neon's transfer allowance) — see the README.
 *
 * Permissions / secrets (never committed — `wrangler secret put …`):
 *   GITHUB_TOKEN               fine-grained PAT: this repository only,
 *                              Actions: Read and write, Metadata: read.
 *   DEAD_MANS_SWITCH_FAIL_URL  optional capability URL (e.g. healthchecks.io
 *                              "/fail") — secret because the URL is a bearer.
 * Plain vars live in wrangler.toml (OWNER, REPO, REF, API_HEALTH_URL, …).
 *
 * Nothing here can touch production data: the only API call is a GET on the
 * unauthenticated health endpoint; the GitHub calls are `workflow_dispatch`
 * and read-only run listings.
 */

const GITHUB_API = 'https://api.github.com';
const UA = 'veltrixeye-scheduler/1.0';

export const CRON_EVERY_10 = '*/10 * * * *';
export const CRON_BACKUP = '0 2 * * *';
export const CRON_BACKUP_CHECK = '0 4 * * *';

/** Configuration resolved from Worker vars/secrets with safe defaults. */
export function resolveConfig(env) {
  const owner = String(env.OWNER ?? '').trim();
  const repo = String(env.REPO ?? '').trim();
  return {
    owner,
    repo,
    ref: String(env.REF ?? 'main').trim() || 'main',
    apiHealthUrl: String(env.API_HEALTH_URL ?? 'https://veltrixeye-api.onrender.com/api/health').trim(),
    monitoringWorkflow: String(env.MONITORING_WORKFLOW ?? 'monitoring.yml').trim(),
    backupWorkflow: String(env.BACKUP_WORKFLOW ?? 'neon-r2-backup.yml').trim(),
    backupMaxAgeHours: Number.parseInt(String(env.BACKUP_MAX_AGE_HOURS ?? '24'), 10) || 24,
    // Upper bound on the keep-alive GET. Generous enough to cover a Render
    // cold start (~1 min) so the request that wakes the instance still counts
    // as a success, short enough that a hung origin cannot delay the
    // Monitoring dispatch that follows it in the same tick.
    keepAliveTimeoutMs: Number.parseInt(String(env.KEEPALIVE_TIMEOUT_MS ?? '60000'), 10) || 60_000,
    githubToken: String(env.GITHUB_TOKEN ?? '').trim(),
    failUrl: String(env.DEAD_MANS_SWITCH_FAIL_URL ?? '').trim(),
  };
}

function githubHeaders(token) {
  return {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'user-agent': UA,
    'x-github-api-version': '2022-11-28',
  };
}

/** Keep-alive: one GET on the public health endpoint (no credentials involved), bounded by a timeout. */
export async function keepAlive(cfg, fetchImpl) {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.keepAliveTimeoutMs);
  try {
    const response = await fetchImpl(cfg.apiHealthUrl, { method: 'GET', headers: { 'user-agent': UA }, signal: controller.signal });
    return { action: 'keepalive', ok: response.ok, status: response.status, detail: `${response.status} in ${Date.now() - startedAt} ms` };
  } catch (error) {
    if (controller.signal.aborted) {
      return { action: 'keepalive', ok: false, status: null, detail: `no answer within ${cfg.keepAliveTimeoutMs} ms (instance cold, deploying or unreachable)` };
    }
    return { action: 'keepalive', ok: false, status: null, detail: `request failed: ${error?.message ?? 'unknown error'}` };
  } finally {
    clearTimeout(timer);
  }
}

/** Dispatch a workflow on REF. 204 = accepted. */
export async function dispatchWorkflow(cfg, workflow, fetchImpl) {
  if (!cfg.owner || !cfg.repo) return { action: `dispatch:${workflow}`, ok: false, detail: 'OWNER/REPO vars are not set' };
  if (!cfg.githubToken) return { action: `dispatch:${workflow}`, ok: false, detail: 'GITHUB_TOKEN secret is not set' };
  const url = `${GITHUB_API}/repos/${cfg.owner}/${cfg.repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { ...githubHeaders(cfg.githubToken), 'content-type': 'application/json' },
      body: JSON.stringify({ ref: cfg.ref }),
    });
    // Never log a response body: GitHub error bodies can echo request details.
    return { action: `dispatch:${workflow}`, ok: response.status === 204, status: response.status, detail: response.status === 204 ? 'accepted' : `HTTP ${response.status}` };
  } catch (error) {
    return { action: `dispatch:${workflow}`, ok: false, status: null, detail: `request failed: ${error?.message ?? 'unknown error'}` };
  }
}

/** True when a backup workflow run concluded `success` within the max age. */
export function hasRecentSuccess(runs, now, maxAgeHours) {
  const cutoff = now.getTime() - maxAgeHours * 3_600_000;
  return (runs ?? []).some((run) => run?.conclusion === 'success' && Date.parse(run.updated_at ?? run.run_started_at ?? run.created_at) >= cutoff);
}

/**
 * Dead-man's switch for the backup: read the newest backup runs (read-only),
 * and if none succeeded recently, ping the fail URL (if configured). Reading
 * failure is reported as `unknown` — never as "backup fine".
 */
export async function checkBackup(cfg, fetchImpl, now = new Date()) {
  const action = 'backup-check';
  if (!cfg.owner || !cfg.repo) return { action, ok: false, detail: 'OWNER/REPO vars are not set' };
  if (!cfg.githubToken) return { action, ok: false, detail: 'GITHUB_TOKEN secret is not set' };
  const url = `${GITHUB_API}/repos/${cfg.owner}/${cfg.repo}/actions/workflows/${encodeURIComponent(cfg.backupWorkflow)}/runs?per_page=5`;
  let runs;
  try {
    const response = await fetchImpl(url, { headers: githubHeaders(cfg.githubToken) });
    if (!response.ok) return { action, ok: false, status: response.status, detail: `run listing HTTP ${response.status}` };
    runs = (await response.json())?.workflow_runs ?? [];
  } catch (error) {
    return { action, ok: false, status: null, detail: `run listing failed: ${error?.message ?? 'unknown error'}` };
  }
  if (hasRecentSuccess(runs, now, cfg.backupMaxAgeHours)) {
    return { action, ok: true, detail: `a backup run succeeded within ${cfg.backupMaxAgeHours} h` };
  }
  if (!cfg.failUrl) return { action, ok: false, detail: `no successful backup run within ${cfg.backupMaxAgeHours} h; DEAD_MANS_SWITCH_FAIL_URL not set, nobody was notified` };
  try {
    const ping = await fetchImpl(cfg.failUrl, { method: 'GET', headers: { 'user-agent': UA } });
    return { action, ok: false, status: ping.status, detail: `no successful backup run within ${cfg.backupMaxAgeHours} h; dead-man's switch pinged (HTTP ${ping.status})` };
  } catch (error) {
    return { action, ok: false, status: null, detail: `no successful backup run within ${cfg.backupMaxAgeHours} h; dead-man's switch ping failed: ${error?.message ?? 'unknown error'}` };
  }
}

/** Pure decision table for one cron tick; returns the results of every action taken. */
export async function runCron(cron, cfg, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ? deps.now() : new Date();
  const results = [];
  if (cron === CRON_EVERY_10) {
    results.push(await keepAlive(cfg, fetchImpl));
    results.push(await dispatchWorkflow(cfg, cfg.monitoringWorkflow, fetchImpl));
  } else if (cron === CRON_BACKUP) {
    results.push(await dispatchWorkflow(cfg, cfg.backupWorkflow, fetchImpl));
  } else if (cron === CRON_BACKUP_CHECK) {
    results.push(await checkBackup(cfg, fetchImpl, now));
  } else {
    // A configured expression with no handler means wrangler.toml and this
    // file disagree. Report it as a failure so the Cron Event turns red
    // instead of looking healthy while nothing runs.
    results.push({ action: 'cron', ok: false, detail: `no handler for "${cron}": wrangler.toml [triggers].crons and the CRON_* constants in worker.mjs disagree; nothing was done` });
  }
  return { cron, results, ok: results.every((r) => r.ok) };
}

function logLine(level, payload) {
  // Statuses, actions and durations only — never a token, never a URL that is a capability.
  const line = JSON.stringify(payload);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.info(line);
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      const outcome = await runCron(controller.cron, resolveConfig(env));
      logLine(outcome.ok ? 'info' : 'error', { scheduler: 'cron', cron: outcome.cron, ok: outcome.ok, results: outcome.results });
      // A rejected waitUntil marks the Cron Event as failed in the dashboard.
      if (!outcome.ok) throw new Error(`scheduler tick ${outcome.cron} reported a failure`);
    })());
  },
  async fetch() {
    return new Response(JSON.stringify({ status: 'ok', service: 'veltrixeye-scheduler' }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  },
};
