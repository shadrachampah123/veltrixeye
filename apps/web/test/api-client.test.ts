/**
 * Regression tests for the API client's request shapes.
 *
 * Background: the client previously sent `Content-Type: application/json` on
 * EVERY request, including body-less ones. Fastify rejects an empty body with
 * a JSON content-type (400, FST_ERR_CTP_EMPTY_JSON_BODY) before the route
 * handler runs — so `logout` and session `DELETE`/revoke silently failed in
 * the browser, the session was never revoked, and the login page bounced
 * signed-out users back to /dashboard.
 *
 * These tests pin the client's contract:
 *   - body-less calls must NOT declare a JSON content-type
 *   - body-bearing calls must still send `Content-Type: application/json`
 *
 * Run: npm run test --workspace @veltrixeye/web
 */
import { test, beforeEach, afterEach } from 'node:test';
import { LEGAL_DOCUMENT_VERSIONS } from '@veltrixeye/contracts';
import assert from 'node:assert/strict';
import { api, ApiError } from '../lib/api';

interface RecordedCall {
  url: string;
  init: RequestInit | undefined;
}

let calls: RecordedCall[] = [];
let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  calls = [];
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response('{}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const contentTypeOf = (call: RecordedCall): string | null =>
  new Headers(call.init?.headers).get('content-type');

test('api.logout() — body-less POST sends NO Content-Type (Fastify rejects empty JSON bodies)', async () => {
  await api.logout();
  assert.equal(calls.length, 1, 'exactly one fetch call');
  const call = calls[0];
  assert.ok(call, 'fetch was called');
  assert.equal(call.url, '/api/auth/logout');
  assert.equal(call.init?.method, 'POST');
  assert.equal(call.init?.body, undefined, 'no body');
  assert.equal(contentTypeOf(call), null, 'must not declare an empty JSON body');
});

test('api.deleteSession() — body-less DELETE sends NO Content-Type', async () => {
  await api.deleteSession('sess-123');
  assert.equal(calls.length, 1, 'exactly one fetch call');
  const call = calls[0];
  assert.ok(call, 'fetch was called');
  assert.equal(call.url, '/api/users/me/sessions/sess-123');
  assert.equal(call.init?.method, 'DELETE');
  assert.equal(call.init?.body, undefined, 'no body');
  assert.equal(contentTypeOf(call), null, 'must not declare an empty JSON body');
});

test('api.login() — body-bearing POST still sends Content-Type: application/json + JSON body', async () => {
  await api.login({ email: 'trader@example.com', password: 'hunter22' });
  assert.equal(calls.length, 1, 'exactly one fetch call');
  const call = calls[0];
  assert.ok(call, 'fetch was called');
  assert.equal(call.url, '/api/auth/login');
  assert.equal(call.init?.method, 'POST');
  assert.equal(contentTypeOf(call), 'application/json', 'JSON content-type preserved for bodies');
  assert.equal(call.init?.body, JSON.stringify({ email: 'trader@example.com', password: 'hunter22' }));
});

test('api.register() — body-bearing POST still sends Content-Type: application/json + JSON body', async () => {
  await api.register({ email: 'trader@example.com', password: 'hunter22' });
  assert.equal(calls.length, 1, 'exactly one fetch call');
  const call = calls[0];
  assert.ok(call, 'fetch was called');
  assert.equal(call.url, '/api/auth/register');
  assert.equal(call.init?.method, 'POST');
  assert.equal(contentTypeOf(call), 'application/json', 'JSON content-type preserved for bodies');
  // Batch A: the client attaches the CURRENT legal document versions itself, so a caller cannot forget them.
  assert.deepEqual(JSON.parse(String(call.init?.body)), {
    email: 'trader@example.com',
    password: 'hunter22',
    acceptedLegalVersions: LEGAL_DOCUMENT_VERSIONS,
  });
});

// ---------------------------------------------------------------------------
// M2 market-data client: request shapes + error surfacing
// ---------------------------------------------------------------------------

test('api.listProviders() — GET /api/market-data/providers, body-less', async () => {
  await api.listProviders();
  assert.equal(calls.length, 1, 'exactly one fetch call');
  const call = calls[0];
  assert.ok(call, 'fetch was called');
  assert.equal(call.url, '/api/market-data/providers');
  assert.equal(call.init?.body, undefined, 'no body');
  assert.equal(contentTypeOf(call), null, 'must not declare an empty JSON body');
});

test('api.listInstruments() — GET /api/markets/instruments, body-less', async () => {
  await api.listInstruments();
  const call = calls[0];
  assert.ok(call, 'fetch was called');
  assert.equal(call.url, '/api/markets/instruments');
  assert.equal(call.init?.body, undefined, 'no body');
  assert.equal(contentTypeOf(call), null);
});

test('api.getCandles() — GET with encoded query params, limit optional', async () => {
  await api.getCandles({ assetClass: 'forex', symbol: 'EURUSD', timeframe: '1d', from: '1000', to: '2000', limit: '100' });
  const call = calls[0];
  assert.ok(call, 'fetch was called');
  assert.equal(
    call.url,
    '/api/market-data/candles?assetClass=forex&symbol=EURUSD&timeframe=1d&from=1000&to=2000&limit=100',
  );
  assert.equal(call.init?.body, undefined, 'no body');
  assert.equal(contentTypeOf(call), null);

  calls = [];
  await api.getCandles({ assetClass: 'forex', symbol: 'EURUSD', timeframe: '1d', from: '1000', to: '2000' });
  assert.ok(!calls[0]!.url.includes('limit='), 'limit omitted when not passed');
});

test('api.getCoverage() — GET /api/market-data/coverage, body-less', async () => {
  await api.getCoverage();
  const call = calls[0];
  assert.ok(call, 'fetch was called');
  assert.equal(call.url, '/api/market-data/coverage');
  assert.equal(call.init?.body, undefined, 'no body');
  assert.equal(contentTypeOf(call), null);
});

test('api.backfill() — POST JSON body + Content-Type', async () => {
  const input = {
    instruments: [{ assetClass: 'forex', symbol: 'EURUSD' }],
    timeframes: ['1d'],
    from: 1000,
    to: 2000,
  } as const;
  await api.backfill({ instruments: [...input.instruments], timeframes: [...input.timeframes], from: input.from, to: input.to });
  assert.equal(calls.length, 1, 'exactly one fetch call');
  const call = calls[0];
  assert.ok(call, 'fetch was called');
  assert.equal(call.url, '/api/market-data/backfill');
  assert.equal(call.init?.method, 'POST');
  assert.equal(contentTypeOf(call), 'application/json');
  assert.deepEqual(JSON.parse(String(call.init?.body)), input);
});

test('market-data failures surface as ApiError with code/status/message', async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { code: 'provider_unavailable', message: 'upstream down' } }), {
      status: 502,
      headers: { 'content-type': 'application/json' },
    })) as typeof globalThis.fetch;
  await assert.rejects(
    () => api.getCandles({ assetClass: 'forex', symbol: 'EURUSD', timeframe: '1d', from: '1000', to: '2000' }),
    (e: unknown) => {
      assert.ok(e instanceof ApiError, 'rejects with ApiError');
      assert.equal(e.code, 'provider_unavailable');
      assert.equal(e.status, 502);
      assert.equal(e.message, 'upstream down');
      return true;
    },
  );
});

test('api.getBillingVerifiedPaymentRecords() — strict, body-less session GET', async () => {
  const payload = {
    state: 'available',
    mode: 'test',
    records: [{
      amountMinor: 12_345,
      currency: 'GHS',
      exponent: 2,
      paidAt: '2026-10-16T10:00:00.000Z',
      verifiedAt: '2026-10-16T10:01:00.000Z',
    }],
    hasMore: false,
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof globalThis.fetch;

  const result = await api.getBillingVerifiedPaymentRecords();
  assert.deepEqual(result, payload);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, '/api/billing/verified-payment-records');
  assert.equal(calls[0]!.init?.method, undefined, 'GET is the default');
  assert.equal(calls[0]!.init?.body, undefined, 'no user, mode or provider input is sent');
  assert.equal(contentTypeOf(calls[0]!), null);
});

test('api.getBillingVerifiedPaymentRecords() — rejects provider/row identifiers', async () => {
  const payload = {
    state: 'available',
    mode: 'test',
    records: [{
      amountMinor: 12_345,
      currency: 'GHS',
      exponent: 2,
      paidAt: '2026-10-16T10:00:00.000Z',
      verifiedAt: '2026-10-16T10:01:00.000Z',
      providerReference: 've-chk-must-not-be-disclosed',
    }],
    hasMore: false,
  };
  globalThis.fetch = (async () => new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })) as typeof globalThis.fetch;

  await assert.rejects(() => api.getBillingVerifiedPaymentRecords());
});

test('api.listScannerRuns() — the pre-scope URL is unchanged when no scope is asked for', async () => {
  await api.listScannerRuns({ limit: 20 });
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0]!.url,
    '/api/scanner/runs?limit=20',
    'an old caller must emit exactly the URL it emitted before scopes existed',
  );
});

test('api.listScannerRuns() — forwards the requested scope verbatim', async () => {
  for (const scope of ['mine', 'system', 'all'] as const) {
    calls = [];
    await api.listScannerRuns({ limit: 10, scope });
    assert.equal(calls[0]!.url, `/api/scanner/runs?limit=10&scope=${scope}`);
  }
});
