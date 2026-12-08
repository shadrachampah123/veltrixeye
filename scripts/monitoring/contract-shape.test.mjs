/**
 * Contract-shape pinning for the monitoring prober's check objects.
 *
 * Why this file exists: on 2026-12-08 every monitoring report was rejected by
 * the API with HTTP 400 (Monitoring #10, run 48140197591). The backup checks
 * built by `base()` in lib.mjs omitted the `latencyMs` key that
 * `monitoringCheckSchema` requires, and a failing backup reported
 * `evidence.failedSteps` as an array although the contract's evidence union
 * only admits string | number | boolean | null. No test anywhere compared the
 * prober's output with the accepted contract, so the drift was invisible.
 *
 * These tests pin, WITHOUT importing the contracts package (the prober is a
 * dependency-free script and this file must stay runnable under plain
 * `node --test`), exactly what the contract accepts:
 *   - each check carries exactly the nine contract keys;
 *   - `latencyMs` is present (nullable int >= 0) on HTTP and backup checks;
 *   - every `evidence` value is a string of at most 200 chars, a finite
 *     number, a boolean, or null.
 * The real round-trip against `monitoringReportSchema` lives in
 * packages/contracts/test/monitoring-report-roundtrip.test.ts.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildReport, evaluateBackup, httpCheck } from './lib.mjs';

const FILE = '.github/workflows/neon-r2-backup.yml';
const KEYS = ['detail', 'evidence', 'key', 'latencyMs', 'link', 'service', 'severity', 'status', 'title'];

const run = (over = {}) => ({
  id: 1,
  run_number: 7,
  status: 'completed',
  conclusion: 'success',
  created_at: '2026-12-08T10:00:00Z',
  html_url: 'https://github.com/o/r/actions/runs/1',
  event: 'schedule',
  ...over,
});
const jobsWith = (steps) => [
  {
    name: 'backup',
    conclusion: steps.every(([, c]) => c !== 'failure') ? 'success' : 'failure',
    steps: steps.map(([name, conclusion]) => ({ name, conclusion })),
  },
];
const NOW = new Date('2026-12-08T13:00:00Z'); // after the 12:00 missed deadline

function everyBranch() {
  const branches = {};
  branches.error = evaluateBackup({ runs: [], jobsByRun: {}, error: 'GitHub API HTTP 500', now: NOW, workflowFile: FILE });
  branches.noRuns = evaluateBackup({ runs: [], jobsByRun: {}, now: NOW, workflowFile: FILE });
  branches.pending = evaluateBackup({ runs: [], jobsByRun: {}, now: new Date('2026-12-08T06:00:00Z'), workflowFile: FILE });
  branches.missed = evaluateBackup({ runs: [], jobsByRun: {}, now: NOW, workflowFile: FILE });
  branches.inProgress = evaluateBackup({
    runs: [run({ status: 'in_progress', conclusion: null })],
    jobsByRun: {},
    now: NOW,
    workflowFile: FILE,
  });
  branches.success = evaluateBackup({
    runs: [run()],
    jobsByRun: { 1: jobsWith([['Create dump', 'success'], ['Upload the encrypted archive to Cloudflare R2 and verify the stored bytes', 'success'], ['Rehearse recovery: restore the downloaded archive into an isolated PostgreSQL and check schema and data', 'success']]) },
    now: NOW,
    workflowFile: FILE,
  });
  branches.successUnreadableSteps = evaluateBackup({
    runs: [run()],
    jobsByRun: { 1: [] },
    now: NOW,
    workflowFile: FILE,
  });
  branches.failureUpload = evaluateBackup({
    runs: [run({ conclusion: 'failure' })],
    jobsByRun: { 1: jobsWith([['Create dump', 'success'], ['Upload the encrypted archive to Cloudflare R2 and verify the stored bytes', 'failure']]) },
    now: NOW,
    workflowFile: FILE,
  });
  branches.failureRehearsal = evaluateBackup({
    runs: [run({ conclusion: 'failure' })],
    jobsByRun: { 1: jobsWith([['Rehearse recovery: restore the downloaded archive into an isolated PostgreSQL and check schema and data', 'failure']]) },
    now: NOW,
    workflowFile: FILE,
  });
  branches.cancelled = evaluateBackup({
    runs: [run({ conclusion: 'cancelled' })],
    jobsByRun: { 1: [] },
    now: NOW,
    workflowFile: FILE,
  });
  return branches;
}

const EVIDENCE_VALUE_OK = (value) =>
  value === null ||
  typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value)) ||
  (typeof value === 'string' && value.length <= 200);

function expectContractCheck(check, label) {
  assert.deepEqual(Object.keys(check).sort(), KEYS, `${label}: exactly the contract keys must be present`);
  assert.equal(typeof check.key, 'string');
  assert.ok(check.service.length >= 1 && check.service.length <= 80, `${label}: service length`);
  assert.ok(['ok', 'fail', 'missed', 'pending', 'unknown'].includes(check.status), `${label}: status enum`);
  assert.ok(['info', 'warning', 'critical'].includes(check.severity), `${label}: severity enum`);
  assert.ok(check.title.length >= 1 && check.title.length <= 160, `${label}: title length`);
  assert.ok(check.detail.length <= 1000, `${label}: detail length`);
  assert.ok(check.link === null || /^https?:\/\/.+/.test(check.link), `${label}: link must be null or an https URL`);
  assert.ok(check.latencyMs === null || (Number.isInteger(check.latencyMs) && check.latencyMs >= 0), `${label}: latencyMs must be null or an int >= 0`);
  assert.ok(check.evidence === null || typeof check.evidence === 'object', `${label}: evidence shape`);
  for (const [k, v] of Object.entries(check.evidence ?? {})) {
    assert.ok(EVIDENCE_VALUE_OK(v), `${label}: evidence.${k} has an unsupported value type (${Array.isArray(v) ? 'array' : typeof v})`);
  }
}

describe('backup-check contract shape — every branch', () => {
  const branches = everyBranch();
  for (const [branch, checks] of Object.entries(branches)) {
    for (const check of checks) {
      test(`${branch}:${check.key} matches the contract shape`, () => {
        expectContractCheck(check, `${branch}:${check.key}`);
      });
    }
  }
});

describe('HTTP-check contract shape', () => {
  test('website ok', () => {
    expectContractCheck(httpCheck({ key: 'website', service: 'Website', url: 'https://www.veltrixeye.com', result: { ok: true, status: 200, latencyMs: 120, errorCategory: null, detail: 'HTTP 200' }, title: 'Site' }), 'website ok');
  });
  test('website down — unreachable', () => {
    expectContractCheck(httpCheck({ key: 'website', service: 'Website', url: 'https://www.veltrixeye.com', result: { ok: false, status: null, latencyMs: 15000, errorCategory: 'connection', detail: 'connection failed' }, title: 'Site' }), 'website down');
  });
  test('api_ready unhealthy — http_status', () => {
    expectContractCheck(httpCheck({ key: 'api_ready', service: 'API', url: 'https://api', result: { ok: false, status: 503, latencyMs: 800, errorCategory: 'http_status', detail: 'HTTP 503' }, title: 'API readiness' }), 'api unhealthy');
  });
  test('api_ready failing — validation', () => {
    expectContractCheck(httpCheck({ key: 'api_ready', service: 'API', url: 'https://api', result: { ok: false, status: 200, latencyMs: 300, errorCategory: 'validation', detail: 'status is not ready' }, title: 'API readiness' }), 'api validation');
  });
});

test('buildReport output shape — all-success report carries the required field end to end', () => {
  const now = new Date('2026-12-08T13:00:00Z');
  const website = httpCheck({ key: 'website', service: 'Website', url: 'https://www.veltrixeye.com', result: { ok: true, status: 200, latencyMs: 120, errorCategory: null, detail: 'HTTP 200' }, title: 'Site' });
  const api = httpCheck({ key: 'api_ready', service: 'API', url: 'https://api', result: { ok: true, status: 200, latencyMs: 90, errorCategory: null, detail: 'HTTP 200' }, title: 'API readiness' });
  const backup = evaluateBackup({
    runs: [run({ created_at: '2026-12-08T12:50:20Z' })],
    jobsByRun: { 1: jobsWith([['Upload the encrypted archive to Cloudflare R2 and verify the stored bytes', 'success'], ['Rehearse recovery: restore the downloaded archive into an isolated PostgreSQL and check schema and data', 'success']]) },
    now,
    workflowFile: FILE,
  });
  const report = buildReport({ now, runUrl: 'https://github.com/o/r/actions/runs/6', website, api, backupChecks: backup });
  assert.equal(report.checks.length, 6);
  for (const check of report.checks) expectContractCheck(check, `report:${check.key}`);
});
