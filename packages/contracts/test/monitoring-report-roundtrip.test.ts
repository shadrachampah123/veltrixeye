/**
 * Round-trip guard: the REAL report builder from the GitHub Actions prober
 * (scripts/monitoring/lib.mjs) must produce a report the REAL contract
 * (monitoringReportSchema, ./src/user-notifications.ts) accepts.
 *
 * This is the exact pair that drifted on 2026-12-08: every monitoring report
 * returned HTTP 400 at POST /api/internal/monitoring/report (Monitoring #10,
 * run 48140197591) because the prober's backup checks omitted the required
 * `latencyMs` key, and a failing backup attached a `string[]` to `evidence`.
 * No test compared the two sides; unit tests on both sides stayed green while
 * the path from prober to API was dead. These round-trips close that gap.
 *
 * The prober is dependency-free ESM; importing it here (tsx, full workspace)
 * is safe and is the only way to exercise the real builder.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { monitoringReportSchema, MONITORING_CHECK_KEYS } from '../src/index.js';
// @ts-expect-error — plain ESM module without type declarations
import { buildReport, evaluateBackup, httpCheck } from '../../../scripts/monitoring/lib.mjs';

const FILE = '.github/workflows/neon-r2-backup.yml';
const NOW = new Date('2026-12-08T13:00:00Z');

const run = (over: Record<string, unknown> = {}) => ({
  id: 1,
  run_number: 7,
  status: 'completed',
  conclusion: 'success',
  created_at: '2026-12-08T12:50:20Z',
  html_url: 'https://github.com/o/r/actions/runs/1',
  event: 'schedule',
  ...over,
});
const jobsWith = (steps: Array<[string, string]>) => [
  {
    name: 'backup',
    conclusion: steps.every(([, c]) => c !== 'failure') ? 'success' : 'failure',
    steps: steps.map(([name, conclusion]) => ({ name, conclusion })),
  },
];
const websiteOk = httpCheck({ key: 'website', service: 'Website', url: 'https://www.veltrixeye.com', result: { ok: true, status: 200, latencyMs: 120, errorCategory: null, detail: 'HTTP 200' }, title: 'Site' });
const apiOk = httpCheck({ key: 'api_ready', service: 'API', url: 'https://api.test/api/health/ready', result: { ok: true, status: 200, latencyMs: 90, errorCategory: null, detail: 'HTTP 200' }, title: 'API readiness' });

describe('monitoring report round-trip (prober → contract)', () => {
  it('all-success report validates against monitoringReportSchema', () => {
    const backup = evaluateBackup({
      runs: [run()],
      jobsByRun: { 1: jobsWith([['Upload the encrypted archive to Cloudflare R2 and verify the stored bytes', 'success'], ['Rehearse recovery: restore the downloaded archive into an isolated PostgreSQL and check schema and data', 'success']]) },
      now: NOW,
      workflowFile: FILE,
    });
    const report = buildReport({ now: NOW, runUrl: 'https://github.com/shadrachampah123/veltrixeye/actions/runs/6', website: websiteOk, api: apiOk, backupChecks: backup });
    const parsed = monitoringReportSchema.safeParse(report);
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
    assert.equal(report.checks.length, 6);
    assert.deepEqual([...report.checks.map((c: { key: string }) => c.key)].sort(), [...MONITORING_CHECK_KEYS].sort());
  });

  it('failing-backup report (failed upload + unreachable website) validates against monitoringReportSchema', () => {
    const websiteFail = httpCheck({ key: 'website', service: 'Website', url: 'https://www.veltrixeye.com', result: { ok: false, status: null, latencyMs: 15000, errorCategory: 'connection', detail: 'connection failed' }, title: 'Site' });
    const backup = evaluateBackup({
      runs: [run({ conclusion: 'failure' })],
      jobsByRun: { 1: jobsWith([['Create dump', 'success'], ['Upload the encrypted archive to Cloudflare R2 and verify the stored bytes', 'failure']]) },
      now: NOW,
      workflowFile: FILE,
    });
    const report = buildReport({ now: NOW, runUrl: 'https://github.com/shadrachampah123/veltrixeye/actions/runs/7', website: websiteFail, api: apiOk, backupChecks: backup });
    const parsed = monitoringReportSchema.safeParse(report);
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
    const failedStepEvidence = JSON.stringify(parsed.success ? parsed.data.checks.find((c) => c.key === 'backup_workflow')?.evidence : null);
    assert.equal(typeof failedStepEvidence, 'string', 'backup_workflow evidence must survive JSON round-trip');
    assert.doesNotMatch(failedStepEvidence, /\[/, 'evidence must not carry arrays');
  });

  it('the schema genuinely enforces the contract — a report missing latencyMs is rejected', () => {
    const backup = evaluateBackup({ runs: [], jobsByRun: {}, now: NOW, workflowFile: FILE });
    const report = buildReport({ now: NOW, runUrl: null, website: websiteOk, api: apiOk, backupChecks: backup });
    const stripped = { ...report, checks: report.checks.map(({ latencyMs: _latencyMs, ...rest }: { latencyMs: unknown }) => rest) };
    assert.equal(monitoringReportSchema.safeParse(stripped).success, false, 'a report without latencyMs must NOT validate');
  });
});
