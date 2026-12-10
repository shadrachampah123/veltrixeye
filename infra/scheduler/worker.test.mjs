import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker, {
  CRON_BACKUP,
  CRON_BACKUP_CHECK,
  CRON_EVERY_15,
  checkBackup,
  dispatchWorkflow,
  hasRecentSuccess,
  resolveConfig,
  runCron,
  triggerScanner,
} from './worker.mjs';

function fakeFetch(responses) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body ?? null, signal: init.signal ?? null });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    if (next?.hang) {
      await new Promise((_, reject) => {
        const fallback = setTimeout(() => reject(new Error('fake fetch: hung request without abort')), 2_000);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(fallback);
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    }
    return new Response(next?.body ?? null, { status: next?.status ?? 204 });
  };
  return { impl, calls };
}

const TOKEN = 'synthetic-scanner-worker-token';
const BASE_ENV = {
  OWNER: 'shadrachampah123',
  REPO: 'veltrixeye',
  GITHUB_TOKEN: 'ghp_synthetic_token_for_tests',
  SCANNER_WORKER_TOKEN: TOKEN,
};
const NOW = new Date('2026-12-05T04:00:00Z');
const SCANNER_URL = 'https://veltrixeye-api.onrender.com/api/internal/scanner/run';
const DISPATCH_BASE = 'https://api.github.com/repos/shadrachampah123/veltrixeye/actions/workflows';
const FAIL_URL = 'https://hc-ping.example/fail';

describe('resolveConfig', () => {
  test('uses explicit bounded-wake defaults and reads secrets only from env', () => {
    const cfg = resolveConfig({ ...BASE_ENV });
    assert.equal(cfg.owner, 'shadrachampah123');
    assert.equal(cfg.repo, 'veltrixeye');
    assert.equal(cfg.ref, 'main');
    assert.equal(cfg.scannerRunUrl, SCANNER_URL);
    assert.equal(cfg.monitoringWorkflow, 'monitoring.yml');
    assert.equal(cfg.backupWorkflow, 'neon-r2-backup.yml');
    assert.equal(cfg.backupMaxAgeHours, 24);
    assert.equal(cfg.scannerRunTimeoutMs, 300_000);
    assert.equal(cfg.scannerWorkerToken, TOKEN);
    assert.equal(resolveConfig({}).scannerWorkerToken, '');
  });
});

describe('wrangler.toml consistency', () => {
  const toml = readFileSync(new URL('./wrangler.toml', import.meta.url), 'utf8');
  test('configured crons exactly match the three handled expressions', () => {
    const block = /crons\\s*=\\s*\\[([^\\]]*)\\]/.exec(toml)?.[1];
    assert.ok(block);
    const crons = [...block.matchAll(/"([^"]+)"/g)].map((match) => match[1]).sort();
    assert.deepEqual(crons, [CRON_EVERY_15, CRON_BACKUP, CRON_BACKUP_CHECK].sort());
  });
  test('required secrets are documented but never stored in wrangler.toml', () => {
    assert.match(toml, /SCANNER_WORKER_TOKEN/);
    assert.doesNotMatch(toml, /^\\s*(GITHUB_TOKEN|SCANNER_WORKER_TOKEN|DEAD_MANS_SWITCH_FAIL_URL)\\s*=/m);
    assert.doesNotMatch(toml, /gh[pousr]_[A-Za-z0-9]{10,}/);
  });
});

describe('triggerScanner', () => {
  test('POSTs only the bounded internal route with the scanner token and empty request', async () => {
    const ff = fakeFetch([{ status: 200, body: '{"ok":true}' }]);
    const result = await triggerScanner(resolveConfig(BASE_ENV), ff.impl);
    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
    assert.equal(ff.calls.length, 1);
    const call = ff.calls[0];
    assert.equal(call.url, SCANNER_URL);
    assert.equal(call.method, 'POST');
    assert.equal(call.headers['x-veltrixeye-worker-token'], TOKEN);
    assert.equal(call.headers.authorization, undefined);
    assert.equal(call.headers['content-type'], 'application/json');
    assert.equal(call.body, '{}');
    assert.ok(call.signal);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(TOKEN));
  });
  test('fails closed without SCANNER_WORKER_TOKEN and makes no request', async () => {
    const ff = fakeFetch([]);
    const result = await triggerScanner(resolveConfig({}), ff.impl);
    assert.equal(result.ok, false);
    assert.match(result.detail, /SCANNER_WORKER_TOKEN secret is not set/);
    assert.equal(ff.calls.length, 0);
  });
  test('reports non-2xx, network errors and bounded timeouts', async () => {
    assert.equal((await triggerScanner(resolveConfig(BASE_ENV), fakeFetch([{ status: 401 }]).impl)).ok, false);
    const network = await triggerScanner(resolveConfig(BASE_ENV), fakeFetch([new Error('ECONNRESET')]).impl);
    assert.match(network.detail, /request failed: ECONNRESET/);
    const cfg = resolveConfig({ ...BASE_ENV, SCANNER_RUN_TIMEOUT_MS: '20' });
    const timeout = await triggerScanner(cfg, fakeFetch([{ hang: true }]).impl);
    assert.match(timeout.detail, /no answer within 20 ms/);
  });
});

describe('dispatchWorkflow', () => {
  test('dispatches the named workflow on REF; 204 is success', async () => {
    const ff = fakeFetch([{ status: 204 }]);
    const result = await dispatchWorkflow(resolveConfig(BASE_ENV), 'monitoring.yml', ff.impl);
    assert.equal(result.ok, true);
    assert.equal(ff.calls[0].method, 'POST');
    assert.equal(ff.calls[0].url, `${DISPATCH_BASE}/monitoring.yml/dispatches`);
    assert.equal(ff.calls[0].headers.authorization, `Bearer ${BASE_ENV.GITHUB_TOKEN}`);
    assert.deepEqual(JSON.parse(ff.calls[0].body), { ref: 'main' });
  });
  test('fails closed without GitHub token', async () => {
    const ff = fakeFetch([]);
    assert.equal((await dispatchWorkflow(resolveConfig({}), 'monitoring.yml', ff.impl)).ok, false);
    assert.equal(ff.calls.length, 0);
  });
});

describe('backup dead-man switch', () => {
  test('recognizes only a successful run inside the age window', () => {
    assert.equal(hasRecentSuccess([{ conclusion: 'success', updated_at: '2026-12-05T02:40:00Z' }], NOW, 24), true);
    assert.equal(hasRecentSuccess([{ conclusion: 'failure', updated_at: '2026-12-05T02:40:00Z' }], NOW, 24), false);
    assert.equal(hasRecentSuccess([{ conclusion: 'success', updated_at: '2026-12-04T02:01:00Z' }], NOW, 24), false);
  });
  test('checks run history and pings the optional fail URL only when no recent success exists', async () => {
    const healthy = fakeFetch([{ status: 200, body: JSON.stringify({ workflow_runs: [{ conclusion: 'success', updated_at: '2026-12-05T02:40:00Z' }] }) }]);
    assert.equal((await checkBackup(resolveConfig(BASE_ENV), healthy.impl, NOW)).ok, true);
    const failed = fakeFetch([
      { status: 200, body: JSON.stringify({ workflow_runs: [] }) },
      { status: 200 },
    ]);
    const cfg = resolveConfig({ ...BASE_ENV, DEAD_MANS_SWITCH_FAIL_URL: FAIL_URL });
    assert.equal((await checkBackup(cfg, failed.impl, NOW)).ok, false);
    assert.equal(failed.calls[1].url, FAIL_URL);
  });
});

describe('runCron', () => {
  test('15-minute tick invokes bounded scanner route then Monitoring dispatch', async () => {
    const ff = fakeFetch([{ status: 200 }, { status: 204 }]);
    const outcome = await runCron(CRON_EVERY_15, resolveConfig(BASE_ENV), { fetch: ff.impl, now: () => NOW });
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.results.map((result) => result.action), ['scanner-run', 'dispatch:monitoring.yml']);
    assert.equal(ff.calls.length, 2);
    assert.equal(ff.calls[0].url, SCANNER_URL);
    assert.equal(ff.calls[1].url, `${DISPATCH_BASE}/monitoring.yml/dispatches`);
  });
  test('Monitoring dispatch is still attempted if scanner trigger fails', async () => {
    const ff = fakeFetch([{ status: 503 }, { status: 204 }]);
    const outcome = await runCron(CRON_EVERY_15, resolveConfig(BASE_ENV), { fetch: ff.impl, now: () => NOW });
    assert.equal(outcome.ok, false);
    assert.equal(ff.calls.length, 2);
    assert.equal(ff.calls[1].url, `${DISPATCH_BASE}/monitoring.yml/dispatches`);
  });
  test('02:00 backup tick dispatches only the backup workflow', async () => {
    const ff = fakeFetch([{ status: 204 }]);
    const outcome = await runCron(CRON_BACKUP, resolveConfig(BASE_ENV), { fetch: ff.impl, now: () => NOW });
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.results.map((result) => result.action), ['dispatch:neon-r2-backup.yml']);
  });
  test('04:00 backup check only reads run history', async () => {
    const ff = fakeFetch([{ status: 200, body: JSON.stringify({ workflow_runs: [{ conclusion: 'success', updated_at: '2026-12-05T02:40:00Z' }] }) }]);
    const outcome = await runCron(CRON_BACKUP_CHECK, resolveConfig(BASE_ENV), { fetch: ff.impl, now: () => NOW });
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.results.map((result) => result.action), ['backup-check']);
  });
  test('unknown cron does nothing and reports failure', async () => {
    const ff = fakeFetch([]);
    const outcome = await runCron('0 0 1 * *', resolveConfig(BASE_ENV), { fetch: ff.impl, now: () => NOW });
    assert.equal(outcome.ok, false);
    assert.equal(ff.calls.length, 0);
    assert.match(outcome.results[0].detail, /no handler/);
  });
});

describe('Worker entry points', () => {
  test('scheduled() runs the cron in waitUntil and surfaces failures', async () => {
    const ff = fakeFetch([{ status: 200 }, { status: 204 }]);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ff.impl;
    try {
      let pending;
      await worker.scheduled({ cron: CRON_EVERY_15 }, BASE_ENV, { waitUntil: (promise) => { pending = promise; } });
      await pending;
      assert.equal(ff.calls.length, 2);
      await worker.scheduled({ cron: 'unknown' }, BASE_ENV, { waitUntil: (promise) => { pending = promise; } });
      await assert.rejects(pending);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
  test('fetch() remains a static health document', async () => {
    const response = await worker.fetch();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok', service: 'veltrixeye-scheduler' });
  });
});
