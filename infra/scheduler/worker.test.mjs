import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

/**
 * Records every call and replays canned responses in order. A response of
 * `{ hang: true }` models an origin that never answers: the promise only
 * settles when the caller aborts through `init.signal` (or after 2 s with an
 * error if the caller passed no signal, so a missing timeout fails instead
 * of hanging the suite).
 */
function fakeFetch(responses) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body ?? null, signal: init.signal ?? null });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    if (next?.hang) {
      await new Promise((_, reject) => {
        const fallback = setTimeout(() => reject(new Error('fake fetch: hung origin but the caller passed no AbortSignal')), 2_000);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(fallback);
          const aborted = new Error('This operation was aborted');
          aborted.name = 'AbortError';
          reject(aborted);
        }, { once: true });
      });
    }
    return new Response(next?.body ?? null, { status: next?.status ?? 204 });
  };
  return { impl, calls };
}

const BASE_ENV = { OWNER: 'shadrachampah123', REPO: 'veltrixeye', GITHUB_TOKEN: 'ghp_synthetic_token_for_tests' };
/** The 04:00 UTC dead-man's check on 2026-12-05 (a day whose 02:00 backup did NOT run). */
const NOW = new Date('2026-12-05T04:00:00Z');
const HEALTH_URL = 'https://veltrixeye-api.onrender.com/api/health';
const DISPATCH_BASE = 'https://api.github.com/repos/shadrachampah123/veltrixeye/actions/workflows';
const FAIL_URL = 'https://hc-ping.example/fail';

describe('resolveConfig', () => {
  test('defaults are explicit and owner/repo/token come from env', () => {
    const cfg = resolveConfig({ ...BASE_ENV });
    assert.equal(cfg.owner, 'shadrachampah123');
    assert.equal(cfg.repo, 'veltrixeye');
    assert.equal(cfg.ref, 'main');
    assert.equal(cfg.apiHealthUrl, HEALTH_URL);
    assert.equal(cfg.monitoringWorkflow, 'monitoring.yml');
    assert.equal(cfg.backupWorkflow, 'neon-r2-backup.yml');
    assert.equal(cfg.backupMaxAgeHours, 24, 'one backup per day: 24 h');
    assert.equal(cfg.keepAliveTimeoutMs, 60_000, 'covers a Render cold start');
    assert.equal(cfg.failUrl, '');
    assert.equal(resolveConfig({}).owner, '');
    assert.equal(resolveConfig({ BACKUP_MAX_AGE_HOURS: 'not-a-number' }).backupMaxAgeHours, 24);
    assert.equal(resolveConfig({ KEEPALIVE_TIMEOUT_MS: 'not-a-number' }).keepAliveTimeoutMs, 60_000);
    assert.equal(resolveConfig({ BACKUP_MAX_AGE_HOURS: '12', KEEPALIVE_TIMEOUT_MS: '5000' }).backupMaxAgeHours, 12);
    assert.equal(resolveConfig({ KEEPALIVE_TIMEOUT_MS: '5000' }).keepAliveTimeoutMs, 5_000);
  });
});

describe('wrangler.toml consistency', () => {
  const toml = readFileSync(new URL('./wrangler.toml', import.meta.url), 'utf8');
  test('the deployed cron expressions are exactly the three the code handles', () => {
    const block = /crons\s*=\s*\[([^\]]*)\]/.exec(toml)?.[1];
    assert.ok(block, 'wrangler.toml has a [triggers] crons list');
    const crons = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
    assert.deepEqual(crons, [CRON_EVERY_10, CRON_BACKUP, CRON_BACKUP_CHECK].sort(), 'Cloudflare routes by string: a mismatch would make every tick a failed "no handler"');
  });
  test('the deployed numeric knobs equal the code defaults', () => {
    const value = (name) => new RegExp(`^${name}\\s*=\\s*"([^"]*)"`, 'm').exec(toml)?.[1];
    assert.equal(Number(value('BACKUP_MAX_AGE_HOURS')), resolveConfig({}).backupMaxAgeHours, 'BACKUP_MAX_AGE_HOURS in wrangler.toml must match the code default');
    assert.equal(Number(value('KEEPALIVE_TIMEOUT_MS')), resolveConfig({}).keepAliveTimeoutMs, 'KEEPALIVE_TIMEOUT_MS in wrangler.toml must match the code default');
  });
  test('wrangler.toml carries no secret-looking assignment', () => {
    assert.doesNotMatch(toml, /^\s*(GITHUB_TOKEN|DEAD_MANS_SWITCH_FAIL_URL)\s*=/m, 'secrets are set with `wrangler secret put`, never written to wrangler.toml');
    assert.doesNotMatch(toml, /gh[pousr]_[A-Za-z0-9]{10,}/, 'no token literal');
  });
});

describe('keepAlive', () => {
  test('is a plain GET on the health endpoint with no credentials, bounded by an AbortSignal', async () => {
    const ff = fakeFetch([{ status: 200, body: '{"status":"ok"}' }]);
    const result = await keepAlive(resolveConfig(BASE_ENV), ff.impl);
    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
    assert.equal(ff.calls.length, 1);
    assert.equal(ff.calls[0].method, 'GET');
    assert.equal(ff.calls[0].url, HEALTH_URL);
    assert.equal(ff.calls[0].headers.authorization, undefined);
    assert.equal(typeof ff.calls[0].signal?.addEventListener, 'function', 'the request carries an abort signal so a hung origin cannot delay the dispatch that follows');
    assert.equal(ff.calls[0].signal.aborted, false, 'a completed request leaves the signal un-aborted');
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
  test('an origin that never answers is bounded by KEEPALIVE_TIMEOUT_MS and reported as a timeout', async () => {
    const cfg = resolveConfig({ ...BASE_ENV, KEEPALIVE_TIMEOUT_MS: '20' });
    const startedAt = Date.now();
    const result = await keepAlive(cfg, fakeFetch([{ hang: true }]).impl);
    assert.equal(result.ok, false);
    assert.equal(result.status, null);
    assert.match(result.detail, /no answer within 20 ms/);
    assert.ok(Date.now() - startedAt < 1_500, 'returned promptly after the timeout, did not hang');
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
    assert.equal(hasRecentSuccess([fresh, stale, failedFresh], NOW, 24), true);
    assert.equal(hasRecentSuccess([stale, failedFresh], NOW, 24), false);
    assert.equal(hasRecentSuccess([fresh], new Date('2026-12-06T04:00:01Z'), 24), false, '24 h and 1 s later the same run is outside the window');
    assert.equal(hasRecentSuccess([], NOW, 24), false);
    assert.equal(hasRecentSuccess([{ conclusion: 'success', updated_at: '2026-12-04T04:00:00Z' }], NOW, 24), true, 'exactly 24 h old still counts');
    assert.equal(hasRecentSuccess([{ conclusion: 'success', updated_at: '2026-12-04T03:59:59Z' }], NOW, 24), false);
    assert.equal(hasRecentSuccess([{ conclusion: null, updated_at: '2026-12-05T03:59:00Z' }], NOW, 24), false, 'a run still in progress is not a success');
  });
  test('REGRESSION: yesterday\'s on-time success does not hide today\'s missed backup at the 04:00 check', () => {
    // Daily backups finish ~1 min after the 02:00 UTC schedule. Today's did not run.
    const yesterdayOnly = [{ conclusion: 'success', updated_at: '2026-12-04T02:01:00Z' }];
    assert.equal(hasRecentSuccess(yesterdayOnly, NOW, 24), false, 'with the 24 h default yesterday\'s success is already stale → the check must alert');
    assert.equal(hasRecentSuccess(yesterdayOnly, NOW, 26), true, 'the former 26 h default still counted yesterday\'s run → a single missed day was never reported');
    assert.equal(hasRecentSuccess([{ conclusion: 'success', updated_at: '2026-12-05T02:01:00Z' }], NOW, 24), true, 'today\'s on-time success satisfies the check');
    assert.equal(hasRecentSuccess([{ conclusion: 'success', updated_at: '2026-12-05T03:30:00Z' }], NOW, 24), true, 'today\'s late-but-successful run satisfies the check');
  });
});

describe('checkBackup', () => {
  const runsUrl = `${DISPATCH_BASE}/neon-r2-backup.yml/runs?per_page=5`;
  const withRuns = (runs) => JSON.stringify({ workflow_runs: runs });
  test('recent successful run → ok, no dead-man ping even when a fail URL is configured', async () => {
    const ff = fakeFetch([{ status: 200, body: withRuns([{ conclusion: 'success', updated_at: '2026-12-05T02:40:00Z' }]) }]);
    const result = await checkBackup(resolveConfig({ ...BASE_ENV, DEAD_MANS_SWITCH_FAIL_URL: FAIL_URL }), ff.impl, NOW);
    assert.equal(result.ok, true);
    assert.equal(ff.calls.length, 1);
    assert.equal(ff.calls[0].url, runsUrl);
    assert.equal(ff.calls[0].method, 'GET');
  });
  test('REGRESSION: only yesterday\'s successful run (today\'s backup never started) → fail URL pinged', async () => {
    const ff = fakeFetch([{ status: 200, body: withRuns([{ conclusion: 'success', updated_at: '2026-12-04T02:01:00Z' }]) }, { status: 200 }]);
    const result = await checkBackup(resolveConfig({ ...BASE_ENV, DEAD_MANS_SWITCH_FAIL_URL: FAIL_URL }), ff.impl, NOW);
    assert.equal(result.ok, false);
    assert.equal(ff.calls.length, 2);
    assert.equal(ff.calls[1].url, FAIL_URL);
    assert.equal(ff.calls[1].headers.authorization, undefined, 'the fail URL is its own credential; no GitHub token is sent to it');
    assert.match(result.detail, /no successful backup run within 24 h; dead-man's switch pinged/);
  });
  test('no recent success → pings the fail URL and reports a failure', async () => {
    const ff = fakeFetch([{ status: 200, body: withRuns([{ conclusion: 'success', updated_at: '2026-12-03T02:10:00Z' }]) }, { status: 200 }]);
    const result = await checkBackup(resolveConfig({ ...BASE_ENV, DEAD_MANS_SWITCH_FAIL_URL: FAIL_URL }), ff.impl, NOW);
    assert.equal(result.ok, false);
    assert.equal(ff.calls.length, 2);
    assert.equal(ff.calls[1].url, FAIL_URL);
    assert.equal(ff.calls[1].headers.authorization, undefined, 'the fail URL is its own credential; no GitHub token is sent to it');
    assert.match(result.detail, /dead-man's switch pinged/);
  });
  test('a failed run today does not count even though it is recent', async () => {
    const ff = fakeFetch([{ status: 200, body: withRuns([{ conclusion: 'failure', updated_at: '2026-12-05T02:20:00Z' }, { conclusion: 'success', updated_at: '2026-12-04T02:05:00Z' }]) }, { status: 200 }]);
    const result = await checkBackup(resolveConfig({ ...BASE_ENV, DEAD_MANS_SWITCH_FAIL_URL: FAIL_URL }), ff.impl, NOW);
    assert.equal(result.ok, false);
    assert.equal(ff.calls.length, 2, 'fail URL pinged');
  });
  test('no recent success and no fail URL → failure that says nobody was notified', async () => {
    const ff = fakeFetch([{ status: 200, body: withRuns([]) }]);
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
  test('*/10: a hung health endpoint cannot block the Monitoring dispatch beyond the timeout', async () => {
    const cfg = resolveConfig({ ...BASE_ENV, KEEPALIVE_TIMEOUT_MS: '20' });
    const ff = fakeFetch([{ hang: true }, { status: 204 }]);
    const startedAt = Date.now();
    const outcome = await runCron(CRON_EVERY_10, cfg, { fetch: ff.impl, now: () => NOW });
    assert.equal(outcome.ok, false, 'the keep-alive timeout is a reported failure');
    assert.equal(ff.calls.length, 2, 'the dispatch still happened');
    assert.equal(ff.calls[1].url, `${DISPATCH_BASE}/monitoring.yml/dispatches`);
    assert.ok(Date.now() - startedAt < 1_500);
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
  test('an unknown cron does nothing and reports a FAILURE (config drift must be visible)', async () => {
    const ff = fakeFetch([]);
    const outcome = await runCron('0 0 1 * *', resolveConfig(BASE_ENV), { fetch: ff.impl, now: () => NOW });
    assert.equal(outcome.ok, false, 'a tick that did nothing must not look green');
    assert.equal(ff.calls.length, 0);
    assert.match(outcome.results[0].detail, /no handler for "0 0 1 \* \*"/);
    assert.match(outcome.results[0].detail, /nothing was done/);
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
      rejected = false;
      const callsBefore = ff.calls.length;
      await worker.scheduled({ cron: '0 0 1 * *' }, BASE_ENV, { waitUntil: (p) => { awaited = p; } });
      await awaited.catch(() => { rejected = true; });
      assert.equal(rejected, true, 'an unknown cron expression must reject so the Cron Event turns red');
      assert.equal(ff.calls.length, callsBefore, 'the unknown cron made no request');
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
