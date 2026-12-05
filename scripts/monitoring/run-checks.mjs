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
 * Exit code: 0 when every check is ok/pending/unknown, or when failing checks
 * were reported (to the API or directly). 1 only when checks are failing AND
 * nothing could be delivered anywhere — the red job is then the last-resort
 * signal (GitHub e-mails the workflow's actor about failed scheduled runs).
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
  renderSummary,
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
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json().catch(() => null);
  } finally {
    clearTimeout(timer);
  }
}

/** Direct-send fallback. Returns the number of alerts attempted. */
async function sendDirectFallback(report, dir, now) {
  const failing = report.checks.filter((check) => check.status === 'fail' || check.status === 'missed');
  if (failing.length === 0) return { attempted: 0, deduplicated: 0, delivered: 0 };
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
    return { attempted: 0, deduplicated: 0, delivered: 0, unconfigured: true };
  }
  let attempted = 0;
  let deduplicated = 0;
  let delivered = 0;
  for (const check of failing) {
    const marker = path.join(dir, `${check.key}.${window}`);
    if (existsSync(marker)) {
      deduplicated += 1;
      continue;
    }
    writeFileSync(marker, `${check.status} ${now.toISOString()}\n`);
    attempted += 1;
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
        if (response.ok) delivered += 1;
        else console.warn(`[monitoring] fallback e-mail for ${check.key} rejected (HTTP ${response.status})`);
      } catch {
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
        if (response.ok) delivered += 1;
        else console.warn(`[monitoring] fallback WhatsApp for ${check.key} rejected (HTTP ${response.status})`);
      } catch {
        console.warn(`[monitoring] fallback WhatsApp for ${check.key} failed to send`);
      }
    }
  }
  return { attempted, deduplicated, delivered };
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
    checkHttp(apiUrl, {
      validate: (body) => (body && body.status === 'ok' ? true : 'readiness payload did not report status=ok'),
    }),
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

  const failing = report.checks.filter((check) => check.status === 'fail' || check.status === 'missed');
  let delivered = false;

  if (isSet('MONITORING_API_URL') && isSet('MONITORING_REPORT_TOKEN')) {
    try {
      const response = await postReport(process.env.MONITORING_API_URL, process.env.MONITORING_REPORT_TOKEN, report);
      delivered = true;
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
    console.info(`[monitoring] direct fallback: attempted=${outcome.attempted} deduplicated=${outcome.deduplicated} delivered=${outcome.delivered}${outcome.unconfigured ? ' (unconfigured)' : ''}`);
    delivered = outcome.delivered > 0 || outcome.deduplicated > 0;
  }

  if (failing.length > 0 && !delivered) {
    console.error('[monitoring] failing checks could not be reported anywhere — failing the job as a last-resort signal');
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`[monitoring] prober crashed: ${err?.message ?? 'unknown error'}`);
  process.exitCode = 1;
});
