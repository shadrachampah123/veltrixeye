import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import worker, {
  CRON_BACKUP,
  CRON_BACKUP_CHECK,
  CRON_EVERY_10,
  checkBackup,
  dispatchWorkflow,
  hasRecentSuccess,
  keepAlive,
  resolveConfig,
  runCron,
} from './worker.mjs';

/** Records every call and replays canned responses in order. */
function fakeFetch(responses) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body ?? null });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return new Response(next?.body ?? null, { status: next?.status ?? 204 });
  };
  return { impl, calls };
}

const BASE_ENV = { OWNER: 'shadrachampah123', REPO: 'veltrixeye', GITHUB_TOKEN: 'ghp_synthetic_token_for_tests' };
const NOW = new Date('2026-12-05T04:00:00Z');
const HEALTH_URL = 'https://veltrixeye-api.onrender.com/api/health';
const DISPATCH_BASE = 'https://api.github.com/repos/shadrachampah123/veltrixeye/actions/workflows';

describe('resolveConfig', () => {
  test('defaults are explicit and owner/repo/token come from env', () => {
    const cfg = resolveConfig({ ...BASE_ENV });
    assert.equal(cfg.owner, 'shadrachampah123');
    assert.equal(cfg.repo, 'veltrixeye');
    assert.equal(cfg.ref, 'main');
    assert.equal(cfg.apiHealthUrl, HEALTH_URL);
    assert.equal(cfg.monitoringWorkflow, 'monitoring.yml');
    assert.equal(cfg.backupWorkflow, 'neon-r2-backup.yml');
    assert.equal(cfg.backupMaxAgeHours, 26);
    assert.equal(cfg.failUrl, '');
    assert.equal(resolveConfig({}).owner, '');
    assert.equal(resolveConfig({ BACKUP_MAX_AGE_HOURS: 'not-a-number' }).backupMaxAgeHours, 26);
  });
});

describe('keepAlive', () => {
  test('is a plain GET on the health endpoint with no credentials', async () => {
    const ff = fakeFetch([{ status: 200, body: '{"status":"ok"}' }]);
    const result = await keepAlive(resolveConfig(BASE_ENV), ff.impl);
    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
    assert.equal(ff.calls.length, 1);
    assert.equal(ff.calls[0].method, 'GET');
    assert.equal(ff.calls[0].url, HEALTH_URL);
    assert.equal(ff.calls[0].headers.authorization, undefined);
    assert.doesNotMatch(JSON.stringify(result), /ghp_/);
  });
  test('a 503 or a network failure is reported, never thrown', async () => {
    const down = await keepAlive(resolveConfig(BASE_ENV), fakeFetch([{ status: 503 }]).impl);
    assert.equal(down.ok, false);
    assert.equal(down.status, 503);
    const crashed = await keepAlive(resolveConfig(BASE_ENV), fakeFetch([new Error('ECONNRESET')]).impl);
    assert.equal(crashed.ok, false);
    assert.match(crashed.detail, /request failed: ECONNRESET/);
  });
});

describe('dispatchWorkflow', () => {
  test('POSTs workflow_dispatch for REF with a bearer token; 204 is success', async () => {
    const ff = fakeFetch([{ status: 204 }]);
    const result = await dispatchWorkflow(resolveConfig(BASE_ENV), 'monitoring.yml', ff.impl);
    assert.equal(result.ok, true);
    assert.equal(result.status, 204);
    assert.equal(ff.calls.length, 1);
    const call = ff.calls[0];
    assert.equal(call.method, 'POST');
    assert.equal(call.url, `${DISPATCH_BASE}/monitoring.yml/dispatches`);
    assert.equal(call.headers.authorization, `Bearer ${BASE_ENV.GITHUB_TOKEN}`);
    assert.equal(call.headers.accept, 'application/vnd.github+json');
    assert.equal(call.headers['x-github-api-version'], '2022-11-28');
    assert.deepEqual(JSON.parse(call.body), { ref: 'main' });
    assert.doesNotMatch(JSON.stringify(result), /ghp_/);
  });
  test('without a token it fails closed and makes no request', async () => {
    const ff = fakeFetch([]);
    const result = await dispatchWorkflow(resolveConfig({ ...BASE_ENV, GITHUB_TOKEN: '' }), 'monitoring.yml', ff.impl);
    assert.equal(result.ok, false);
    assert.match(result.detail, /GITHUB_TOKEN secret is not set/);
    assert.equal(ff.calls.length, 0);
  });
  test('a non-204 answer (403/422) is a failure with the status only', async () => {
    const result = await dispatchWorkflow(resolveConfig(BASE_ENV), 'monitoring.yml', fakeFetch([{ status: 403, body: '{"message":"Resource not accessible by integration"}' }]).impl);
    assert.equal(result.ok, false);
    assert.equal(result.status, 403);
    assert.doesNotMatch(result.detail, /Resource not accessible/);
  });
});

describe('hasRecentSuccess', () => {
  test('counts only conclusion=success runs updated within the window (inclusive boundary)', () => {
    const fresh = { conclusion: 'success', updated_at: '2026-12-05T03:00:00Z' };
    const stale = { conclusion: 'success', updated_at: '2026-12-03T02:10:00Z' };
    const failedFresh = { conclusion: 'failure', updated_at: '2026-12-05T03:30:00Z' };
    assert.equal(hasRecentSuccess([fresh, stale, failedFresh], NOW, 26), true);
    assert.equal(hasRecentSuccess([stale, failedFresh], NOW, 26), false);
    assert.equal(hasRecentSuccess([fresh], new Date('2026-12-06T06:00:00Z'), 26), false, '27 h later the same run is outside the window');
    assert.equal(hasRecentSuccess([], NOW, 26), false);
    assert.equal(hasRecentSuccess([{ conclusion: 'success', updated_at: '2026-12-04T02:00:00Z' }], NOW, 26), true, 'exactly 26 h old still counts');
  });
});

describe('checkBackup', () => {
  const runsUrl = `${DISPATCH_BASE}/neon-r2-backup.yml/runs?per_page=5`;
  test('recent successful run → ok, no dead-man ping even when a fail URL is configured', async () => {
    const ff = fakeFetch([{ status: 200, body: JSON.stringify({ workflow_runs: [{ conclusion: 'success', updated_at: '2026-12-05T02:40:00Z' }] }) }]);
    const result = await checkBackup(resolveConfig({ ...BASE_ENV, DEAD_MANS_SWITCH_FAIL_URL: 'https://hc-ping.example/fail' }), ff.impl, NOW);
    assert.equal(result.ok, true);
    assert.equal(ff.calls.length, 1);
    assert.equal(ff.calls[0].url, runsUrl);
    assert.equal(ff.calls[0].method, 'GET');
  });
  test('no recent success → pings the fail URL and reports a failure', async () => {
    const ff = fakeFetch([{ status: 200, body: JSON.stringify({ workflow_runs: [{ conclusion: 'success', updated_at: '2026-12-03T02:10:00Z' }] }) }, { status: 200 }]);
    const result = await checkBackup(resolveConfig({ ...BASE_ENV, DEAD_MANS_SWITCH_FAIL_URL: 'https://hc-ping.example/fail' }), ff.impl, NOW);
    assert.equal(result.ok, false);
    assert.equal(ff.calls.length, 2);
    assert.equal(ff.calls[1].url, 'https://hc-ping.example/fail');
    assert.equal(ff.calls[1].headers.authorization, undefined, 'the fail URL is its own credential; no GitHub token is sent to it');
    assert.match(result.detail, /dead-man's switch pinged/);
  });
  test('no recent success and no fail URL → failure that says nobody was notified', async () => {
    const ff = fakeFetch([{ status: 200, body: JSON.stringify({ workflow_runs: [] }) }]);
    const result = await checkBackup(resolveConfig(BASE_ENV), ff.impl, NOW);
    assert.equal(result.ok, false);
    assert.equal(ff.calls.length, 1);
    assert.match(result.detail, /nobody was notified/);
  });
  test('unreadable run listing is a failure, never "backup fine"', async () => {
    const ff = fakeFetch([{ status: 403, body: '{"message":"nope"}' }]);
    const result = await checkBackup(resolveConfig(BASE_ENV), ff.impl, NOW);
    assert.equal(result.ok, false);
    assert.equal(result.status, 403);
    assert.doesNotMatch(result.detail, /nope/);
  });
});

describe('runCron decision table', () => {
  test('*/10: keep-alive then Monitoring dispatch', async () => {
    const ff = fakeFetch([{ status: 200 }, { status: 204 }]);
    const outcome = await runCron(CRON_EVERY_10, resolveConfig(BASE_ENV), { fetch: ff.impl, now: () => NOW });
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.results.map((r) => r.action), ['keepalive', 'dispatch:monitoring.yml']);
    assert.equal(ff.calls[0].url, HEALTH_URL);
    assert.equal(ff.calls[1].url, `${DISPATCH_BASE}/monitoring.yml/dispatches`);
  });
  test('*/10: a down API is reported but the Monitoring dispatch is still attempted', async () => {
    const ff = fakeFetch([{ status: 503 }, { status: 204 }]);
    const outcome = await runCron(CRON_EVERY_10, resolveConfig(BASE_ENV), { fetch: ff.impl, now: () => NOW });
    assert.equal(outcome.ok, false);
    assert.equal(ff.calls.length, 2);
  });
  test('0 2 * * *: backup dispatch only (no keep-alive, no check)', async () => {
    const ff = fakeFetch([{ status: 204 }]);
    const outcome = await runCron(CRON_BACKUP, resolveConfig(BASE_ENV), { fetch: ff.impl, now: () => NOW });
    assert.equal(outcome.ok, true);
    assert.equal(ff.calls.length, 1);
    assert.equal(ff.calls[0].url, `${DISPATCH_BASE}/neon-r2-backup.yml/dispatches`);
  });
  test('0 4 * * *: backup dead-man check only', async () => {
    const ff = fakeFetch([{ status: 200, body: JSON.stringify({ workflow_runs: [{ conclusion: 'success', updated_at: '2026-12-05T02:40:00Z' }] }) }]);
    const outcome = await runCron(CRON_BACKUP_CHECK, resolveConfig(BASE_ENV), { fetch: ff.impl, now: () => NOW });
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.results.map((r) => r.action), ['backup-check']);
  });
  test('an unknown cron does nothing and says so', async () => {
    const ff = fakeFetch([]);
    const outcome = await runCron('0 0 1 * *', resolveConfig(BASE_ENV), { fetch: ff.impl, now: () => NOW });
    assert.equal(outcome.ok, true);
    assert.equal(ff.calls.length, 0);
    assert.match(outcome.results[0].detail, /no handler/);
  });
});

describe('Worker entry points', () => {
  test('scheduled() runs the tick inside waitUntil and surfaces failures as rejections', async () => {
    const ff = fakeFetch([{ status: 200 }, { status: 204 }]);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ff.impl;
    try {
      let awaited = null;
      await worker.scheduled({ cron: CRON_EVERY_10 }, BASE_ENV, { waitUntil: (p) => { awaited = p; } });
      assert.ok(awaited instanceof Promise);
      await awaited;
      assert.equal(ff.calls.length, 2);
      let rejected = false;
      await worker.scheduled({ cron: CRON_BACKUP_CHECK }, BASE_ENV, { waitUntil: (p) => { awaited = p; } });
      await awaited.catch(() => { rejected = true; });
      assert.equal(rejected, true, 'a failed tick (no token-backed listing here: 204 without body → no runs → no success) must reject so Cron Events shows it');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
  test('fetch() answers a plain health document', async () => {
    const response = await worker.fetch();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok', service: 'veltrixeye-scheduler' });
  });
});
