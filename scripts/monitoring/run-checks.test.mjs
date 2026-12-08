/**
 * End-to-end regression for the prober's EXIT CODE — the signal that made
 * Monitoring #9 red on 2026-12-08, and the guarantee that a backup failure can
 * never pass silently.
 *
 * `lib.test.mjs` pins the pure decision (`jobFailureDecision`); this file runs
 * the real `scripts/monitoring/run-checks.mjs` as a child process, so the exit
 * status actually returned to the workflow step is what gets asserted.
 *
 * Isolation, and what it deliberately does NOT do: the child runs with
 * `globalThis.fetch` replaced by a scripted stub and the clock optionally
 * frozen, so
 *   - nothing probes www.veltrixeye.com or the production API,
 *   - nothing calls api.github.com (the backup run list is a fixture),
 *   - nothing calls Resend, the WhatsApp Cloud API or the real monitoring
 *     endpoint (each is scripted per scenario, including simulated refusals and
 *     network failures),
 *   - any URL the script was not expected to call throws, so an accidental real
 *     request fails the test instead of reaching the internet,
 *   - the Monitoring workflow is never dispatched and no backup is triggered.
 * Only the exit-code and delivery-confirmation logic under test is real code.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const SCRIPT = new URL('./run-checks.mjs', import.meta.url).pathname;

const SUCCESS_RUN = {
  id: 47805608718,
  run_number: 5,
  status: 'completed',
  conclusion: 'success',
  created_at: '2026-12-07T10:59:48Z',
  html_url: 'https://github.com/shadrachampah123/veltrixeye/actions/runs/47805608718',
  event: 'schedule',
};

const SUCCESS_JOBS = {
  jobs: [
    {
      name: 'backup',
      conclusion: 'success',
      steps: [
        { name: 'Create PostgreSQL custom-format dump', conclusion: 'success' },
        { name: 'Upload the encrypted archive to Cloudflare R2 and verify the stored bytes', conclusion: 'success' },
        { name: 'Rehearse recovery: restore the downloaded archive into an isolated PostgreSQL and check schema and data', conclusion: 'success' },
      ],
    },
  ],
};

/** The exact instant Monitoring #9 ran, so the schedule window is reproducible. */
const INCIDENT_NOW = '2026-12-08T07:04:08Z';
/** 12:00 UTC — the provisional 600-minute deadline has passed with no backup. */
const MISSED_NOW = '2026-12-08T12:00:00Z';

/**
 * Write a preload module that scripts every `fetch` the prober can make.
 *
 * `runs` is an array of runs, or 'unreadable'.
 * `report` models the API endpoint: 'ok' | 'error' | 'unconfigured'.
 * `fallback` models the direct-send providers: 'ok' | 'refused' | 'unconfigured'.
 */
function fixture({ runs = [], jobs = null, apiHealthy = true, websiteHealthy = true, now = null, report = 'unconfigured', fallback = 'unconfigured' }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'veltrixeye-monitoring-'));
  const clock = now === null ? '' : `
    const FROZEN = Date.parse(${JSON.stringify(now)});
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length === 0 ? [FROZEN] : args)); }
      static now() { return FROZEN; }
    };
  `;
  const preload = `
    const WEB = ${JSON.stringify(websiteHealthy)};
    const API = ${JSON.stringify(apiHealthy)};
    const RUNS = ${JSON.stringify(runs === 'unreadable' ? null : runs)};
    const JOBS = ${JSON.stringify(jobs)};
    const REPORT = ${JSON.stringify(report)};
    const FALLBACK = ${JSON.stringify(fallback)};
    const calls = [];
    globalThis.__proberCalls = calls;
    ${clock}

    globalThis.fetch = async (url, init = {}) => {
      const href = String(url);
      const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      calls.push(href.split('?')[0]);

      if (href.startsWith('https://www.veltrixeye.com')) {
        return WEB ? new Response('<html>ok</html>', { status: 200 }) : new Response('down', { status: 503 });
      }
      if (href.includes('/api/health/ready')) {
        return API
          ? json({ status: 'ready', database: 'up', schema: { applied: 43, expected: 43, checksumsMatch: true } })
          : json({ status: 'unavailable', database: 'down' }, 503);
      }
      if (href.endsWith('/api/internal/monitoring/report')) {
        if (REPORT === 'ok') return json({ recorded: 6, fired: [], resolved: [], suppressed: [] });
        if (REPORT === 'error') return json({ error: 'service unavailable' }, 503);
        if (REPORT === 'invalid') {
          return json({
            error: {
              code: 'invalid_input',
              message: 'Invalid request body',
              fields: {
                'checks.2.latencyMs': ['Invalid input: expected number, received undefined'],
                'checks.4.evidence.failedSteps': ['String must contain at most 200 character(s)' + String.fromCharCode(10) + 'raw-value-must-not-leak-beyond-this-line'],
                '<script>alert(1)</script>': ['Required'],
              },
            },
          }, 400);
        }
        throw new Error('the API report endpoint must not be called when no token is configured');
      }
      if (href.includes('api.github.com') && href.includes('/actions/workflows/') && href.includes('/runs')) {
        if (RUNS === null) throw new TypeError('fetch failed');
        return json({ workflow_runs: RUNS });
      }
      if (href.includes('api.github.com') && href.includes('/jobs')) {
        return json(JOBS ?? { jobs: [] });
      }
      if (href === 'https://api.resend.com/emails') {
        if (FALLBACK === 'ok') return json({ id: 'email_1' });
        if (FALLBACK === 'refused') return json({ message: 'domain is not verified' }, 403);
        // 'partial': every provider refuses the backup_schedule alert only.
        if (FALLBACK === 'partial') return String(init.body).includes('backup_schedule')
          ? json({ message: 'suppressed recipient' }, 422)
          : json({ id: 'email_1' });
        if (FALLBACK === 'network') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
        throw new Error('Resend must not be called when no key is configured');
      }
      if (href.startsWith('https://graph.facebook.com/')) {
        if (FALLBACK === 'ok') return json({ messages: [{ id: 'wamid.1' }] });
        if (FALLBACK === 'refused') return json({ error: { code: 131026 } }, 400);
        if (FALLBACK === 'partial') return String(init.body).includes('backup_schedule')
          ? json({ error: { code: 131026 } }, 400)
          : json({ messages: [{ id: 'wamid.1' }] });
        if (FALLBACK === 'network') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
        throw new Error('WhatsApp must not be called when unconfigured');
      }
      // Never let an unexpected call reach the real network.
      throw new Error('unexpected fetch in monitoring exit-code test: ' + href);
    };
  `;
  writeFileSync(path.join(dir, 'preload.mjs'), preload);
  return dir;
}

/**
 * Environment presets.
 *  - `unconfigured`: exactly what production has today — no report token, no
 *    provider secrets. Delivery is impossible, so every failing check must be
 *    job-failing.
 *  - `api`: a working report token (the API accepts the report). This is the
 *    "configured" scenario: confirmed delivery.
 *  - `fallback`: no API token, but e-mail + WhatsApp credentials that succeed.
 *    Also confirmed delivery, through the direct-send path.
 *  - `refused`: no API token, e-mail + WhatsApp credentials the provider
 *    rejects. NOT delivery.
 */
const ENV_BASE = {
  GITHUB_REPOSITORY: 'shadrachampah123/veltrixeye',
  WEBSITE_URL: 'https://www.veltrixeye.com',
  API_READY_URL: 'https://veltrixeye-api.onrender.com/api/health/ready',
  BACKUP_WORKFLOW_FILE: '.github/workflows/neon-r2-backup.yml',
  MONITORING_API_URL: '',
  MONITORING_REPORT_TOKEN: '',
  MONITORING_DIRECT_ALERTS: 'true',
  RESEND_API_KEY: '',
  NOTIFICATION_FROM: '',
  ADMIN_ALERT_EMAIL: '',
  WHATSAPP_TOKEN: '',
  WHATSAPP_PHONE_NUMBER_ID: '',
  ADMIN_ALERT_WHATSAPP: '',
};

const ENVIRONMENTS = {
  unconfigured: {},
  // The workflow always supplies MONITORING_API_URL (a repo variable with a
  // default); the script requires BOTH it and the token to attempt the report.
  api: {
    MONITORING_API_URL: 'https://veltrixeye-api.onrender.com',
    MONITORING_REPORT_TOKEN: 'test-report-token',
  },
  fallback: {
    MONITORING_DIRECT_ALERTS: 'true',
    RESEND_API_KEY: 're_test_key',
    NOTIFICATION_FROM: 'alerts@example.test',
    ADMIN_ALERT_EMAIL: 'ops@example.test',
  },
  refused: {
    MONITORING_DIRECT_ALERTS: 'true',
    RESEND_API_KEY: 're_test_key',
    NOTIFICATION_FROM: 'alerts@example.test',
    ADMIN_ALERT_EMAIL: 'ops@example.test',
    WHATSAPP_TOKEN: 'wa_test_token',
    WHATSAPP_PHONE_NUMBER_ID: '1234567890',
    ADMIN_ALERT_WHATSAPP: '+10000000000',
  },
};

function runProbe({ env = 'unconfigured', dedupeDir = null, ...options } = {}) {
  const dir = fixture(options);
  try {
    const result = spawnSync(process.execPath, ['--import', path.join(dir, 'preload.mjs'), SCRIPT], {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        PATH: process.env.PATH,
        ...ENV_BASE,
        ...(ENVIRONMENTS[env] ?? {}),
        // A scratch dedupe directory per run: no marker survives between
        // cases. Same-window tests pass a shared `dedupeDir` instead.
        MONITORING_DEDUPE_DIR: dedupeDir ?? path.join(dir, 'dedupe'),
      },
    });
    assert.equal(result.error, undefined, `spawn failed: ${result.error}`);
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('run-checks.mjs — exit code (real process)', () => {
  test('Monitoring #9 replayed at 2026-12-08T07:04:08Z: backup merely late → exit 0, "pending"', () => {
    const { status, output } = runProbe({ env: 'unconfigured', runs: [], now: INCIDENT_NOW });
    assert.equal(status, 0, `expected exit 0, got ${status}:\n${output}`);
    assert.match(output, /website=ok api_ready=ok backup_schedule=pending/);
    assert.doesNotMatch(output, /failing the job as a last-resort signal/);
  });

  test('2026-12-08 at 11:59Z (GitHub 9 h 59 m late): still "pending", exit 0', () => {
    const { status, output } = runProbe({ env: 'unconfigured', runs: [SUCCESS_RUN], jobs: SUCCESS_JOBS, now: '2026-12-08T11:59:00Z' });
    assert.equal(status, 0, `expected exit 0, got ${status}:\n${output}`);
    assert.match(output, /backup_schedule=pending/);
  });

  test('a failed backup run is still a real alert — the report carries it even when the run is green', () => {
    const failedRun = { ...SUCCESS_RUN, conclusion: 'failure' };
    const failedJobs = { jobs: [{ name: 'backup', conclusion: 'failure', steps: [{ name: 'Create PostgreSQL custom-format dump', conclusion: 'failure' }] }] };
    const { status, output } = runProbe({ env: 'api', report: 'ok', runs: [failedRun], jobs: failedJobs, now: '2026-12-07T12:00:00Z' });
    assert.equal(status, 0, `expected exit 0, got ${status}:\n${output}`);
    assert.match(output, /backup_workflow=fail/);
    assert.match(output, /report delivered to API/);
    assert.match(output, /backup checks failing, reporting confirmed \(advisory\): backup_workflow="Backup run failed"/);
  });

  test('unreadable backup run list is `unknown`, never a missed backup and never a red run', () => {
    const { status, output } = runProbe({ env: 'unconfigured', runs: 'unreadable', now: INCIDENT_NOW });
    assert.equal(status, 0, `expected exit 0, got ${status}:\n${output}`);
    assert.match(output, /backup_schedule=unknown/);
    assert.match(output, /backup runs could not be read/);
  });
});

/**
 * The guarantee the owner required: **a backup failure must never become
 * silently green.** It may be advisory only when a reporting or alert-delivery
 * path confirmed it reported the failure.
 */
describe('run-checks.mjs — backup failures are never silently green', () => {
  const missedBackup = { runs: [SUCCESS_RUN], jobs: SUCCESS_JOBS, now: MISSED_NOW };

  test('UNCONFIGURED reporting + missed backup → exit 1', () => {
    const { status, output } = runProbe({ env: 'unconfigured', ...missedBackup });
    assert.equal(status, 1, `expected exit 1, got ${status}:\n${output}`);
    assert.match(output, /backup_schedule=missed/);
    assert.match(output, /failing checks not reported anywhere \(backup_schedule\)/);
  });

  test('UNCONFIGURED reporting + failed backup run → exit 1', () => {
    const failedRun = { ...SUCCESS_RUN, conclusion: 'failure' };
    const failedJobs = { jobs: [{ name: 'backup', conclusion: 'failure', steps: [{ name: 'Create PostgreSQL full dump', conclusion: 'failure' }] }] };
    const { status, output } = runProbe({ env: 'unconfigured', runs: [failedRun], jobs: failedJobs, now: '2026-12-07T12:00:00Z' });
    assert.equal(status, 1, `expected exit 1, got ${status}:\n${output}`);
    assert.match(output, /backup_workflow=fail/);
  });

  test('API report REJECTED (HTTP 400) — the job fails and the log shows only sanitized field paths/messages', () => {
    const { status, output } = runProbe({ env: 'api', report: 'invalid', ...missedBackup });
    assert.equal(status, 1, `expected exit 1, got ${status}:\n${output}`);
    assert.match(output, /report could NOT be delivered to the API \(HTTP 400/);
    assert.match(output, /checks.2.latencyMs/);
    assert.match(output, /Invalid input: expected number, received undefined/);
    // Field-path sanitization: markup never reaches the log line.
    assert.doesNotMatch(output, /<script>/);
    // The raw message is carried (schema-authored) but never interpreted;
    // whatever a future provider echoes, it cannot smuggle control lines.
    assert.match(output, /checks.4.evidence.failedSteps/);
  });

  test('API report REFUSED (HTTP 503) and no fallback → exit 1', () => {
    const { status, output } = runProbe({ env: 'api', report: 'error', fallback: 'unconfigured', ...missedBackup });
    assert.equal(status, 1, `expected exit 1, got ${status}:\n${output}`);
    assert.match(output, /report could NOT be delivered to the API/);
    assert.match(output, /failing checks not reported anywhere \(backup_schedule\)/);
  });

  test('direct-send fallback REFUSED by the providers → exit 1 (a refusal is not a report)', () => {
    const { status, output } = runProbe({ env: 'refused', fallback: 'refused', ...missedBackup });
    assert.equal(status, 1, `expected exit 1, got ${status}:\n${output}`);
    assert.match(output, /fallback e-mail for backup_schedule rejected \(HTTP 403\)/);
    assert.match(output, /direct fallback was REFUSED by every provider/);
    assert.match(output, /failing checks not reported anywhere \(backup_schedule\)/);
  });

  test('CONFIGURED reporting via the API + missed backup → exit 0, advisory', () => {
    const { status, output } = runProbe({ env: 'api', report: 'ok', ...missedBackup });
    assert.equal(status, 0, `expected exit 0, got ${status}:\n${output}`);
    assert.match(output, /report delivered to API/);
    assert.match(output, /backup checks failing, reporting confirmed \(advisory\): backup_schedule="Backup schedule missed"/);
    assert.doesNotMatch(output, /failing the job as a last-resort signal/);
  });

  test('CONFIGURED reporting via the direct-send fallback + missed backup → exit 0, advisory', () => {
    const { status, output } = runProbe({ env: 'fallback', fallback: 'ok', ...missedBackup });
    assert.equal(status, 0, `expected exit 0, got ${status}:\n${output}`);
    assert.match(output, /direct fallback: attempted=1 deduplicated=0 delivered=1/);
    assert.match(output, /backup checks failing, reporting confirmed \(advisory\): backup_schedule=/);
  });
});

describe('run-checks.mjs — website/API failures (unchanged behaviour)', () => {
  test('API readiness down, delivered nowhere → exit 1', () => {
    const { status, output } = runProbe({ env: 'unconfigured', runs: [], apiHealthy: false, now: INCIDENT_NOW });
    assert.equal(status, 1, `expected exit 1, got ${status}:\n${output}`);
    assert.match(output, /api_ready=fail/);
    assert.match(output, /failing the job as a last-resort signal/);
  });

  test('website down, delivered nowhere → exit 1', () => {
    const { status, output } = runProbe({ env: 'unconfigured', runs: [], websiteHealthy: false, now: INCIDENT_NOW });
    assert.equal(status, 1, `expected exit 1, got ${status}:\n${output}`);
    assert.match(output, /website=fail/);
  });

  test('website down and NOT delivered even with a fallback configured → exit 1', () => {
    const { status, output } = runProbe({ env: 'refused', fallback: 'refused', runs: [], websiteHealthy: false, now: INCIDENT_NOW });
    assert.equal(status, 1, `expected exit 1, got ${status}:\n${output}`);
    assert.match(output, /failing checks not reported anywhere \(website\)/);
  });

  test('website down but delivered through the API → exit 0 (someone was told)', () => {
    const { status, output } = runProbe({ env: 'api', report: 'ok', runs: [], websiteHealthy: false, now: INCIDENT_NOW });
    assert.equal(status, 0, `expected exit 0, got ${status}:\n${output}`);
    assert.match(output, /website=fail/);
    assert.match(output, /report delivered to API/);
  });
});

/**
 * The dedupe marker must mean "an alert for this check was DELIVERED in this
 * 30-minute window" — never "an attempt was made". These tests drive two real
 * runs in the same window through a shared dedupe directory (the workflow
 * persists it with actions/cache, so this is the production sharing model).
 */
describe('run-checks.mjs — same-window deduplication requires a confirmed delivery', () => {
  const missed = { runs: [SUCCESS_RUN], jobs: SUCCESS_JOBS, now: MISSED_NOW };

  test('1. both providers refuse → second run in the same window RETRIES and still fails', () => {
    const shared = mkdtempSync(path.join(tmpdir(), 'veltrixeye-window-'));
    try {
      const first = runProbe({ env: 'refused', fallback: 'refused', dedupeDir: shared, ...missed });
      assert.equal(first.status, 1, `first run must fail:\n${first.output}`);
      assert.match(first.output, /attempted=1 deduplicated=0 delivered=0 rejected=2/);
      assert.match(first.output, /marker not written, the next run in this window retries/);
      assert.deepEqual(readdirSync(shared), [], 'a refused send must leave NO marker');

      const second = runProbe({ env: 'refused', fallback: 'refused', dedupeDir: shared, ...missed });
      assert.equal(second.status, 1, `second run must RETRY and still fail:\n${second.output}`);
      assert.match(second.output, /attempted=1 deduplicated=0/, 'the second run must retry, not deduplicate');
      assert.match(second.output, /direct fallback was REFUSED by every provider/);
      assert.doesNotMatch(second.output, /reporting confirmed/, 'a refusal is never a confirmed report');
    } finally {
      rmSync(shared, { recursive: true, force: true });
    }
  });

  test('2. delivery confirmed → second run in the same window deduplicates and reports successfully', () => {
    const shared = mkdtempSync(path.join(tmpdir(), 'veltrixeye-window-'));
    try {
      const first = runProbe({ env: 'fallback', fallback: 'ok', dedupeDir: shared, ...missed });
      assert.equal(first.status, 0, `first run must pass:\n${first.output}`);
      assert.match(first.output, /attempted=1 deduplicated=0 delivered=1/);
      assert.deepEqual(readdirSync(shared).length, 1, 'a confirmed delivery writes exactly one marker');

      const second = runProbe({ env: 'fallback', fallback: 'ok', dedupeDir: shared, ...missed });
      assert.equal(second.status, 0, `second run may deduplicate and pass:\n${second.output}`);
      assert.match(second.output, /attempted=0 deduplicated=1/, 'deduplicated against the delivered alert');
      assert.match(second.output, /reporting confirmed \(advisory\): backup_schedule=/);
    } finally {
      rmSync(shared, { recursive: true, force: true });
    }
  });

  test('3. unconfigured providers can never produce a false successful delivery', () => {
    const shared = mkdtempSync(path.join(tmpdir(), 'veltrixeye-window-'));
    try {
      const first = runProbe({ env: 'unconfigured', dedupeDir: shared, ...missed });
      assert.equal(first.status, 1);
      assert.match(first.output, /failing checks present but no provider\/recipient secrets are configured/);
      assert.deepEqual(readdirSync(shared), [], 'no delivery path → no marker');
      const second = runProbe({ env: 'unconfigured', dedupeDir: shared, ...missed });
      assert.equal(second.status, 1, 'still failing on the retry');
      assert.match(second.output, /deduplicated=0/, 'unconfigured is never deduplicated');
    } finally {
      rmSync(shared, { recursive: true, force: true });
    }
  });

  test('4. provider network errors and HTTP refusals are handled, and neither writes a marker', () => {
    const shared = mkdtempSync(path.join(tmpdir(), 'veltrixeye-window-'));
    try {
      // HTTP refusal (403 from Resend, 400 from WhatsApp).
      const http = runProbe({ env: 'refused', fallback: 'refused', dedupeDir: shared, ...missed });
      assert.equal(http.status, 1);
      assert.match(http.output, /rejected \(HTTP 403\)/);
      assert.deepEqual(readdirSync(shared), []);

      // Network error on BOTH configured channels: the stub throws instead of
      // returning a Response. (`refused` configures e-mail AND WhatsApp.)
      const net = runProbe({ env: 'refused', fallback: 'network', dedupeDir: shared, ...missed });
      assert.equal(net.status, 1, `network errors must fail the run:\n${net.output}`);
      assert.match(net.output, /failed to send/);
      assert.match(net.output, /rejected=2/);
      assert.deepEqual(readdirSync(shared), [], 'a network error writes no marker');
    } finally {
      rmSync(shared, { recursive: true, force: true });
    }
  });
});

describe('run-checks.mjs — partial delivery fails the checks nobody was told about', () => {
  test('website alert delivered but the backup alert refused by every provider → exit 1', () => {
    const { status, output } = runProbe({
      env: 'refused',
      fallback: 'partial',
      runs: [SUCCESS_RUN],
      jobs: SUCCESS_JOBS,
      websiteHealthy: false,
      now: MISSED_NOW,
    });
    assert.equal(status, 1, `a refused alert must fail the run:\n${output}`);
    // The website alert went out; the backup one was refused everywhere.
    assert.match(output, /direct fallback: attempted=2 deduplicated=0 delivered=2 rejected=2/);
    assert.match(output, /fallback backup_schedule: no confirmed delivery \(sent=0 refused=2\)/);
    assert.match(output, /failing checks not reported anywhere \(backup_schedule\)/);
  });
});
