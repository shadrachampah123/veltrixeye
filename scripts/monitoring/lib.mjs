/**
 * Monitoring prober — pure evaluation logic (no I/O, no dependencies).
 *
 * Used by `scripts/monitoring/run-checks.mjs` inside the GitHub Actions
 * workflow `.github/monitoring.yml`, and unit-tested by `lib.test.mjs`.
 *
 * The prober only establishes FACTS about the outside world and evaluates
 * them; it holds no state. Alert state, dedupe and delivery live in the API
 * (`MonitoringService`), which receives the report.
 *
 * Backup semantics (the workflow runs daily at 02:00 UTC):
 *   backup_schedule   — did a run START in the current schedule window?
 *                       `pending` until the late-start deadline has passed
 *                       (so "it has not run YET today" is never a failure),
 *                       `missed` once the deadline passed with no run.
 *                       The deadline allows for GitHub's documented, observed
 *                       late delivery of `schedule` events — see
 *                       BACKUP_GRACE_MINUTES.
 *   backup_workflow   — the outcome of the most relevant run (newest run in
 *                       the window, else the newest run overall).
 *   backup_r2_upload  — did the "Upload … R2" step succeed in that run?
 *   backup_rehearsal  — did the "Rehearse recovery …" step succeed?
 *   Steps that were never reached because an earlier step failed are
 *   reported `unknown`, not `ok`: the report never claims more than it knows.
 */

export const BACKUP_SCHEDULE_HOUR_UTC = 2;
/**
 * How long after the 02:00 UTC schedule point a run may still legitimately
 * start before `backup_schedule` is called `missed`.
 *
 * 60 minutes was wrong: the backup workflow's OWN observed runs show GitHub
 * delivers `schedule` events hours late and sometimes not at all —
 * 2026-12-05 10:15 (8 h 15 m late), 12-06 09:56, 12-07 10:59 (8 h 59 m late),
 * and 2026-12-08 delivered no run. A one-hour grace therefore converted a
 * GitHub scheduling delay into a "critical: Backup schedule missed" alert and
 * failed Monitoring #9 (2026-12-08 03:00-11:00 UTC), the same window in which
 * runs #4 (12-06) and #7 (12-07) failed.
 *
 * 600 minutes puts the missed-backup deadline at 12:00 UTC. The backup RPO in
 * docs/neon-backup-recovery.md is a 24-hour PROPOSED target (section 5,
 * restated in 7.5) that still awaits the owner's confirmation — it is not a
 * ratified guarantee. Detecting a skipped 02:00 tick at noon leaves the rest
 * of the working day to take manual action before the next expected tick
 * (observed ~10:00-11:00 UTC), and `backup_schedule` re-reports `missed` on
 * every probe until it is resolved, so a longer window costs no recovery time.
 */
export const BACKUP_GRACE_MINUTES = 600;

/** @typedef {'ok'|'fail'|'missed'|'pending'|'unknown'} CheckStatus */

/**
 * HTTP probe with bounded timeout and an error classification that never
 * includes response bodies or URLs with credentials.
 */
export async function checkHttp(url, options = {}) {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const expectStatus = options.expectStatus ?? ((status) => status >= 200 && status < 400);
  const validate = options.validate ?? null;
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'user-agent': 'veltrixeye-monitoring/1.0' },
    });
    const latencyMs = Date.now() - started;
    if (!expectStatus(response.status)) {
      return { ok: false, status: response.status, latencyMs, errorCategory: 'http_status', detail: `HTTP ${response.status}` };
    }
    if (validate) {
      const text = await response.text().catch(() => '');
      let body = null;
      try { body = text ? JSON.parse(text) : null; } catch { body = null; }
      const verdict = validate(body);
      if (verdict !== true) {
        return { ok: false, status: response.status, latencyMs, errorCategory: 'validation', detail: typeof verdict === 'string' ? verdict : 'unexpected response body' };
      }
    }
    return { ok: true, status: response.status, latencyMs, errorCategory: null, detail: `HTTP ${response.status}` };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const code = err?.cause?.code ?? err?.code ?? '';
    if (controller.signal.aborted || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') {
      return { ok: false, status: null, latencyMs, errorCategory: 'timeout', detail: `no response within ${timeoutMs} ms` };
    }
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return { ok: false, status: null, latencyMs, errorCategory: 'dns', detail: 'DNS resolution failed' };
    if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EPIPE' || code === 'UND_ERR_SOCKET') {
      return { ok: false, status: null, latencyMs, errorCategory: 'connection', detail: 'connection failed' };
    }
    if (typeof code === 'string' && code.startsWith('CERT_')) return { ok: false, status: null, latencyMs, errorCategory: 'tls', detail: 'TLS handshake failed' };
    return { ok: false, status: null, latencyMs, errorCategory: 'network', detail: 'request failed' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Readiness contract of `GET /api/health/ready` (apps/api/src/routes/health.ts):
 * the ONLY healthy answer is HTTP 200 `{ status: 'ready', database: 'up', … }`;
 * every unhealthy path answers HTTP 503 `{ status: 'unavailable', … }`.
 * The liveness route `/api/health` answers `status: 'ok'` — a different
 * contract that must never satisfy the readiness probe.
 */
export const READINESS_OK_STATUS = 'ready';

/**
 * Body validator for `checkHttp({ validate })`: returns `true` when the payload
 * is the API's readiness success contract, otherwise a short reason (never the
 * body itself). A 503 is already rejected by `checkHttp` as `http_status`; this
 * guard also rejects a wrong `status` that arrives with HTTP 200 (e.g. behind a
 * proxy or a mis-pointed `API_READY_URL`).
 */
export function validateReadiness(body) {
  if (!body || typeof body !== 'object') return 'readiness payload was not a JSON object';
  if (body.status !== READINESS_OK_STATUS) return `readiness payload did not report status=${READINESS_OK_STATUS}`;
  return true;
}

/** The most recent 02:00 UTC schedule point at or before `now`. */
export function lastScheduledAt(now, scheduleHourUtc = BACKUP_SCHEDULE_HOUR_UTC) {
  const point = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), scheduleHourUtc, 0, 0, 0));
  if (point.getTime() > now.getTime()) point.setUTCDate(point.getUTCDate() - 1);
  return point;
}

/** Classify a failed step by its workflow `name`. */
export function failedStepCategory(stepName) {
  const name = String(stepName ?? '').toLowerCase();
  // Order matters: "Upload the encrypted archive …" is an upload step,
  // "Encrypt the dump …" is an encrypt step, not a dump step.
  if (name.includes('upload')) return 'r2_upload';
  if (name.includes('rehears')) return 'rehearsal';
  if (name.includes('encrypt')) return 'encrypt';
  if (name.includes('retention') || name.includes('delete')) return 'retention';
  if (name.includes('dump')) return 'dump';
  return 'other';
}

/**
 * Failed step names across all jobs of one run (GitHub jobs API shape).
 * @param {Array<{name?: string, conclusion?: string|null, steps?: Array<{name?: string, conclusion?: string|null}>}>} jobs
 */
export function failedSteps(jobs) {
  const out = [];
  for (const job of jobs ?? []) {
    for (const step of job?.steps ?? []) {
      if (step?.conclusion === 'failure') out.push(String(step.name ?? 'unnamed step'));
    }
    if (job?.conclusion === 'failure' && !(job?.steps ?? []).some((s) => s?.conclusion === 'failure')) {
      out.push(String(job.name ?? 'unnamed job'));
    }
  }
  return [...new Set(out)];
}

/**
 * Evaluate the backup workflow.
 *
 * @param {{ runs: Array<{id:number|string, run_number?:number, status:string, conclusion?:string|null, created_at:string, html_url?:string, event?:string}>,
 *           jobsByRun: Record<string, Array<any>>,
 *           now: Date,
 *           workflowFile: string,
 *           scheduleHourUtc?: number,
 *           graceMinutes?: number }} input
 * @returns {Array<{key:string, service:string, status:CheckStatus, severity:string, title:string, detail:string, link:string|null, evidence: Record<string, any>}>}
 */
export function evaluateBackup({ runs, jobsByRun = {}, error = null, now, workflowFile, scheduleHourUtc = BACKUP_SCHEDULE_HOUR_UTC, graceMinutes = BACKUP_GRACE_MINUTES }) {
  const service = 'GitHub Actions: neon-r2-backup.yml';
  const workflowLabel = workflowFile.split('/').pop();
  const sorted = [...(runs ?? [])].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const expectedAt = lastScheduledAt(now, scheduleHourUtc);
  const dueAt = new Date(expectedAt.getTime() + graceMinutes * 60_000);
  const inWindow = sorted.filter((run) => Date.parse(run.created_at) >= expectedAt.getTime());
  const latest = inWindow[0] ?? sorted[0] ?? null;
  const linkFor = (run) => run?.html_url ?? null;
  const base = (key, status, severity, title, detail, run, evidence = {}) => ({
    key,
    service,
    status,
    severity,
    title,
    detail,
    link: linkFor(run),
    // The API contract (monitoringCheckSchema) requires the key with a
    // nullable value. HTTP probes emit a real number; derived checks have no
    // latency to report and emit null. Omitting the key rejects the whole
    // report with HTTP 400 — see docs/runbook.md §11 and the 2026-12-08
    // monitoring-HTTP-400 fix.
    latencyMs: null,
    evidence: {
      ...(run ? { runId: run.id, runNumber: run.run_number ?? null, runStatus: run.status, runConclusion: run.conclusion ?? null, runEvent: run.event ?? null, startedAt: run.created_at } : {}),
      ...evidence,
    },
  });

  // --- data source unavailable --------------------------------------------
  // If the run list itself could not be read, nothing can be asserted: an
  // unreadable GitHub API must never be reported as a missed backup.
  if (error) {
    const reason = `Backup workflow runs could not be read (${String(error).slice(0, 200)}).`;
    return [
      base('backup_schedule', 'unknown', 'warning', 'Backup schedule cannot be evaluated', `${reason} Whether the backup expected at ${expectedAt.toISOString()} ran is unknown.`, null, { expectedAt: expectedAt.toISOString(), dueAt: dueAt.toISOString() }),
      base('backup_workflow', 'unknown', 'warning', 'Backup workflow status unknown', reason, null),
      base('backup_r2_upload', 'unknown', 'warning', 'R2 upload verification unknown', reason, null),
      base('backup_rehearsal', 'unknown', 'warning', 'Recovery rehearsal status unknown', reason, null),
    ];
  }

  // --- backup_schedule -----------------------------------------------------
  let schedule;
  if (inWindow.length > 0) {
    schedule = base('backup_schedule', 'ok', 'info', 'Backup ran in the current window', `A ${workflowLabel} run started at ${inWindow[0].created_at} (window from ${expectedAt.toISOString()}).`, inWindow[0], { expectedAt: expectedAt.toISOString() });
  } else if (now.getTime() < dueAt.getTime()) {
    schedule = base('backup_schedule', 'pending', 'info', 'Backup not yet late', `Schedule point was ${expectedAt.toISOString()}; GitHub may deliver it late, so no run is considered missed before ${dueAt.toISOString()}.`, null, { expectedAt: expectedAt.toISOString(), dueAt: dueAt.toISOString() });
  } else {
    schedule = base('backup_schedule', 'missed', 'critical', 'Backup schedule missed', `No ${workflowLabel} run has started since ${expectedAt.toISOString()} (grace until ${dueAt.toISOString()}).`, null, { expectedAt: expectedAt.toISOString(), dueAt: dueAt.toISOString(), lastRunAt: latest?.created_at ?? null });
  }

  // --- the run itself ------------------------------------------------------
  if (!latest) {
    return [
      schedule,
      base('backup_workflow', 'unknown', 'warning', 'No backup workflow runs found', `No runs of ${workflowLabel} are visible to the monitoring job.`, null),
      base('backup_r2_upload', 'unknown', 'warning', 'No backup workflow runs found', 'Cannot evaluate the R2 upload verification without a run.', null),
      base('backup_rehearsal', 'unknown', 'warning', 'No backup workflow runs found', 'Cannot evaluate the recovery rehearsal without a run.', null),
    ];
  }

  const jobs = jobsByRun[String(latest.id)] ?? [];
  const failed = failedSteps(jobs);
  const stepConclusions = new Map();
  for (const job of jobs) for (const step of job?.steps ?? []) stepConclusions.set(String(step?.name ?? '').toLowerCase(), step?.conclusion ?? null);
  const findStep = (needle) => [...stepConclusions.entries()].find(([name]) => name.includes(needle))?.[1] ?? null;
  const uploadConclusion = findStep('upload');
  const rehearsalConclusion = findStep('rehears');

  if (latest.status !== 'completed') {
    return [
      schedule,
      base('backup_workflow', 'unknown', 'info', 'Backup run still in progress', `Run #${latest.run_number ?? latest.id} is ${latest.status}; evaluated again on the next probe.`, latest),
      base('backup_r2_upload', 'unknown', 'info', 'Backup run still in progress', 'Step outcome is not known yet.', latest),
      base('backup_rehearsal', 'unknown', 'info', 'Backup run still in progress', 'Step outcome is not known yet.', latest),
    ];
  }

  if (latest.conclusion === 'success') {
    return [
      schedule,
      base('backup_workflow', 'ok', 'info', 'Backup run succeeded', `Run #${latest.run_number ?? latest.id} completed successfully at ${latest.created_at}.`, latest),
      base('backup_r2_upload', uploadConclusion === 'success' ? 'ok' : 'unknown', 'info', 'R2 upload verification', uploadConclusion === 'success' ? 'Upload and download verification step succeeded.' : 'Upload step conclusion not visible in this run.', latest, { uploadStepConclusion: uploadConclusion }),
      base('backup_rehearsal', rehearsalConclusion === 'success' ? 'ok' : 'unknown', 'info', 'Recovery rehearsal', rehearsalConclusion === 'success' ? 'Recovery rehearsal step succeeded.' : 'Rehearsal step conclusion not visible in this run.', latest, { rehearsalStepConclusion: rehearsalConclusion }),
    ];
  }

  // Failure (or cancellation/other terminal non-success): classify.
  const categories = failed.map(failedStepCategory);
  const kind = (needle) => (categories.includes(needle) ? 'fail' : 'unknown');
  const title = latest.conclusion === 'cancelled' ? 'Backup run was cancelled' : 'Backup run failed';
  const where = failed.length > 0 ? ` Failed step(s): ${failed.slice(0, 5).join('; ')}.` : ' No failed step was reported.';
  return [
    schedule,
    base('backup_workflow', 'fail', 'critical', title, `Run #${latest.run_number ?? latest.id} ended with conclusion "${latest.conclusion}".${where}`, latest, { failedSteps: failed.slice(0, 10).join('; ').slice(0, 200) }),
    base('backup_r2_upload', kind('r2_upload'), 'critical', 'Backup R2 upload verification failed', categories.includes('r2_upload') ? `The upload/download verification step failed: ${where}` : 'The upload step did not fail in this run (it may not have been reached).', latest),
    base('backup_rehearsal', kind('rehearsal'), 'critical', 'Backup recovery rehearsal failed', categories.includes('rehearsal') ? `The recovery rehearsal step failed: ${where}` : 'The rehearsal step did not fail in this run (it may not have been reached).', latest),
  ];
}

/** Turn an HTTP probe result into a check object. */
export function httpCheck({ key, service, url, result, severityDown = 'critical', title }) {
  const evidence = { url, httpStatus: result.status, errorCategory: result.errorCategory };
  if (result.ok) {
    return { key, service, status: 'ok', severity: 'info', title: `${title} is up`, detail: `${result.detail} in ${result.latencyMs} ms`, link: url, latencyMs: result.latencyMs, evidence };
  }
  const unreachable = result.errorCategory !== 'http_status' && result.errorCategory !== 'validation';
  return {
    key,
    service,
    status: 'fail',
    severity: unreachable ? severityDown : 'warning',
    title: unreachable ? `${title} is unreachable` : `${title} is unhealthy`,
    detail: `${result.detail}${result.latencyMs ? ` (after ${result.latencyMs} ms)` : ''}`,
    link: url,
    latencyMs: result.latencyMs,
    evidence,
  };
}

/** Build the full report from the individual results. */
export function buildReport({ now, runUrl, website, api, backupChecks }) {
  return {
    source: 'github-actions',
    checkedAt: now.toISOString(),
    runUrl,
    checks: [website, api, ...backupChecks],
  };
}

/** Render the report as a GitHub step summary (markdown). No secrets involved. */
export function renderSummary(report) {
  const icon = { ok: '✅', fail: '🔴', missed: '⏰', pending: '⏳', unknown: '❔' };
  const lines = [`# VeltrixEye monitoring — ${report.checkedAt}`, '', '| Check | Status | Latency | Detail |', '|---|---|---|---|'];
  for (const check of report.checks) {
    const latency = check.latencyMs === null || check.latencyMs === undefined ? '—' : `${check.latencyMs} ms`;
    lines.push(`| ${check.service}: **${check.title}** | ${icon[check.status] ?? ''} ${check.status} | ${latency} | ${check.detail.replace(/\|/g, '/')} |`);
  }
  return `${lines.join('\n')}\n`;
}

/** True when a check is a failure (the statuses the API alerts on). */
export function isFailing(check) {
  return check?.status === 'fail' || check?.status === 'missed';
}

/**
 * Decide whether a run must end in **failure** (non-zero exit) for a report.
 *
 * Failing the job is a last-resort signal for a human. It exists so that a
 * failing check can never pass silently — and that rule is the same for every
 * check. What differs is what counts as "loud enough":
 *
 *   `website` / `api_ready` — failing, undelivered => the run fails. Delivered
 *       (to the API, or through the direct-send fallback) => the run stays
 *       green, because somebody was told.
 *
 *   `backup_*` — derived from another workflow's runs rather than probed
 *       directly. They are **advisory only when a reporting or alert-delivery
 *       path confirms it reported them** (`reported`), and they fail the job
 *       whenever nothing confirmed delivery. They are never silently green.
 *
 * `reported` means "a working delivery path confirmed this report": an API
 * response, or a direct send that a provider accepted. It is never inferred
 * from a fallback being *enabled* — an unconfigured fallback delivers nothing
 * and must not silence a run.
 *
 * `reportedKeys` names the checks that a delivery path did NOT confirm (the
 * direct-send fallback covers only the checks a provider accepted, so a partial
 * delivery is possible). Those always fail the job, whatever `reported` says.
 *
 * @param {Array<{key:string, status:string}>} checks
 * @param {{ advisoryKeys?: string[], reported?: boolean, reportedKeys?: string[] }} options
 * @returns {{ failsRun: boolean, jobFailing: string[], advisory: string[], advisoryKeys: string[] }}
 */
export function jobFailureDecision(checks, { advisoryKeys = ['backup_schedule', 'backup_workflow', 'backup_r2_upload', 'backup_rehearsal'], reported = false, reportedKeys = [] } = {}) {
  const failing = (checks ?? []).filter(isFailing).map((check) => check.key);
  const advisorySet = new Set(advisoryKeys);
  const unconfirmed = new Set(reportedKeys);
  // Nobody was told: every failing check — website, API and backup alike —
  // must fail the job. There is no advisory tier when delivery is unconfirmed.
  const jobFailing = reported ? failing.filter((key) => unconfirmed.has(key)) : failing;
  // Somebody was told: the run itself need not scream. `backup_*` are labelled
  // advisory (derived from another workflow's runs); a website/API outage is a
  // direct fact and is simply reported.
  const advisory = reported ? failing.filter((key) => advisorySet.has(key) && !unconfirmed.has(key)) : [];
  return { failsRun: jobFailing.length > 0, jobFailing, advisory, advisoryKeys: [...advisorySet] };
}
