#!/usr/bin/env node
/**
 * Monitoring prober — runs in `.github/monitoring.yml` every 10 minutes.
 *
 *   node scripts/monitoring/run-checks.mjs
 *
 * Environment (all optional unless marked):
 *   WEBSITE_URL                   default https://www.veltrixeye.com
 *   API_READY_URL                 default https://veltrixeye-api.onrender.com/api/health/ready
 *   GITHUB_REPOSITORY              owner/repo (provided by Actions)
 *   GITHUB_TOKEN                   token with `actions: read` (provided by Actions)
 *   BACKUP_WORKFLOW_FILE          default .github/workflows/neon-r2-backup.yml
 *   GITHUB_RUN_ID, GITHUB_SERVER_URL  (provided by Actions) → report.runUrl
 *
 *   MONITORING_API_URL            API base URL, e.g. https://veltrixeye-api.onrender.com
 *   MONITORING_REPORT_TOKEN       = the API's NOTIFICATION_WORKER_TOKEN   (secret)
 *   → when both are set the report is POSTed to /api/internal/monitoring/report,
 *     which owns alert state, dedupe, retries and delivery.
 *
 *   Fallback (only when the report could NOT be delivered to the API AND
 *   MONITORING_DIRECT_ALERTS=true): send failing checks directly with
 *     RESEND_API_KEY, NOTIFICATION_FROM, ADMIN_ALERT_EMAIL            (secret)
 *     WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, ADMIN_ALERT_WHATSAPP  (secret)
 *     WHATSAPP_TEMPLATE_NAME (default veltrixeye_notification), WHATSAPP_API_VERSION (default v20.0)
 *   Dedupe for the fallback: one marker file per (check, 30-minute window) in
 *   MONITORING_DEDUPE_DIR, which the workflow persists through the Actions cache.
 *
 * Exit code: 0 when every check is ok/pending/unknown, or when the failing
 * checks were confirmed reported (the API accepted the report, or the
 * direct-send fallback actually delivered an alert). A failing check is NEVER
 * allowed to pass silently:
 *
 *   1 when a `website`/`api_ready` failure was not reported anywhere, and
 *   1 when a `backup_*` failure was not reported anywhere either.
 *
 * `backup_*` failures become advisory (logged, still reported, exit 0) ONLY
 * when a reporting or alert-delivery path confirmed it reported them. An
 * enabled-but-unconfigured fallback, a provider refusal or an API error is not
 * a confirmation. See `jobFailureDecision` in lib.mjs.
 *
 * Logs contain statuses, latencies and run ids only — never a secret, never a
 * response body, never a recipient address.
 */
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import {
  BACKUP_GRACE_MINUTES,
  BACKUP_SCHEDULE_HOUR_UTC,
  buildReport,
  checkHttp,
  evaluateBackup,
  httpCheck,
  isFailing,
  jobFailureDecision,
  renderSummary,
  validateReadiness,
} from './lib.mjs';

const DEFAULT_WEBSITE_URL = 'https://www.veltrixeye.com';
const DEFAULT_API_READY_URL = 'https://veltrixeye-api.onrender.com/api/health/ready';
const DEFAULT_WORKFLOW_FILE = '.github/workflows/neon-r2-backup.yml';
const FALLBACK_WINDOW_MS = 30 * 60_000;

function env(name, fallback = '') {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
}
function isSet(name) {
  return (process.env[name] ?? '').trim() !== '';
}

async function githubJson(pathname, token) {
  const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'veltrixeye-monitoring' };
  if (token) headers.authorization = `Bearer ${token}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(`https://api.github.com${pathname}`, { headers, signal: controller.signal });
    if (!response.ok) throw new Error(`GitHub API HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBackupRuns(repository, token, workflowFile) {
  if (!repository) return { runs: [], jobsByRun: {}, error: 'GITHUB_REPOSITORY not set' };
  try {
    const runsResponse = await githubJson(`/repos/${repository}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?per_page=5`, token);
    const runs = (runsResponse.workflow_runs ?? []).map((run) => ({
      id: run.id,
      run_number: run.run_number,
      status: run.status,
      conclusion: run.conclusion,
      created_at: run.created_at,
      html_url: run.html_url,
      event: run.event,
    }));
    const jobsByRun = {};
    // Job/step detail for the newest run is enough to classify a failure.
    const newest = [...runs].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
    if (newest) {
      try {
        const jobsResponse = await githubJson(`/repos/${repository}/actions/runs/${newest.id}/jobs?per_page=50`, token);
        jobsByRun[String(newest.id)] = (jobsResponse.jobs ?? []).map((job) => ({
          name: job.name,
          conclusion: job.conclusion,
          steps: (job.steps ?? []).map((step) => ({ name: step.name, conclusion: step.conclusion })),
        }));
      } catch (err) {
        jobsByRun[String(newest.id)] = [];
        jobsByRun.error = `jobs unavailable (HTTP/class: ${err.message})`;
      }
    }
    return { runs, jobsByRun, error: null };
  } catch (err) {
    return { runs: [], jobsByRun: {}, error: err.message };
  }
}

async function postReport(apiBaseUrl, token, report) {
  const url = `${apiBaseUrl.replace(/\/+$/, '')}/api/internal/monitoring/report`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-veltrixeye-worker-token': token },
      body: JSON.stringify(report),
      signal: controller.signal,
    });
    if (!response.ok) {
      // Best-effort, sanitized diagnostics: surface the API's validation
      // details as field paths and schema messages only. Never log tokens,
      // authorization headers, or payload values beyond that.
      let detail = '';
      try {
        const body = await response.json();
        const fields = body?.error?.fields;
        if (fields && typeof fields === 'object') {
          const parts = Object.entries(fields).slice(0, 12).map(([path, messages]) => {
            const cleanPath = String(path).replace(/[^A-Za-z0-9._[\]-]/g, '').slice(0, 80);
            const list = Array.isArray(messages) ? messages.map((m) => String(m)) : [String(messages)];
            // eslint-disable-next-line no-control-regex -- intentional: strip ANSI/control bytes before anything reaches the CI log
            const cleanMsg = list.join('; ').replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 160);
            return `${cleanPath}: ${cleanMsg}`;
          });
          if (parts.length > 0) detail = ` — ${parts.join(' | ')}`;
        }
      } catch {
        // The body was not JSON we can safely quote — the status alone suffices.
      }
      throw new Error(`HTTP ${response.status}${detail}`);
    }
    return await response.json().catch(() => null);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Direct-send fallback. Returns what actually happened, because the caller
 * decides the job's exit code from it.
 *
 *   attempted    checks whose send was tried in this run
 *   deduplicated checks skipped because an EARLIER run DELIVERED them in this
 *                window (a marker only ever exists after a confirmed delivery)
 *   delivered    provider confirmations (HTTP ok), one per channel per check
 *   rejected     provider refusals and network failures
 *   unreported   check keys for which NO provider confirmed delivery
 *
 * The dedupe marker means "an alert for this check was delivered in this 30
 * minute window" — never "an attempt was made". It is written ONLY after a
 * provider confirms, so a refused send leaves no marker and the next run in the
 * window retries. A marker written before the send would let the next run
 * mistake a refusal for a delivered alert.
 */
async function sendDirectFallback(report, dir, now) {
  const failing = report.checks.filter(isFailing);
  if (failing.length === 0) return { attempted: 0, deduplicated: 0, delivered: 0, rejected: 0, unreported: [] };
  mkdirSync(dir, { recursive: true });
  const window = Math.floor(now.getTime() / FALLBACK_WINDOW_MS);
  const emailTo = env('ADMIN_ALERT_EMAIL');
  const whatsappTo = env('ADMIN_ALERT_WHATSAPP');
  const resendKey = env('RESEND_API_KEY');
  const from = env('NOTIFICATION_FROM');
  const waToken = env('WHATSAPP_TOKEN');
  const waPhoneId = env('WHATSAPP_PHONE_NUMBER_ID');
  const waTemplate = env('WHATSAPP_TEMPLATE_NAME', 'veltrixeye_notification');
  const waLang = env('WHATSAPP_TEMPLATE_LANGUAGE', 'en');
  const waVersion = env('WHATSAPP_API_VERSION', 'v20.0').replace(/^\/+|\/+$/g, '');
  const canEmail = Boolean(emailTo && resendKey && from);
  const canWhatsapp = Boolean(whatsappTo && waToken && waPhoneId);
  if (!canEmail && !canWhatsapp) {
    console.warn('[monitoring] direct fallback: failing checks present but no provider/recipient secrets are configured');
    // Unconfigured is not delivery: every failing check stays unreported.
    return { attempted: 0, deduplicated: 0, delivered: 0, rejected: 0, unreported: failing.map((check) => check.key), unconfigured: true };
  }
  let attempted = 0;
  let deduplicated = 0;
  let delivered = 0;
  let rejected = 0;
  const unreported = [];
  for (const check of failing) {
    const marker = path.join(dir, `${check.key}.${window}`);
    if (existsSync(marker)) {
      // The marker only exists after a confirmed delivery, so skipping is safe.
      deduplicated += 1;
      continue;
    }
    attempted += 1;
    let sent = 0;
    let refused = 0;
    const subject = `[${check.severity.toUpperCase()}][${check.status.toUpperCase()}] ${check.service}: ${check.title}`;
    const text = [
      `Service: ${check.service}`,
      `Check: ${check.key}`,
      `Status: ${check.status}`,
      `Severity: ${check.severity}`,
      `Detected (UTC): ${now.toISOString()}`,
      check.detail ? `Detail: ${check.detail}` : '',
      check.link ? `Link: ${check.link}` : '',
      report.runUrl ? `Monitoring run: ${report.runUrl}` : '',
    ].filter(Boolean).join('\n');
    if (canEmail) {
      try {
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { authorization: `Bearer ${resendKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ from, to: [emailTo], subject, text }),
        });
        if (response.ok) sent += 1;
        else {
          refused += 1;
          console.warn(`[monitoring] fallback e-mail for ${check.key} rejected (HTTP ${response.status})`);
        }
      } catch {
        refused += 1;
        console.warn(`[monitoring] fallback e-mail for ${check.key} failed to send`);
      }
    }
    if (canWhatsapp) {
      try {
        const response = await fetch(`https://graph.facebook.com/${waVersion}/${encodeURIComponent(waPhoneId)}/messages`, {
          method: 'POST',
          headers: { authorization: `Bearer ${waToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: whatsappTo,
            type: 'template',
            template: { name: waTemplate, language: { code: waLang, policy: 'deterministic' }, components: [{ type: 'body', parameters: [{ type: 'text', text: subject }, { type: 'text', text: text.slice(0, 1000) }] }] },
          }),
        });
        if (response.ok) sent += 1;
        else {
          refused += 1;
          console.warn(`[monitoring] fallback WhatsApp for ${check.key} rejected (HTTP ${response.status})`);
        }
      } catch {
        refused += 1;
        console.warn(`[monitoring] fallback WhatsApp for ${check.key} failed to send`);
      }
    }
    delivered += sent;
    rejected += refused;
    if (sent > 0 && refused === 0) {
      // Every configured provider confirmed: record the delivery so a later run
      // in this window may deduplicate against it.
      writeFileSync(marker, `delivered ${now.toISOString()} channel(s)=${sent}\n`);
    } else {
      // Nothing confirmed (or a partial delivery): leave no marker so the next
      // run retries, and keep the check unreported when nothing got through.
      console.warn(`[monitoring] fallback ${check.key}: no confirmed delivery (sent=${sent} refused=${refused}); marker not written, the next run in this window retries`);
      if (sent === 0) unreported.push(check.key);
    }
  }
  return { attempted, deduplicated, delivered, rejected, unreported };
}

async function main() {
  const now = new Date();
  const websiteUrl = env('WEBSITE_URL', DEFAULT_WEBSITE_URL);
  const apiUrl = env('API_READY_URL', DEFAULT_API_READY_URL);
  const workflowFile = env('BACKUP_WORKFLOW_FILE', DEFAULT_WORKFLOW_FILE);
  const repository = env('GITHUB_REPOSITORY');
  const runUrl = isSet('GITHUB_SERVER_URL') && isSet('GITHUB_REPOSITORY') && isSet('GITHUB_RUN_ID')
    ? `${process.env.GITHUB_SERVER_URL}/${repository}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : null;

  const [websiteResult, apiResult] = await Promise.all([
    checkHttp(websiteUrl),
    checkHttp(apiUrl, { validate: validateReadiness }),
  ]);
  const website = httpCheck({ key: 'website', service: 'Website', url: websiteUrl, result: websiteResult, title: 'www.veltrixeye.com' });
  const api = httpCheck({ key: 'api_ready', service: 'API', url: apiUrl, result: apiResult, title: 'API readiness' });

  const backup = await fetchBackupRuns(repository, env('GITHUB_TOKEN'), workflowFile);
  if (backup.error) console.warn(`[monitoring] backup runs could not be read: ${backup.error}`);
  const backupChecks = evaluateBackup({ runs: backup.runs, jobsByRun: backup.jobsByRun, error: backup.error ?? null, now, workflowFile, scheduleHourUtc: BACKUP_SCHEDULE_HOUR_UTC, graceMinutes: BACKUP_GRACE_MINUTES });

  const report = buildReport({ now, runUrl, website, api, backupChecks });
  const summary = renderSummary(report);
  if (isSet('GITHUB_STEP_SUMMARY')) {
    try { writeFileSync(process.env.GITHUB_STEP_SUMMARY, summary, { flag: 'a' }); } catch { /* summary is best-effort */ }
  }
  if (isSet('RUNNER_TEMP')) {
    try { writeFileSync(path.join(process.env.RUNNER_TEMP, 'monitoring-report.json'), JSON.stringify(report, null, 2)); } catch { /* artifact is best-effort */ }
  }
  console.info(`[monitoring] ${report.checks.map((c) => `${c.key}=${c.status}`).join(' ')}`);

  const failing = report.checks.filter(isFailing);
  let delivered = false;
  let apiDelivered = false;
  /** Keys no delivery path confirmed (the API report covers them all at once). */
  const unreportedKeys = new Set();

  if (isSet('MONITORING_API_URL') && isSet('MONITORING_REPORT_TOKEN')) {
    try {
      const response = await postReport(process.env.MONITORING_API_URL, process.env.MONITORING_REPORT_TOKEN, report);
      delivered = true;
      apiDelivered = true;
      const fired = response?.fired?.length ?? 0;
      const resolved = response?.resolved?.length ?? 0;
      console.info(`[monitoring] report delivered to API: recorded=${response?.recorded ?? '?'} fired=${fired} resolved=${resolved}`);
      if (failing.length > 0 && fired === 0) console.warn('[monitoring] failing checks are already firing (cooldown) or have no configured recipient/provider');
    } catch (err) {
      console.error(`[monitoring] report could NOT be delivered to the API (${err.message}); ${env('MONITORING_DIRECT_ALERTS') === 'true' ? 'using direct fallback' : 'direct fallback disabled'}`);
    }
  } else {
    console.warn('[monitoring] MONITORING_API_URL / MONITORING_REPORT_TOKEN not set — report not delivered to the API');
  }

  if (!delivered && env('MONITORING_DIRECT_ALERTS') === 'true') {
    const dir = env('MONITORING_DEDUPE_DIR', path.join(env('RUNNER_TEMP', '/tmp'), 'monitoring-dedupe'));
    const outcome = await sendDirectFallback(report, dir, now);
    console.info(`[monitoring] direct fallback: attempted=${outcome.attempted} deduplicated=${outcome.deduplicated} delivered=${outcome.delivered}${outcome.rejected > 0 ? ` rejected=${outcome.rejected}` : ''}${outcome.unconfigured ? ' (unconfigured)' : ''}`);
    // A check counts as reported only when a provider confirmed it now
    // (`delivered`) or an earlier run CONFIRMED and RECORDED it (a marker only
    // exists after a successful send). An enabled-but-unconfigured fallback, a
    // provider refusal and a network failure are all NOT delivery.
    for (const key of outcome.unreported ?? []) unreportedKeys.add(key);
    if (outcome.rejected > 0 && (outcome.delivered ?? 0) === 0) {
      console.error('[monitoring] direct fallback was REFUSED by every provider — the alert was not reported');
    }
    delivered = apiDelivered || (outcome.delivered ?? 0) > 0 || (outcome.deduplicated ?? 0) > 0;
  }

  // The API report covers every check at once; the direct fallback covers only
  // the checks a provider confirmed for. Pass BOTH facts: `reported` says some
  // path worked, `reportedKeys` names the checks that no path covered, so a
  // partial delivery still fails the job for the checks nobody was told about.
  const reported = apiDelivered || delivered;
  const decision = jobFailureDecision(report.checks, { reported, reportedKeys: [...unreportedKeys] });
  const advisoryChecks = report.checks.filter((check) => decision.advisory.includes(check.key));
  if (advisoryChecks.length > 0) {
    console.warn(`[monitoring] backup checks failing, reporting confirmed (advisory): ${advisoryChecks.map((check) => `${check.key}="${check.title}"`).join(' ')} — the alert path confirmed this report, so the run itself stays green`);
  }
  if (decision.failsRun) {
    const unreported = report.checks.filter((check) => decision.jobFailing.includes(check.key));
    console.error(`[monitoring] failing checks not reported anywhere (${unreported.map((check) => check.key).join(', ')}) — failing the job as a last-resort signal`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`[monitoring] prober crashed: ${err?.message ?? 'unknown error'}`);
  process.exitCode = 1;
});
