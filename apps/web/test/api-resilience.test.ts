import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { ApiError, api, configureApiClient, onUnauthorized, resetApiClientDefaults } from '../lib/api';
import { classifyApiError, describeApiError, SERVICE_UNAVAILABLE_MESSAGE } from '../lib/api-errors';
import { nextParamFromLocation, safeNextPath } from '../components/auth-context';

/**
 * Batch 3 — resilience of the browser API client on a free-tier host.
 *
 * The API sleeps when idle (Render Free) and the web proxy then answers with a
 * network failure, a hang, or a proxy-generated 5xx WITHOUT the API's JSON
 * error body. Those states must (1) never be painted as a form/permission
 * problem, (2) be retried for safe reads only, with a bounded backoff, and
 * (3) never turn a mutation into a duplicate. A 401 from any call must end the
 * cached session immediately.
 */

type FetchScript = (call: number, init?: RequestInit) => Response | Promise<Response> | never;

let originalFetch: typeof globalThis.fetch;

/** Scripted fetch: each call consumes the next step; the last step repeats. */
function scriptFetch(steps: FetchScript[]): { calls: (string | undefined)[]; inits: (RequestInit | undefined)[] } {
  const calls: (string | undefined)[] = [];
  const inits: (RequestInit | undefined)[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    inits.push(init);
    const step = steps[Math.min(calls.length - 1, steps.length - 1)]!;
    return step(calls.length, init);
  }) as typeof globalThis.fetch;
  return { calls, inits };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const html = (status: number) => new Response('<html>gateway timeout</html>', { status, headers: { 'content-type': 'text/html' } });

beforeEach(() => {
  originalFetch = globalThis.fetch;
  // Instant backoff: the retry loop runs without real waiting.
  configureApiClient({ retryDelaysMs: [1_500, 4_000], sleep: async () => {}, requestTimeoutMs: 30_000 });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetApiClientDefaults();
});

test('GET on a network failure is retried with the bounded backoff and resolves once the server answers', async () => {
  const { calls } = scriptFetch([
    () => {
      throw new TypeError('Failed to fetch');
    },
    () => {
      throw new TypeError('Failed to fetch');
    },
    () => json(200, { strategies: [{ id: 's1' }] }),
  ]);
  const res = await api.listStrategies();
  assert.equal(res.strategies[0]?.id, 's1');
  assert.equal(calls.length, 3, 'two failures, then success on the third attempt');
  assert.ok(calls.every((c) => c === '/api/strategies'));
});

test('GET on a proxy 503/502/504 WITHOUT an API body is retried; a proxy 500 without an API body too', async () => {
  for (const status of [502, 503, 504, 500]) {
    const { calls } = scriptFetch([() => html(status), () => json(200, { strategies: [] })]);
    await api.listStrategies();
    assert.equal(calls.length, 2, `HTTP ${status} from the proxy was retried once`);
  }
});

test('an API-authored 503 (JSON error body) is NEVER retried and keeps its code/status/message', async () => {
  const { calls } = scriptFetch([() => json(503, { error: { code: 'provider_unavailable', message: 'Email delivery is not configured on this server yet.' } })]);
  await assert.rejects(
    () => api.getBillingVerifiedPaymentRecords(),
    (e: unknown) => {
      assert.ok(e instanceof ApiError);
      assert.equal(e.status, 503);
      assert.equal(e.code, 'provider_unavailable');
      assert.equal(e.message, 'Email delivery is not configured on this server yet.');
      assert.equal(e.unavailable, false, 'an API answer is not an infrastructure failure');
      return true;
    },
  );
  assert.equal(calls.length, 1);
});

test('a mutation (POST) is never retried — a lost answer must not become a duplicate write', async () => {
  const { calls } = scriptFetch([
    () => {
      throw new TypeError('Failed to fetch');
    },
  ]);
  await assert.rejects(
    () => api.createStrategy({ name: 'x', description: null, risk: { maxRiskPercent: 0.5 } } as never),
    (e: unknown) => {
      assert.ok(e instanceof ApiError);
      assert.equal(e.unavailable, true);
      assert.equal(e.status, 0);
      assert.equal(e.code, 'unavailable');
      return true;
    },
  );
  assert.equal(calls.length, 1, 'POST failed once and was NOT re-sent');
});

test('a hanging request is cut by the per-attempt timeout and reported as unavailable (GET: retried, then surfaced)', async () => {
  configureApiClient({ requestTimeoutMs: 20, retryDelaysMs: [0, 0] });
  const { calls, inits } = scriptFetch([
    (_n, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
  ]);
  await assert.rejects(
    () => api.listStrategies(),
    (e: unknown) => {
      assert.ok(e instanceof ApiError);
      assert.equal(e.unavailable, true);
      assert.match(e.message, /too long to answer|waking up/);
      return true;
    },
  );
  assert.equal(calls.length, 3, '1 attempt + 2 bounded retries');
  assert.ok(inits.every((init) => init?.signal instanceof AbortSignal), 'every attempt carries an abort signal');
});

test('after the bounded retries the failure is surfaced as "unavailable" with the retry copy, never as a generic error', async () => {
  const { calls } = scriptFetch([
    () => {
      throw new TypeError('Failed to fetch');
    },
  ]);
  const err = await api.listStrategies().catch((e: unknown) => e);
  assert.ok(err instanceof ApiError);
  assert.equal(err.unavailable, true);
  assert.equal(calls.length, 3, 'exactly two retries');
  assert.equal(classifyApiError(err), 'unavailable');
  assert.equal(describeApiError(err), SERVICE_UNAVAILABLE_MESSAGE);
  assert.match(SERVICE_UNAVAILABLE_MESSAGE, /waking up/);
  assert.match(SERVICE_UNAVAILABLE_MESSAGE, /try again/i);
  assert.equal(describeApiError(new ApiError(503, 'unavailable', 'proxy text', undefined, true)), SERVICE_UNAVAILABLE_MESSAGE, 'a proxy failure without a body gets the same copy');
});

test('other failures keep their classification (4xx verbatim, API 500 generic)', () => {
  assert.equal(classifyApiError(new ApiError(401, 'unauthorized', 'no')), 'unauthorized');
  assert.equal(classifyApiError(new ApiError(429, 'rate_limited', 'slow down')), 'rate_limited');
  assert.equal(classifyApiError(new ApiError(500, 'internal', 'Internal error')), 'server');
  assert.equal(describeApiError(new ApiError(500, 'internal', 'Internal error'), 'fallback'), 'fallback');
  assert.equal(describeApiError(new ApiError(400, 'invalid_input', 'Only published versions can be backtested.'), 'fallback'), 'Only published versions can be backtested.');
});

test('a 401 from a session-bearing call ends the cached session; login/register 401s do not; unsubscribe works', async () => {
  let fired = 0;
  const off = onUnauthorized(() => {
    fired += 1;
  });
  scriptFetch([() => json(401, { error: { code: 'unauthorized', message: 'Authentication required.' } })]);
  await assert.rejects(() => api.listStrategies());
  assert.equal(fired, 1, 'a 401 on /strategies notifies the auth context');
  scriptFetch([() => json(401, { error: { code: 'invalid_credentials', message: 'Invalid email or password.' } })]);
  await assert.rejects(() => api.login({ email: 'a@b.co', password: 'wrong-pass-1' }));
  assert.equal(fired, 1, 'a wrong password is not a session-ended signal');
  scriptFetch([() => json(401, { error: { code: 'email_taken', message: 'x' } })]);
  await assert.rejects(() => api.register({ email: 'a@b.co', password: 'correct-horse-1' } as never));
  assert.equal(fired, 1, 'registration failures are not session-ended signals either');
  off();
  scriptFetch([() => json(401, { error: { code: 'unauthorized', message: 'Authentication required.' } })]);
  await assert.rejects(() => api.listStrategies());
  assert.equal(fired, 1, 'after unsubscribe nothing is notified');
});

test('a 200/204 still pass through unchanged (no retry, body parsed, no signal side effects)', async () => {
  const { calls } = scriptFetch([() => json(200, { ok: true })]);
  assert.deepEqual(await api.logout(), { ok: true });
  assert.equal(calls.length, 1);
  scriptFetch([() => new Response(null, { status: 204 })]);
  assert.equal(await api.deleteSession('abc'), undefined);
});

test('safeNextPath accepts only same-site absolute paths', () => {
  assert.equal(safeNextPath('/alerts'), '/alerts');
  assert.equal(safeNextPath('/strategies/123?tab=versions'), '/strategies/123?tab=versions');
  assert.equal(safeNextPath(undefined), '/dashboard');
  assert.equal(safeNextPath(''), '/dashboard');
  assert.equal(safeNextPath('https://evil.example/'), '/dashboard');
  assert.equal(safeNextPath('//evil.example/path'), '/dashboard');
  assert.equal(safeNextPath('/\\evil.example'), '/dashboard');
  assert.equal(safeNextPath('javascript:alert(1)'), '/dashboard');
  assert.equal(safeNextPath('/dashboard\n'), '/dashboard', 'control characters are refused');
  assert.equal(safeNextPath('/dashboard\u007f'), '/dashboard', 'DEL (U+007F) is refused');
  assert.equal(safeNextPath('/dash board'), '/dash board', 'spaces and non-ASCII remain intact (not mangled)');
  assert.equal(safeNextPath('/login'), '/dashboard', 'never back to the sign-in page');
  assert.equal(safeNextPath('/login?next=/dashboard'), '/dashboard');
  assert.equal(safeNextPath('/register'), '/dashboard');
});

test('nextParamFromLocation reads exactly one next parameter', () => {
  assert.equal(nextParamFromLocation('?next=%2Falerts'), '/alerts');
  assert.equal(nextParamFromLocation('?next=/a&next=/b'), null, 'duplicated → ignored');
  assert.equal(nextParamFromLocation(''), null);
  assert.equal(nextParamFromLocation('?foo=1'), null);
});
