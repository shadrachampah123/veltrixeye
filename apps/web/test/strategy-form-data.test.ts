/**
 * Strategy-editor vocabulary loading.
 *
 * Background: the editor used to read its two bootstrap responses with raw
 * `fetch(...).then((r) => r.json())`. That never checked `res.ok`, so an HTTP
 * error (an expired session answering 401, a server fault answering 500)
 * resolved to the error body `{ error: { code, message } }` AS IF IT WERE
 * DATA: `meta` became an object with no `timeframes`, `instruments` became
 * `undefined`, the `.catch` that sets the load-error state never ran, and the
 * first render that mapped `meta.timeframes` threw a TypeError — a blank page
 * instead of "Failed to load strategy vocabulary."
 *
 * These tests pin the fix:
 *  - both reads go through the shared API client, which throws `ApiError` for
 *    every non-2xx response, so the editor's load-error state is reachable;
 *  - the happy path issues exactly two GET requests and returns the vocabulary
 *    plus the normalized instrument list;
 *  - an error body is never accepted as vocabulary (it has no `timeframes`);
 *  - the component is wired to the loader and issues no `fetch` of its own.
 *
 * Request counting goes through the real API client over a fetch double (the
 * repository's convention for client tests — no HTTP server).
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ApiError, type StrategyMetaDto, configureApiClient, resetApiClientDefaults } from '../lib/api';
import { loadStrategyFormData, type StrategyFormDataApiClient } from '../lib/strategy-form-data';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const META: StrategyMetaDto = {
  timeframes: ['1d', '4h', '1h', '15m', '5m'],
  timeframeRoles: [
    { role: 'htf_bias', label: 'HTF bias' },
    { role: 'setup', label: 'Setup' },
    { role: 'entry', label: 'Entry' },
  ],
  assetClasses: [
    { value: 'forex', label: 'Forex' },
    { value: 'crypto', label: 'Crypto' },
  ],
  sessions: ['asia', 'london', 'new_york', 'sydney'],
  conditionTypes: [
    {
      type: 'bos',
      label: 'Break of Structure',
      description: 'A close beyond the most recent swing.',
      categories: ['structure'],
      defaultTimeframeRole: 'setup',
    },
  ],
  conditionClassifications: ['required', 'optional', 'confirmation', 'disqualifying'],
  ruleGroupLogics: ['AND', 'OR'],
  risk: {
    defaultMinRr: 2,
    defaultMinQualityScore: 65,
    stopLossMethods: [{ value: 'structure', label: 'Structure' }],
    takeProfitMethods: [{ value: 'rr', label: 'R multiple' }],
    bufferUnits: ['pips', 'pct'],
  },
  qualityGrades: [],
  strategyStatuses: ['draft', 'active', 'paused', 'archived'],
  versionStatuses: ['draft', 'published', 'deprecated'],
};

const INSTRUMENTS = [
  { assetClass: 'forex', symbol: 'EURUSD', displayName: 'EUR / USD' },
  { assetClass: 'crypto', symbol: 'BTCUSD', displayName: 'Bitcoin / USD' },
];

/** What an error response looks like: the shape the OLD code mistook for data. */
const ERROR_BODY = { error: { code: 'unauthorized', message: 'Invalid or expired session' } };

// ---------------------------------------------------------------------------
// Fetch double
// ---------------------------------------------------------------------------

let originalFetch: typeof globalThis.fetch;
let calls: string[];

beforeEach(() => {
  originalFetch = globalThis.fetch;
  calls = [];
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Serves the two bootstrap routes; `failures` maps a path to an error status. */
function serve(
  failures: Record<string, number> = {},
  instruments: { assetClass: string; symbol: string; displayName: string | null }[] = INSTRUMENTS,
): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    assert.equal(init?.method ?? 'GET', 'GET', `the editor bootstrap must only read: ${url}`);
    assert.equal(init?.credentials, 'same-origin', 'the session cookie must travel with the read');
    calls.push(url);
    const failure = failures[url];
    if (failure !== undefined) return json(failure, ERROR_BODY);
    if (url === '/api/strategies/meta') return json(200, META);
    if (url === '/api/markets/instruments') return json(200, { instruments });
    throw new Error(`unexpected request: ${url}`);
  }) as typeof globalThis.fetch;
}

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

test('the editor bootstrap is exactly two GET reads: vocabulary and instruments', async () => {
  serve();
  const data = await loadStrategyFormData();
  assert.deepEqual([...calls].sort(), ['/api/markets/instruments', '/api/strategies/meta']);
  assert.equal(new Set(calls).size, calls.length, 'no request is issued twice');
  assert.deepEqual(data.meta, META);
  assert.deepEqual(data.instruments, INSTRUMENTS);
});

test('the two reads are in flight together', async () => {
  const started: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const client: StrategyFormDataApiClient = {
    getStrategyMeta: () => {
      started.push('meta');
      return gate.then(() => META);
    },
    listInstruments: () => {
      started.push('instruments');
      return gate.then(() => ({ instruments: INSTRUMENTS }));
    },
  };
  const load = loadStrategyFormData(client);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ['meta', 'instruments'], 'neither read waits for the other');
  release();
  const data = await load;
  assert.equal(data.meta.timeframes.length, 5);
  assert.equal(data.instruments.length, 2);
});

// ---------------------------------------------------------------------------
// HTTP errors must reject, never resolve as data
// ---------------------------------------------------------------------------

test('the error body is not vocabulary: it has no timeframes, which is why parsing it crashed the render', () => {
  // Documents the failure mode the raw-fetch path had. The loader must never
  // hand this object to the editor as `meta`.
  assert.equal('timeframes' in ERROR_BODY, false);
  assert.equal('instruments' in ERROR_BODY, false);
});

for (const [path, status] of [
  ['/api/strategies/meta', 401],
  ['/api/strategies/meta', 500],
  ['/api/markets/instruments', 401],
  ['/api/markets/instruments', 500],
  ['/api/markets/instruments', 503],
] as const) {
  test(`a ${status} from ${path} rejects the bootstrap instead of resolving error data`, async () => {
    serve({ [path]: status });
    await assert.rejects(
      loadStrategyFormData(),
      (e: unknown) => e instanceof ApiError && e.status === status && e.code === 'unauthorized',
    );
    assert.equal(calls.length, 2, 'both reads were still issued; the failure is not a silent retry');
  });
}

test('when both reads fail the bootstrap rejects with the first HTTP failure', async () => {
  serve({ '/api/strategies/meta': 401, '/api/markets/instruments': 500 });
  await assert.rejects(loadStrategyFormData(), (e: unknown) => e instanceof ApiError && e.status === 401);
});

test('a network failure rejects the bootstrap as an unavailable ApiError (after the bounded GET retries)', async () => {
  configureApiClient({ retryDelaysMs: [], sleep: async () => {} });
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof globalThis.fetch;
  try {
    await assert.rejects(
      loadStrategyFormData(),
      (e: unknown) => e instanceof ApiError && e.unavailable && e.status === 0 && e.code === 'unavailable',
    );
  } finally {
    globalThis.fetch = previousFetch;
    resetApiClientDefaults();
  }
});

test('the loader accepts an injected client and still rejects on its failure', async () => {
  const client: StrategyFormDataApiClient = {
    getStrategyMeta: () => Promise.resolve(META),
    listInstruments: () => Promise.reject(new ApiError(500, 'internal', 'boom')),
  };
  await assert.rejects(loadStrategyFormData(client), (e: unknown) => e instanceof ApiError && e.status === 500);
});

// ---------------------------------------------------------------------------
// Instrument rows: the asset class is validated, never cast (review F1)
//
// `instruments.asset_class` is free text with only a length CHECK in the
// database, so the API shape is NOT guaranteed to be the contract union. An
// unknown value must reject the bootstrap — which lands in the editor's
// existing load-error state — rather than be cast into `NormalizedInstrument`.
// ---------------------------------------------------------------------------

test('an instrument row with an asset class outside the platform vocabulary rejects the bootstrap (fail closed)', async () => {
  serve({}, [
    { assetClass: 'forex', symbol: 'EURUSD', displayName: 'EUR / USD' },
    { assetClass: 'precious', symbol: 'XAUUSD', displayName: 'Gold / USD' },
  ]);
  await assert.rejects(
    loadStrategyFormData(),
    (e: unknown) => e instanceof Error && !(e instanceof ApiError) && /XAUUSD/.test(e.message) && /precious/.test(e.message),
  );
  assert.equal(calls.length, 2, 'both reads were issued; the rejection is a validation failure, not a skipped request');
});

test('the asset-class check is exact: a differently-cased or padded value is not silently accepted', async () => {
  serve({}, [{ assetClass: 'Forex', symbol: 'EURUSD', displayName: 'EUR / USD' }]);
  await assert.rejects(loadStrategyFormData(), /Forex/);
  serve({}, [{ assetClass: ' forex', symbol: 'EURUSD', displayName: 'EUR / USD' }]);
  await assert.rejects(loadStrategyFormData(), /forex/);
});

test('every platform asset class passes the check and a null display name is omitted, not rejected', async () => {
  serve(
    {},
    ['forex', 'commodity', 'index', 'crypto', 'stock', 'etf', 'other'].map((assetClass) => ({
      assetClass,
      symbol: `${assetClass.toUpperCase()}_1`,
      displayName: null,
    })),
  );
  const data = await loadStrategyFormData();
  assert.equal(data.instruments.length, 7);
  assert.deepEqual(
    data.instruments.map((i) => i.assetClass),
    ['forex', 'commodity', 'index', 'crypto', 'stock', 'etf', 'other'],
  );
  assert.ok(data.instruments.every((i) => !('displayName' in i)), 'a null display_name is omitted from the normalized shape');
});

// ---------------------------------------------------------------------------
// Component wiring
// ---------------------------------------------------------------------------

const FORM = readFileSync(new URL('../components/strategy-form.tsx', import.meta.url), 'utf8');

test('the strategy editor loads its vocabulary through the loader and issues no fetch of its own', () => {
  assert.equal(FORM.match(/loadStrategyFormData\(\)/g)?.length, 1, 'exactly one bootstrap call');
  assert.ok(!/\bfetch\(/.test(FORM), 'the editor must not read a response body directly — that is how error bodies became data');
  assert.ok(!FORM.includes('.json()'), 'no raw body parsing in the component');
  assert.ok(FORM.includes("setLoadError('Failed to load strategy vocabulary.')"), 'the load-error state is still the failure surface');
});

test('a failed bootstrap sets the load-error state and never sets meta or instruments', () => {
  const effect = FORM.slice(FORM.indexOf('loadStrategyFormData()'), FORM.indexOf('  // populate from existing strategy'));
  assert.ok(effect.includes('.catch('), 'the bootstrap has a rejection handler');
  const catchBlock = effect.slice(effect.indexOf('.catch('));
  assert.ok(catchBlock.includes("setLoadError('Failed to load strategy vocabulary.')"));
  assert.ok(!catchBlock.includes('setMeta('), 'a failure must not install a partial vocabulary');
  assert.ok(!catchBlock.includes('setInstruments('), 'a failure must not install a partial instrument list');
  assert.ok(effect.includes('cancelled = true'), 'the effect ignores a result that lands after unmount');
});

test('the editor only renders the form once the vocabulary is present and shows the error otherwise', () => {
  const guard = FORM.slice(FORM.indexOf('if (loadError || (!meta && !error)) {'), FORM.indexOf('const m = meta!;'));
  assert.ok(guard.includes('<Alert tone="danger">{loadError}</Alert>'), 'the load error is rendered');
  assert.ok(FORM.includes('const m = meta!;'), 'the form body is only reached with meta set');
  // The fields the body maps over unconditionally must come from the typed DTO.
  for (const field of ['m.timeframes.map', 'm.risk.stopLossMethods.map', 'm.risk.takeProfitMethods.map', 'conditionTypes={m.conditionTypes}']) {
    assert.ok(FORM.includes(field), `${field} is read from the vocabulary`);
  }
  assert.ok(FORM.includes("conditionTypes: StrategyMetaDto['conditionTypes']"), 'the condition list is typed by the DTO, not a local copy');
});
