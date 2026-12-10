/**
 * VeltrixEye external scheduler — dependency-free Cloudflare Worker.
 *
 * Bounded wake (UTC):
 *   every 15 min  POST the token-protected /api/internal/scanner/run endpoint.
 *                 The API drains one bounded notification batch and performs
 *                 one advisory-locked system scan, then Monitoring is
 *                 dispatched. Render may spin down between ticks.
 *   02:00         dispatch the encrypted Neon backup workflow.
 *   04:00         dead-man's switch: require a successful backup in the last
 *                 BACKUP_MAX_AGE_HOURS (24), otherwise ping the optional fail URL.
 *
 * The internal scanner route deliberately uses ONE SCANNER_WORKER_TOKEN. The
 * route itself drains one bounded notification batch before scanning; do not
 * add NOTIFICATION_WORKER_TOKEN to this Worker.
 *
 * Secrets (never committed): GITHUB_TOKEN, SCANNER_WORKER_TOKEN and optional
 * DEAD_MANS_SWITCH_FAIL_URL. No request body, token, or capability URL is
 * logged. This Worker does not configure or deploy itself.
 */

const GITHUB_API = 'https://api.github.com';
const UA = 'veltrixeye-scheduler/1.0';

export const CRON_EVERY_15 = '*/15 * * * *';
export const CRON_BACKUP = '0 2 * * *';
export const CRON_BACKUP_CHECK = '0 4 * * *';

export function resolveConfig(env) {
  return {
    owner: String(env.OWNER ?? '').trim(),
    repo: String(env.REPO ?? '').trim(),
    ref: String(env.REF ?? 'main').trim() || 'main',
    scannerRunUrl: String(env.API_SCANNER_RUN_URL ?? 'https://veltrixeye-api.onrender.com/api/internal/scanner/run').trim(),
    monitoringWorkflow: String(env.MONITORING_WORKFLOW ?? 'monitoring.yml').trim(),
    backupWorkflow: String(env.BACKUP_WORKFLOW ?? 'neon-r2-backup.yml').trim(),
    backupMaxAgeHours: Number.parseInt(String(env.BACKUP_MAX_AGE_HOURS ?? '24'), 10) || 24,
    scannerRunTimeoutMs: Number.parseInt(String(env.SCANNER_RUN_TIMEOUT_MS ?? '300000'), 10) || 300_000,
    githubToken: String(env.GITHUB_TOKEN ?? '').trim(),
    scannerWorkerToken: String(env.SCANNER_WORKER_TOKEN ?? '').trim(),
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

/** Invoke the existing sleep-safe API route with its single-purpose token. */
export async function triggerScanner(cfg, fetchImpl) {
  if (!cfg.scannerWorkerToken) {
    return { action: 'scanner-run', ok: false, detail: 'SCANNER_WORKER_TOKEN secret is not set' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.scannerRunTimeoutMs);
  try {
    const response = await fetchImpl(cfg.scannerRunUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': UA,
        'x-veltrixeye-worker-token': cfg.scannerWorkerToken,
      },
      body: '{}',
      signal: controller.signal,
    });
    return {
      action: 'scanner-run',
      ok: response.ok,
      status: response.status,
      detail: response.ok ? 'bounded delivery batch and scanner cycle accepted' : `HTTP ${response.status}`,
    };
  } catch (error) {
    if (controller.signal.aborted) {
      return { action: 'scanner-run', ok: false, status: null, detail: `no answer within ${cfg.scannerRunTimeoutMs} ms` };
    }
    return { action: 'scanner-run', ok: false, status: null, detail: `request failed: ${error?.message ?? 'unknown error'}` };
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
    return { action: `dispatch:${workflow}`, ok: response.status === 204, status: response.status, detail: response.status === 204 ? 'accepted' : `HTTP ${response.status}` };
  } catch (error) {
    return { action: `dispatch:${workflow}`, ok: false, status: null, detail: `request failed: ${error?.message ?? 'unknown error'}` };
  }
}

export function hasRecentSuccess(runs, now, maxAgeHours) {
  const cutoff = now.getTime() - maxAgeHours * 3_600_000;
  return (runs ?? []).some((run) => run?.conclusion === 'success' && Date.parse(run.updated_at ?? run.run_started_at ?? run.created_at) >= cutoff);
}

/** Read-only backup check; unreadable run history is never treated as healthy. */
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

export async function runCron(cron, cfg, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ? deps.now() : new Date();
  const results = [];
  if (cron === CRON_EVERY_15) {
    // Dispatch Monitoring even if the scanner request fails, so monitoring
    // evidence is not silently skipped by a transient scanner/API failure.
    results.push(await triggerScanner(cfg, fetchImpl));
    results.push(await dispatchWorkflow(cfg, cfg.monitoringWorkflow, fetchImpl));
  } else if (cron === CRON_BACKUP) {
    results.push(await dispatchWorkflow(cfg, cfg.backupWorkflow, fetchImpl));
  } else if (cron === CRON_BACKUP_CHECK) {
    results.push(await checkBackup(cfg, fetchImpl, now));
  } else {
    results.push({ action: 'cron', ok: false, detail: `no handler for "${cron}": wrangler.toml [triggers].crons and the CRON_* constants in worker.mjs disagree; nothing was done` });
  }
  return { cron, results, ok: results.every((result) => result.ok) };
}

function logLine(level, payload) {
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
