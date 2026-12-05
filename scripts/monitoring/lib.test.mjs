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
    assert.equal(BACKUP_GRACE_MINUTES, 60);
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

  test('no run in the window and the grace period has passed → missed', () => {
    const now = new Date('2026-12-04T03:05:00Z');
    const checks = byKey(evaluateBackup({ runs: [], jobsByRun: {}, now, workflowFile: FILE }));
    assert.equal(checks.backup_schedule.status, 'missed');
    assert.equal(checks.backup_schedule.severity, 'critical');
  });

  test('unreadable run list → every backup check is unknown, never "missed"', () => {
    const now = new Date('2026-12-04T06:00:00Z'); // four hours past the 02:00 schedule point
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

  test('yesterday’s successful run does not count for today’s window; before the grace it is still pending', () => {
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
    assert.match(summary, /Backup not yet due/);
    assert.doesNotMatch(summary, /ghp_|Bearer |AKIA[0-9A-Z]{8}|password\s*[:=]/i);
  });
});
