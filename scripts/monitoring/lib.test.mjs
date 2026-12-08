/**
 * Tests for scripts/monitoring/lib.mjs — the stateless evaluation the prober
 * performs before handing a report to the API.
 *
 * The distinction that matters most operationally: a backup workflow that has
 * NOT YET reached its 02:00 UTC window (+ grace) is `pending`, never `missed`;
 * a workflow that should have run and did not is `missed`; a workflow that ran
 * and failed is `fail`, classified by the step that failed.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BACKUP_GRACE_MINUTES,
  BACKUP_SCHEDULE_HOUR_UTC,
  buildReport,
  checkHttp,
  evaluateBackup,
  failedStepCategory,
  failedSteps,
  httpCheck,
  jobFailureDecision,
  lastScheduledAt,
  renderSummary,
  validateReadiness,
} from './lib.mjs';

const FILE = '.github/workflows/neon-r2-backup.yml';
const run = (over = {}) => ({
  id: 1,
  run_number: 7,
  status: 'completed',
  conclusion: 'success',
  created_at: '2026-12-04T02:03:00Z',
  html_url: 'https://github.com/o/r/actions/runs/1',
  event: 'schedule',
  ...over,
});
const jobsWith = (steps) => [
  { name: 'backup', conclusion: steps.every(([, c]) => c !== 'failure') ? 'success' : 'failure', steps: steps.map(([name, conclusion]) => ({ name, conclusion })) },
];
const byKey = (checks) => Object.fromEntries(checks.map((c) => [c.key, c]));

describe('lastScheduledAt', () => {
  test('before 02:00 UTC resolves to yesterday 02:00; after, to today 02:00', () => {
    assert.equal(lastScheduledAt(new Date('2026-12-04T01:59:00Z')).toISOString(), '2026-12-03T02:00:00.000Z');
    assert.equal(lastScheduledAt(new Date('2026-12-04T02:00:00Z')).toISOString(), '2026-12-04T02:00:00.000Z');
    assert.equal(lastScheduledAt(new Date('2026-12-04T23:30:00Z')).toISOString(), '2026-12-04T02:00:00.000Z');
    assert.equal(BACKUP_SCHEDULE_HOUR_UTC, 2);
    // 600 minutes = 12:00 UTC. Pinned deliberately: the value has to clear
    // GitHub's observed 8–9 h late delivery of the 02:00 schedule tick (see
    // the regression block at the bottom of this file). Changing it back to a
    // short grace re-opens the 2026-12-08 false alarm.
    assert.equal(BACKUP_GRACE_MINUTES, 600);
  });

  test('the late-start deadline is 12:00 UTC: a 10 hour late tick is still pending, 10 h 1 m is missed', () => {
    const pending = byKey(evaluateBackup({ runs: [], jobsByRun: {}, now: new Date('2026-12-08T11:59:00Z'), workflowFile: FILE }));
    assert.equal(pending.backup_schedule.evidence.dueAt, '2026-12-08T12:00:00.000Z');
    assert.equal(pending.backup_schedule.status, 'pending');
    const missed = byKey(evaluateBackup({ runs: [], jobsByRun: {}, now: new Date('2026-12-08T12:00:00Z'), workflowFile: FILE }));
    assert.equal(missed.backup_schedule.status, 'missed');
  });

  test('the pending title says "late", never "not yet due" (02:00 long passed is not "not yet due")', () => {
    const checks = byKey(evaluateBackup({ runs: [], jobsByRun: {}, now: new Date('2026-12-08T09:54:00Z'), workflowFile: FILE }));
    assert.equal(checks.backup_schedule.status, 'pending');
    assert.equal(checks.backup_schedule.title, 'Backup not yet late');
    assert.match(checks.backup_schedule.detail, /2026-12-08T02:00:00\.000Z/);
    assert.match(checks.backup_schedule.detail, /2026-12-08T12:00:00\.000Z/);
  });
});

describe('failedStepCategory / failedSteps', () => {
  test('maps the workflow step names to check keys and lists only failed steps', () => {
    assert.equal(failedStepCategory('Create PostgreSQL custom-format dump'), 'dump');
    assert.equal(failedStepCategory('Upload the encrypted archive to Cloudflare R2 and verify the stored bytes'), 'r2_upload');
    assert.equal(failedStepCategory('Rehearse recovery: restore the downloaded archive'), 'rehearsal');
    assert.equal(failedStepCategory('Encrypt the dump and verify'), 'encrypt');
    assert.equal(failedStepCategory('Delete daily backups older than the retention window'), 'retention');
    assert.equal(failedStepCategory('Validate required secrets'), 'other');
    const failed = failedSteps([
      { name: 'backup', conclusion: 'failure', steps: [{ name: 'Validate required secrets', conclusion: 'success' }, { name: 'Upload the archive', conclusion: 'failure' }, { name: 'Rehearse recovery', conclusion: 'skipped' }] },
    ]);
    assert.deepEqual(failed, ['Upload the archive']);
    assert.deepEqual(failedSteps([{ name: 'job', conclusion: 'failure', steps: [] }]), ['job']);
  });
});

describe('evaluateBackup — schedule', () => {
  test('no run in the window and the grace period has not passed → pending (NOT a failure)', () => {
    const now = new Date('2026-12-04T02:30:00Z');
    const checks = byKey(evaluateBackup({ runs: [], jobsByRun: {}, now, workflowFile: FILE }));
    assert.equal(checks.backup_schedule.status, 'pending');
    assert.equal(checks.backup_schedule.severity, 'info');
    assert.equal(checks.backup_workflow.status, 'unknown');
  });

  test('no run in the window and the late-start deadline has passed → missed', () => {
    const now = new Date('2026-12-04T12:05:00Z');
    const checks = byKey(evaluateBackup({ runs: [], jobsByRun: {}, now, workflowFile: FILE }));
    assert.equal(checks.backup_schedule.status, 'missed');
    assert.equal(checks.backup_schedule.severity, 'critical');
  });

  test('unreadable run list → every backup check is unknown, never "missed"', () => {
    const now = new Date('2026-12-04T18:00:00Z'); // sixteen hours past the 02:00 schedule point
    const checks = evaluateBackup({ runs: [], jobsByRun: {}, error: 'GITHUB_REPOSITORY not set', now, workflowFile: '.github/workflows/neon-r2-backup.yml' });
    assert.equal(checks.length, 4);
    assert.deepEqual(checks.map((c) => c.status), ['unknown', 'unknown', 'unknown', 'unknown']);
    assert.match(checks[0].detail, /could not be read/);
    assert.match(checks[0].detail, /unknown/);
    assert.doesNotMatch(checks[0].title, /missed/i);
    // Same instant, runs readable but absent → genuinely missed (critical).
    const missed = evaluateBackup({ runs: [], jobsByRun: {}, now, workflowFile: '.github/workflows/neon-r2-backup.yml' });
    assert.equal(missed[0].status, 'missed');
  });

  test('a run started in the window → schedule ok even if it failed (that is a different check)', () => {
    const now = new Date('2026-12-04T02:20:00Z');
    const checks = byKey(evaluateBackup({ runs: [run({ conclusion: 'failure' })], jobsByRun: { 1: jobsWith([['Create PostgreSQL custom-format dump', 'failure']]) }, now, workflowFile: FILE }));
    assert.equal(checks.backup_schedule.status, 'ok');
    assert.equal(checks.backup_workflow.status, 'fail');
  });

  test('yesterday’s successful run does not count for today’s window; before the deadline it is still pending', () => {
    const now = new Date('2026-12-04T02:10:00Z');
    const checks = byKey(evaluateBackup({ runs: [run({ id: 9, created_at: '2026-12-03T02:01:00Z' })], jobsByRun: {}, now, workflowFile: FILE }));
    assert.equal(checks.backup_schedule.status, 'pending');
    assert.equal(checks.backup_workflow.status, 'ok');
  });
});

describe('evaluateBackup — run outcome', () => {
  test('successful run: workflow, upload and rehearsal are ok', () => {
    const now = new Date('2026-12-04T02:30:00Z');
    const checks = byKey(
      evaluateBackup({
        runs: [run()],
        jobsByRun: { 1: jobsWith([['Create PostgreSQL custom-format dump', 'success'], ['Upload the encrypted archive', 'success'], ['Rehearse recovery', 'success']]) },
        now,
        workflowFile: FILE,
      }),
    );
    assert.equal(checks.backup_workflow.status, 'ok');
    assert.equal(checks.backup_r2_upload.status, 'ok');
    assert.equal(checks.backup_rehearsal.status, 'ok');
    assert.equal(checks.backup_workflow.link, 'https://github.com/o/r/actions/runs/1');
    assert.equal(checks.backup_workflow.evidence.runNumber, 7);
  });

  test('dump step failed → workflow fail, later steps unknown (never claimed ok)', () => {
    const now = new Date('2026-12-04T02:30:00Z');
    const checks = byKey(
      evaluateBackup({
        runs: [run({ conclusion: 'failure' })],
        jobsByRun: { 1: jobsWith([['Create PostgreSQL custom-format dump', 'failure'], ['Upload the encrypted archive', 'skipped'], ['Rehearse recovery', 'skipped']]) },
        now,
        workflowFile: FILE,
      }),
    );
    assert.equal(checks.backup_workflow.status, 'fail');
    assert.equal(checks.backup_workflow.severity, 'critical');
    assert.match(checks.backup_workflow.detail, /Failed step\(s\): Create PostgreSQL custom-format dump/);
    assert.equal(checks.backup_r2_upload.status, 'unknown');
    assert.equal(checks.backup_rehearsal.status, 'unknown');
  });

  test('R2 upload verification failed → backup_r2_upload fail', () => {
    const now = new Date('2026-12-04T02:30:00Z');
    const checks = byKey(
      evaluateBackup({
        runs: [run({ conclusion: 'failure' })],
        jobsByRun: { 1: jobsWith([['Create PostgreSQL custom-format dump', 'success'], ['Upload the encrypted archive to Cloudflare R2 and verify the stored bytes', 'failure'], ['Rehearse recovery', 'skipped']]) },
        now,
        workflowFile: FILE,
      }),
    );
    assert.equal(checks.backup_workflow.status, 'fail');
    assert.equal(checks.backup_r2_upload.status, 'fail');
    assert.equal(checks.backup_r2_upload.severity, 'critical');
    assert.equal(checks.backup_rehearsal.status, 'unknown');
  });

  test('recovery rehearsal failed → backup_rehearsal fail (the archive may not be restorable)', () => {
    const now = new Date('2026-12-04T02:30:00Z');
    const checks = byKey(
      evaluateBackup({
        runs: [run({ conclusion: 'failure' })],
        jobsByRun: { 1: jobsWith([['Create PostgreSQL custom-format dump', 'success'], ['Upload the encrypted archive', 'success'], ['Rehearse recovery: restore the downloaded archive', 'failure']]) },
        now,
        workflowFile: FILE,
      }),
    );
    assert.equal(checks.backup_workflow.status, 'fail');
    assert.equal(checks.backup_r2_upload.status, 'unknown');
    assert.equal(checks.backup_rehearsal.status, 'fail');
    assert.equal(checks.backup_rehearsal.title, 'Backup recovery rehearsal failed');
  });

  test('a run still in progress is unknown for every run-derived check and changes no state', () => {
    const now = new Date('2026-12-04T02:10:00Z');
    const checks = byKey(evaluateBackup({ runs: [run({ status: 'in_progress', conclusion: null })], jobsByRun: {}, now, workflowFile: FILE }));
    assert.equal(checks.backup_schedule.status, 'ok');
    assert.equal(checks.backup_workflow.status, 'unknown');
    assert.equal(checks.backup_r2_upload.status, 'unknown');
    assert.equal(checks.backup_rehearsal.status, 'unknown');
  });

  test('the newest run is evaluated even when older runs are listed first', () => {
    const now = new Date('2026-12-04T02:30:00Z');
    const checks = byKey(
      evaluateBackup({
        runs: [run({ id: 1, run_number: 1, created_at: '2026-12-03T02:00:00Z' }), run({ id: 2, run_number: 2, conclusion: 'failure' })],
        jobsByRun: { 2: jobsWith([['Create PostgreSQL custom-format dump', 'failure']]) },
        now,
        workflowFile: FILE,
      }),
    );
    assert.equal(checks.backup_workflow.status, 'fail');
    assert.equal(checks.backup_workflow.evidence.runId, 2);
  });
});

describe('HTTP checks', () => {
  const fakeFetch = (impl) => async (url, init) => impl(url, init);

  test('2xx is ok; 503 is unhealthy (warning); timeouts and connection errors are unreachable (critical)', async () => {
    const ok = await checkHttp('https://example.test', { fetchImpl: fakeFetch(async () => new Response('ok', { status: 200 })) });
    assert.equal(ok.ok, true);
    assert.equal(ok.status, 200);
    const unhealthy = await checkHttp('https://example.test', { fetchImpl: fakeFetch(async () => new Response('nope', { status: 503 })) });
    assert.equal(unhealthy.ok, false);
    assert.equal(unhealthy.errorCategory, 'http_status');
    const refused = await checkHttp('https://example.test', { fetchImpl: fakeFetch(async () => { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); }) });
    assert.equal(refused.errorCategory, 'connection');
    const dns = await checkHttp('https://example.test', { fetchImpl: fakeFetch(async () => { throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); }) });
    assert.equal(dns.errorCategory, 'dns');
    const timeout = await checkHttp('https://example.test', { fetchImpl: fakeFetch((_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))))), timeoutMs: 20 });
    assert.equal(timeout.errorCategory, 'timeout');

    assert.equal(httpCheck({ key: 'website', service: 'Website', url: 'https://w', result: ok, title: 'Site' }).status, 'ok');
    assert.equal(httpCheck({ key: 'website', service: 'Website', url: 'https://w', result: unhealthy, title: 'Site' }).severity, 'warning');
    assert.equal(httpCheck({ key: 'website', service: 'Website', url: 'https://w', result: refused, title: 'Site' }).severity, 'critical');
    assert.equal(httpCheck({ key: 'website', service: 'Website', url: 'https://w', result: refused, title: 'Site' }).title, 'Site is unreachable');
  });

  test('readiness validation: the API success contract status="ready" passes', async () => {
    const good = await checkHttp('https://api.test/api/health/ready', {
      fetchImpl: fakeFetch(async () => new Response(JSON.stringify({ status: 'ready', database: 'up', schema: { applied: 41, expected: 41, checksumsMatch: true } }), { status: 200 })),
      validate: validateReadiness,
    });
    assert.equal(good.ok, true);
    assert.equal(good.errorCategory, null);
    assert.equal(validateReadiness({ status: 'ready', database: 'up' }), true);
  });

  test('readiness validation: status="ok" (the liveness contract) is NOT accepted as ready', async () => {
    // `/api/health` (liveness) answers status:"ok"; `/api/health/ready` never does.
    // Accepting it here would let a mis-pointed API_READY_URL report "ready" from
    // a process whose database and migration state were never verified.
    const liveness = await checkHttp('https://api.test/api/health', {
      fetchImpl: fakeFetch(async () => new Response(JSON.stringify({ status: 'ok' }), { status: 200 })),
      validate: validateReadiness,
    });
    assert.equal(liveness.ok, false);
    assert.equal(liveness.status, 200);
    assert.equal(liveness.errorCategory, 'validation');
    assert.match(liveness.detail, /status=ready/);
    const check = httpCheck({ key: 'api_ready', service: 'API', url: 'https://api.test/api/health/ready', result: liveness, title: 'API readiness' });
    assert.equal(check.status, 'fail');
    assert.equal(check.severity, 'warning');
    assert.equal(check.title, 'API readiness is unhealthy');
  });

  test('readiness validation: unhealthy payloads fail (503 unavailable, 200 unavailable, missing/wrong status, non-JSON, empty)', async () => {
    const probe = async (body, status) => checkHttp('https://api.test/api/health/ready', {
      fetchImpl: fakeFetch(async () => new Response(body, { status })),
      validate: validateReadiness,
    });
    // The API's real unhealthy shape: HTTP 503 { status: 'unavailable', … }.
    const unavailable503 = await probe(JSON.stringify({ status: 'unavailable', database: 'down' }), 503);
    assert.equal(unavailable503.ok, false);
    assert.equal(unavailable503.errorCategory, 'http_status');
    // Defensive: a proxy rewriting 503 → 200 must still not pass.
    const unavailable200 = await probe(JSON.stringify({ status: 'unavailable', database: 'up', reason: 'pending migrations' }), 200);
    assert.equal(unavailable200.ok, false);
    assert.equal(unavailable200.errorCategory, 'validation');
    // Missing status, wrong casing, wrong key, non-JSON, empty body.
    for (const body of ['{}', JSON.stringify({ status: 'OK' }), JSON.stringify({ ready: true }), 'not json', '']) {
      const result = await probe(body, 200);
      assert.equal(result.ok, false, `body ${JSON.stringify(body)} must not pass readiness`);
      assert.equal(result.errorCategory, 'validation');
    }
    assert.equal(validateReadiness(null), 'readiness payload was not a JSON object');
    assert.equal(validateReadiness('ready'), 'readiness payload was not a JSON object');
    assert.equal(validateReadiness({ status: 'ok' }), 'readiness payload did not report status=ready');
    // An unreachable API is critical, not a mere "unhealthy" warning.
    const down = httpCheck({ key: 'api_ready', service: 'API', url: 'https://api.test/api/health/ready', result: { ok: false, status: null, latencyMs: 15000, errorCategory: 'timeout', detail: 'no response within 15000 ms' }, title: 'API readiness' });
    assert.equal(down.status, 'fail');
    assert.equal(down.severity, 'critical');
    assert.equal(down.title, 'API readiness is unreachable');
  });

  test('wiring pin: run-checks.mjs probes readiness through validateReadiness, not an inline status literal', () => {
    const source = readFileSync(new URL('./run-checks.mjs', import.meta.url), 'utf8');
    assert.match(source, /checkHttp\(apiUrl, \{ validate: validateReadiness \}\)/);
    assert.doesNotMatch(source, /status === 'ok'/);
    assert.doesNotMatch(source, /status=ok/);
  });

  test('report + summary carry every check and no secret-shaped values', () => {
    const now = new Date('2026-12-04T02:30:00Z');
    const website = httpCheck({ key: 'website', service: 'Website', url: 'https://www.veltrixeye.com', result: { ok: true, status: 200, latencyMs: 120, errorCategory: null, detail: 'HTTP 200' }, title: 'Site' });
    const api = httpCheck({ key: 'api_ready', service: 'API', url: 'https://api', result: { ok: false, status: null, latencyMs: 15000, errorCategory: 'timeout', detail: 'no response within 15000 ms' }, title: 'API readiness' });
    const backup = evaluateBackup({ runs: [], jobsByRun: {}, now, workflowFile: FILE });
    const report = buildReport({ now, runUrl: 'https://github.com/o/r/actions/runs/5', website, api, backupChecks: backup });
    assert.equal(report.checks.length, 6);
    assert.equal(report.source, 'github-actions');
    const summary = renderSummary(report);
    assert.match(summary, /API readiness/);
    assert.match(summary, /Backup not yet late/);
    assert.doesNotMatch(summary, /ghp_|Bearer |AKIA[0-9A-Z]{8}|password\s*[:=]/i);
  });
});

/**
 * Regression — Monitoring #9, run 48007399487, 2026-12-08.
 *
 * Observed job log (step "Probe and report", 07:04:08–07:04:10Z):
 *   [monitoring] website=ok api_ready=ok backup_schedule=missed
 *                backup_workflow=ok … backup_rehearsal=ok
 *   [monitoring] direct fallback: failing checks present but no
 *                provider/recipient secrets are configured
 *   [monitoring] failing checks could not be reported anywhere — failing the job
 *   ##[error]Process completed with exit code 1.
 *
 * Nothing operational was wrong except that GitHub had not delivered the
 * 02:00 backup tick (indeed no `schedule` event was delivered on 2026-12-08).
 * The same assertion failed runs #4 (2026-12-06) and #7 (2026-12-07) in the
 * identical 02:00–11:00 UTC window, while those days' backup runs started
 * 8 h 00 m and 8 h 59 m late — i.e. the probe's 60-minute grace was shorter
 * than GitHub's own delivery delay.
 *
 * The `backup_*` scenarios use the headline from the incident captured above,
 * run through the exit-code logic.
 */
describe('regression: Monitoring #9 (2026-12-08) — a late GitHub schedule tick is not a prober failure', () => {
  // The runs the prober could see at 2026-12-08T07:04Z: newest is 12-07 10:59.
  const observedRuns = [
    { id: 47805608718, run_number: 5, status: 'completed', conclusion: 'success', created_at: '2026-12-07T10:59:48Z', html_url: 'https://github.com/shadrachampah123/veltrixeye/actions/runs/47805608718', event: 'schedule' },
    { id: 47635727849, run_number: 4, status: 'completed', conclusion: 'success', created_at: '2026-12-06T09:56:07Z', html_url: 'https://github.com/shadrachampah123/veltrixeye/actions/runs/47635727849', event: 'schedule' },
    { id: 47508420957, run_number: 3, status: 'completed', conclusion: 'success', created_at: '2026-12-05T10:15:22Z', html_url: 'https://github.com/shadrachampah123/veltrixeye/actions/runs/47508420957', event: 'schedule' },
  ];
  const okJobs = {
    47805608718: jobsWith([
      ['Create PostgreSQL custom-format dump', 'success'],
      ['Upload the encrypted archive to Cloudflare R2 and verify the stored bytes', 'success'],
      ['Rehearse recovery: restore the downloaded archive into an isolated PostgreSQL and check schema and data', 'success'],
    ]),
  };
  const allOk = (over = {}) => [
    { key: 'website', service: 'Website', status: 'ok', severity: 'info', title: 'www.veltrixeye.com is up', detail: '', link: null, latencyMs: 200, evidence: null },
    { key: 'api_ready', service: 'API', status: 'ok', severity: 'info', title: 'API readiness is up', detail: '', link: null, latencyMs: 300, evidence: null },
    ...evaluateBackup({ runs: observedRuns, jobsByRun: okJobs, now: new Date(over.now ?? '2026-12-08T07:04:08Z'), workflowFile: FILE }),
  ];

  test('the exact 2026-12-08T07:04:08Z probe now reports six ok/pending checks and no failure', () => {
    const checks = allOk();
    assert.deepEqual(checks.map((c) => `${c.key}=${c.status}`), [
      'website=ok', 'api_ready=ok', 'backup_schedule=pending', 'backup_workflow=ok', 'backup_r2_upload=ok', 'backup_rehearsal=ok',
    ]);
    const decision = jobFailureDecision(checks, { reported: false });
    assert.equal(decision.failsRun, false, 'Monitoring #9 must not fail on a pending backup schedule');
    assert.deepEqual(decision.jobFailing, []);
    assert.deepEqual(decision.advisory, []);
  });

  test('the grace clears every observed late backup start (8 h 0 m and 8 h 59 m late)', () => {
    // Each probe below is the one that failed on 2026-12-06 and 2026-12-07.
    for (const now of ['2026-12-06T09:30:20Z', '2026-12-07T07:55:22Z']) {
      const checks = byKey(evaluateBackup({ runs: observedRuns.filter((r) => Date.parse(r.created_at) < Date.parse(now)), jobsByRun: okJobs, now: new Date(now), workflowFile: FILE }));
      assert.equal(checks.backup_schedule.status, 'pending', `probe at ${now} must not report missed`);
    }
  });

  const missedOn1208 = () => allOk({ now: '2026-12-08T12:00:00Z' });

  test('the missed backup itself is unchanged: still `missed`, still critical, still in the report', () => {
    const schedule = missedOn1208().find((c) => c.key === 'backup_schedule');
    assert.equal(schedule.status, 'missed');
    assert.equal(schedule.severity, 'critical');
    assert.match(schedule.detail, /No neon-r2-backup\.yml run has started since 2026-12-08T02:00:00\.000Z/);
  });

  const failingBackupChecks = () => [
    ...allOk().filter((c) => !c.key.startsWith('backup_')),
    ...evaluateBackup({
      runs: [{ ...observedRuns[0], conclusion: 'failure' }],
      jobsByRun: { 47805608718: jobsWith([['Create PostgreSQL custom-format dump', 'failure']]) },
      now: new Date('2026-12-07T12:00:00Z'),
      workflowFile: FILE,
    }),
  ];

  /**
   * The delivery matrix the owner required: a backup failure may be advisory
   * ONLY when reporting/delivery is confirmed. Every "not confirmed" case must
   * fail the job — never silently green.
   */
  describe('backup failures are never silently green', () => {
    test('UNCONFIGURED reporting (API token unset, fallback unconfigured) + missed schedule → job FAILS', () => {
      const decision = jobFailureDecision(missedOn1208(), { reported: false });
      assert.equal(decision.failsRun, true, 'a missed backup with no reporting path must be red');
      assert.deepEqual(decision.jobFailing, ['backup_schedule']);
      assert.deepEqual(decision.advisory, []);
    });

    test('UNCONFIGURED reporting + failed backup workflow run → job FAILS', () => {
      const decision = jobFailureDecision(failingBackupChecks(), { reported: false });
      assert.equal(decision.failsRun, true);
      // A failed dump is classified `dump`, so upload/rehearsal stay `unknown`
      // (never claimed ok) rather than failing — by design.
      assert.deepEqual(decision.jobFailing, ['backup_workflow']);
      assert.deepEqual(decision.advisory, []);
    });

    test('CONFIGURED reporting (report accepted by the API / alert delivered) + missed schedule → advisory, exit 0', () => {
      const decision = jobFailureDecision(missedOn1208(), { reported: true });
      assert.equal(decision.failsRun, false);
      assert.deepEqual(decision.jobFailing, []);
      assert.deepEqual(decision.advisory, ['backup_schedule']);
    });

    test('CONFIGURED reporting + failed backup workflow run → advisory, exit 0', () => {
      const decision = jobFailureDecision(failingBackupChecks(), { reported: true });
      assert.equal(decision.failsRun, false);
      assert.deepEqual(decision.advisory, ['backup_workflow']);
    });

    test('a failing backup schedule plus a failing website is red for BOTH reasons when undelivered', () => {
      const checks = missedOn1208().map((c) => (c.key === 'website' ? { ...c, status: 'fail', severity: 'critical', title: 'www.veltrixeye.com is unreachable' } : c));
      const decision = jobFailureDecision(checks, { reported: false });
      assert.equal(decision.failsRun, true);
      assert.deepEqual(decision.jobFailing.sort(), ['backup_schedule', 'website']);
    });

    test('when reported, the backup part is labelled advisory and the run is green', () => {
      // Delivery is confirmed, so *somebody has been told* about both the
      // website failure and the missed backup; the report is the signal.
      const checks = missedOn1208().map((c) => (c.key === 'website' ? { ...c, status: 'fail', severity: 'critical', title: 'www.veltrixeye.com is unreachable' } : c));
      const decision = jobFailureDecision(checks, { reported: true });
      assert.equal(decision.failsRun, false);
      assert.deepEqual(decision.jobFailing, []);
      assert.deepEqual(decision.advisory, ['backup_schedule'], 'only backup checks carry the advisory label');
    });

    test('a failing /api/health/ready fails the job when nothing could be delivered (last-resort signal intact)', () => {
      const checks = allOk().map((c) => (c.key === 'api_ready' ? { ...c, status: 'fail', severity: 'critical', title: 'API readiness is unhealthy' } : c));
      const decision = jobFailureDecision(checks, { reported: false });
      assert.equal(decision.failsRun, true);
      assert.deepEqual(decision.jobFailing, ['api_ready']);
    });

    test('a failing website fails the job when nothing could be delivered', () => {
      const checks = allOk().map((c) => (c.key === 'website' ? { ...c, status: 'fail', severity: 'critical', title: 'www.veltrixeye.com is unreachable' } : c));
      assert.equal(jobFailureDecision(checks, { reported: false }).failsRun, true);
    });

    test('delivered website/API failures do not fail the job (the red run is only the fallback)', () => {
      const checks = allOk().map((c) => (c.key === 'api_ready' ? { ...c, status: 'fail' } : c));
      assert.equal(jobFailureDecision(checks, { reported: true }).failsRun, false);
    });
  });
});

