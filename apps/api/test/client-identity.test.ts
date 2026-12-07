import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';

import type pg from 'pg';
import type { InjectOptions } from 'fastify';
import { buildApp, createAppContext } from '../src/app.js';
import { loadConfig, isAcceptableClientIpSecret, type AppConfig } from '../src/config.js';
import {
  CLIENT_IDENTITY_HEADER,
  CLIENT_IDENTITY_MAX_AGE_MS,
  CLIENT_IDENTITY_MAX_FUTURE_MS,
  CLIENT_IDENTITY_MIN_SECRET_LENGTH,
  CLIENT_IDENTITY_VERSION,
  ReplayCache,
  createClientIdentityResolver,
  signClientIdentity,
  verifySignedClientIdentity,
  type ClientIdentityResult,
} from '../src/client-identity.js';
import { createPool, runMigrations, MIGRATIONS_DIR } from '@veltrixeye/core';

/**
 * Stage A PR 2 — signed client-IP forwarding and rate-limit isolation.
 *
 * Two layers:
 *  1. pure verifier tests (`verifySignedClientIdentity`) for every rejection
 *     reason, boundaries and the shared format vector;
 *  2. integration tests through the REAL rate limiter (`buildApp`) shaped like
 *     production: the request arrives at the API from a Cloudflare edge address
 *     with `X-Forwarded-For: <browser>, <vercel-egress>`, which is exactly what
 *     the web app's rewrite produces. Without a valid token the limiter keys on
 *     the egress address (today's shared bucket); with one, on the browser.
 *
 * Secrets here are synthetic test values generated at run time or fixed
 * obviously-fake strings — never production material.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DB_PORT = 5455;
const DB_USER = 'test';
const DB_PASSWORD = randomBytes(16).toString('hex');
const DB_NAME = 'veltrixeye_test_client_identity';

const CF_EDGE = '173.245.48.7'; // inside Cloudflare's published 173.245.48.0/20 (a trusted hop)
const LOGIN = { url: '/api/auth/login', method: 'POST' as const, payload: { email: 'nobody-client-identity@example.com', password: 'wrong-password-42' } };

const SECRET = 'test-secret-0123456789abcdef0123456789abcdef';
const PREVIOUS_SECRET = 'previous-test-secret-0123456789abcdef01234567';
const OTHER_SECRET = 'another-test-secret-0123456789abcdef012345678';

/** Fixed vector shared with apps/web/test/client-ip-signing.test.ts: same secret + message ⇒ same HMAC. */
const VECTOR_SECRET = SECRET;
const VECTOR_MESSAGE = `${CLIENT_IDENTITY_VERSION}.1700000000.AAAAAAAAAAAAAAAAAAAAAA.203.0.113.9`;
const VECTOR_SIGNATURE = '8KEbqeJBBek2eOMxHgJrtANJqHGxYKlj3KkdPvgOVIs';

let stopDb: () => Promise<void>;
let pool: pg.Pool;
let ctx: ReturnType<typeof createAppContext>;
let dbUrl: string;
/** App with verification enabled (current + previous secret). */
let app: Awaited<ReturnType<typeof buildApp>>;
/** App with NO secret configured — the feature must be inert. */
let disabledApp: Awaited<ReturnType<typeof buildApp>>;

const TEST_ENV: Record<string, string> = {
  NODE_ENV: 'test',
  PORT: '4998',
  HOST: '127.0.0.1',
  DATABASE_SSL_MODE: 'disable',
  COOKIE_SECURE: 'never',
  LOG_LEVEL: 'silent',
};

function makeConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({ ...TEST_ENV, ...overrides } as NodeJS.ProcessEnv);
}

before(async () => {
  const dataDir = path.join(REPO_ROOT, '.test', 'pg-client-identity');
  rmSync(dataDir, { recursive: true, force: true });
  const db = await startEmbeddedPostgres({ dataDir, port: DB_PORT, user: DB_USER, password: DB_PASSWORD, database: DB_NAME });
  stopDb = db.stop;
  pool = createPool({ databaseUrl: db.dbUrl });
  await runMigrations(pool, MIGRATIONS_DIR);
  dbUrl = db.dbUrl;

  const config = makeConfig({ DATABASE_URL: dbUrl, CLIENT_IP_SIGNING_SECRET: SECRET, CLIENT_IP_SIGNING_SECRET_PREVIOUS: PREVIOUS_SECRET });
  ctx = createAppContext(pool, config);
  app = await buildApp(config, ctx);
  await app.ready();

  const disabledConfig = makeConfig({ DATABASE_URL: dbUrl, CLIENT_IP_SIGNING_SECRET: '', CLIENT_IP_SIGNING_SECRET_PREVIOUS: '' });
  disabledApp = await buildApp(disabledConfig, createAppContext(pool, disabledConfig));
  await disabledApp.ready();
}, { timeout: 180_000 });

after(async () => {
  await disabledApp?.close();
  await app?.close();
  await pool?.end();
  await stopDb?.();
});

// ---------------------------------------------------------------- helpers

/** Independent signer (not the module's) so the verifier is tested against a second implementation. */
function tokenFor(ip: string, opts: { secret?: string; nowMs?: number; nonce?: string; version?: string } = {}): string {
  const iat = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  const nonce = opts.nonce ?? randomBytes(16).toString('base64url');
  const message = `${opts.version ?? CLIENT_IDENTITY_VERSION}.${iat}.${nonce}.${ip}`;
  const signature = createHmac('sha256', opts.secret ?? SECRET).update(message).digest('base64url');
  return `${message}.${signature}`;
}

function verify(header: string | string[] | undefined, opts: { secrets?: string[]; nowMs?: number; cache?: ReplayCache } = {}): ClientIdentityResult {
  return verifySignedClientIdentity(header, {
    secrets: opts.secrets ?? [SECRET, PREVIOUS_SECRET],
    now: opts.nowMs ?? Date.now(),
    cache: opts.cache ?? new ReplayCache(),
  });
}

const ok = (result: ClientIdentityResult): string => {
  assert.equal(result.ok, true, `expected a verified identity, got ${JSON.stringify(result)}`);
  return result.ok ? result.ip : '';
};
const rejected = (result: ClientIdentityResult, reason: string): void => {
  assert.equal(result.ok, false, `expected rejection (${reason}), got ${JSON.stringify(result)}`);
  if (!result.ok) assert.equal(result.reason, reason);
};

type InjectArgs = InjectOptions;

/** Browser traffic proxied by the web app, as the API receives it: Cloudflare appended the Vercel egress. */
function viaWeb(browserIp: string, egress: string, token?: string | string[]): InjectArgs {
  return {
    remoteAddress: CF_EDGE,
    headers: {
      'x-forwarded-for': `${browserIp}, ${egress}`,
      ...(token !== undefined ? { [CLIENT_IDENTITY_HEADER]: token } : {}),
    },
  };
}

/** Direct API traffic: the caller's own address is what Cloudflare appended. */
function direct(clientIp: string, token?: string): InjectArgs {
  return {
    remoteAddress: CF_EDGE,
    headers: {
      'x-forwarded-for': clientIp,
      ...(token !== undefined ? { [CLIENT_IDENTITY_HEADER]: token } : {}),
    },
  };
}

async function login(target: typeof app, shape: InjectArgs): Promise<number> {
  const res = await target.inject({ ...shape, ...LOGIN });
  return res.statusCode;
}

/** Distinct documentation-range addresses per test so buckets never leak between tests. */
let seq = 0;
const docIp = (prefix: string) => `${prefix}.${(seq++ % 250) + 1}`;
const browser = () => docIp('203.0.113');
const egress = () => docIp('76.76.21'); // Vercel publishes no egress range ⇒ never in the trust list
const directClient = () => docIp('198.51.100');

// ------------------------------------------------------------ unit: verifier

describe('client identity verifier (pure)', () => {
  test('accepts a valid token and returns the attested address', () => {
    const token = tokenFor('203.0.113.9');
    assert.equal(ok(verify(token)), '203.0.113.9');
  });

  test('matches the shared format vector (web signer and API verifier agree on secret + message)', () => {
    const token = `${VECTOR_MESSAGE}.${VECTOR_SIGNATURE}`;
    assert.equal(ok(verify(token, { secrets: [VECTOR_SECRET], nowMs: 1700000000000 + 5_000 })), '203.0.113.9');
    // The module's own signer produces a token the independent HMAC check accepts.
    const ours = signClientIdentity('203.0.113.9', VECTOR_SECRET, 1700000000000);
    const [message, signature] = [ours.slice(0, ours.lastIndexOf('.')), ours.slice(ours.lastIndexOf('.') + 1)];
    assert.equal(createHmac('sha256', VECTOR_SECRET).update(message).digest('base64url'), signature);
  });

  test('rejects an invalid (tampered) signature, and the non-canonical spelling of a valid one', () => {
    const token = tokenFor('203.0.113.9');
    // Flip a signature character in the middle: that always changes decoded bytes.
    const sigStart = token.lastIndexOf('.') + 1;
    const mid = sigStart + 20;
    const tampered = token.slice(0, mid) + (token[mid] === 'A' ? 'B' : 'A') + token.slice(mid + 1);
    assert.notEqual(tampered, token);
    rejected(verify(tampered), 'bad_signature');
    // 43 base64url chars = 42 data chars + a 3-char tail encoding 2 bytes, so the
    // LAST character's low two bits are spare and the decoder ignores them: setting
    // them yields a different string with identical bytes. It must not be accepted
    // as a second spelling of the same signature (one token, one spelling).
    const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const lastIdx = B64URL.indexOf(token.slice(-1));
    const nonCanonical = token.slice(0, -1) + B64URL[(lastIdx & 0b111100) | 0b0001];
    assert.notEqual(nonCanonical, token);
    assert.deepEqual(
      Buffer.from(nonCanonical.slice(sigStart), 'base64url'),
      Buffer.from(token.slice(sigStart), 'base64url'),
      'same signature bytes, different spelling',
    );
    rejected(verify(nonCanonical), 'malformed');
    // Same shape, signed over a different address than the one on the wire.
    const original = tokenFor('203.0.113.9');
    const swapped = original.replace('.203.0.113.9.', '.203.0.113.10.');
    assert.notEqual(swapped, original);
    rejected(verify(swapped), 'bad_signature');
  });

  test('rejects a token signed with a secret the API does not hold', () => {
    rejected(verify(tokenFor('203.0.113.9', { secret: OTHER_SECRET })), 'bad_signature');
  });

  test('accepts the previous secret during a rotation, and only the configured ones', () => {
    assert.equal(ok(verify(tokenFor('203.0.113.9', { secret: PREVIOUS_SECRET }))), '203.0.113.9');
    rejected(verify(tokenFor('203.0.113.9', { secret: PREVIOUS_SECRET }), { secrets: [SECRET] }), 'bad_signature');
  });

  test('rejects a missing signature', () => {
    rejected(verify(undefined), 'missing');
    rejected(verify(''), 'missing');
  });

  test('rejects an expired timestamp (and accepts one just inside the window)', () => {
    const now = Date.now();
    rejected(verify(tokenFor('203.0.113.9', { nowMs: now - CLIENT_IDENTITY_MAX_AGE_MS - 1_000 })), 'expired');
    assert.equal(ok(verify(tokenFor('203.0.113.9', { nowMs: now - CLIENT_IDENTITY_MAX_AGE_MS + 5_000 }))), '203.0.113.9');
  });

  test('rejects a future timestamp beyond the tolerated skew (and accepts one inside it)', () => {
    const now = Date.now();
    rejected(verify(tokenFor('203.0.113.9', { nowMs: now + CLIENT_IDENTITY_MAX_FUTURE_MS + 5_000 })), 'future');
    assert.equal(ok(verify(tokenFor('203.0.113.9', { nowMs: now + CLIENT_IDENTITY_MAX_FUTURE_MS - 5_000 }))), '203.0.113.9');
  });

  test('rejects a replayed token (single use), while a fresh nonce for the same address is fine', () => {
    const cache = new ReplayCache();
    const token = tokenFor('203.0.113.9');
    assert.equal(ok(verify(token, { cache })), '203.0.113.9');
    rejected(verify(token, { cache }), 'replay');
    rejected(verify(token, { cache }), 'replay');
    assert.equal(ok(verify(tokenFor('203.0.113.9'), { cache })), '203.0.113.9');
    assert.equal(cache.size, 2, 'only accepted tokens occupy the cache');
  });

  test('only signature-valid tokens reach the replay cache (a flood of forgeries cannot grow it)', () => {
    const cache = new ReplayCache();
    for (let i = 0; i < 50; i++) rejected(verify(tokenFor('203.0.113.9', { secret: OTHER_SECRET }), { cache }), 'bad_signature');
    assert.equal(cache.size, 0);
  });

  test('replay cache is bounded: expired entries are swept, then the oldest are evicted', () => {
    const cache = new ReplayCache(3);
    const now = Date.now();
    assert.equal(cache.checkAndAdd('a', now + 1_000, now), false);
    assert.equal(cache.checkAndAdd('b', now + 1_000, now), false);
    assert.equal(cache.checkAndAdd('c', now + 1_000, now), false);
    // 'd' overflows: nothing expired yet ⇒ the oldest entry is evicted to stay bounded.
    assert.equal(cache.checkAndAdd('d', now + 60_000, now), false);
    assert.equal(cache.size, 3);
    // Later, the three short-lived entries are expired and get swept instead of evicting 'd'.
    assert.equal(cache.checkAndAdd('e', now + 60_000, now + 5_000), false);
    assert.equal(cache.checkAndAdd('a', now + 60_000, now + 5_000), false, 'a was swept, so it reads as new again');
    assert.ok(cache.size <= 3);
  });

  test('rejects malformed tokens of every shape', () => {
    const good = tokenFor('203.0.113.9');
    const segments = good.split('.');
    const withSegments = (...replacement: string[]) => replacement.join('.');

    rejected(verify(withSegments('v2', segments[1]!, segments[2]!, '203.0.113.9', segments[4]!)), 'malformed'); // wrong version
    rejected(verify(withSegments(CLIENT_IDENTITY_VERSION, 'not-a-number', segments[2]!, '203.0.113.9', segments[4]!)), 'malformed');
    rejected(verify(withSegments(CLIENT_IDENTITY_VERSION, segments[1]!, 'short', '203.0.113.9', segments[4]!)), 'malformed'); // nonce too short
    rejected(verify(withSegments(CLIENT_IDENTITY_VERSION, segments[1]!, segments[2]!, '203.0.113.9', 'short')), 'malformed'); // signature wrong length
    rejected(verify('v1.1700000000.AAAAAAAAAAAAAAAAAAAAAA'), 'malformed'); // too few segments
    rejected(verify(''), 'missing');
    rejected(verify(`${good},${good}`), 'malformed'); // duplicated header folded by the server
    rejected(verify([good, good] as unknown as string), 'malformed'); // duplicate header as array
    rejected(verify(`${good}.${'A'.repeat(300)}`), 'malformed'); // over-long
  });

  test('rejects malformed IP values even when the signature over them is valid', () => {
    for (const bad of ['300.1.2.3', 'not-an-ip', '203.0.113', '203.0.113.9:443', '203.0.113.9/path', '']) {
      rejected(verify(tokenFor(bad)), 'invalid_ip');
    }
    // An empty address segment (two adjacent separators) is not an address either.
    rejected(verify(`v1.${Math.floor(Date.now() / 1000)}.AAAAAAAAAAAAAAAAAAAAAA..${'A'.repeat(43)}`), 'invalid_ip');
  });

  test('accepts IPv6 and IPv4-mapped IPv6 addresses intact', () => {
    assert.equal(ok(verify(tokenFor('2001:db8::1'))), '2001:db8::1');
    assert.equal(ok(verify(tokenFor('::ffff:203.0.113.9'))), '::ffff:203.0.113.9');
  });

  test('is disabled (trusts nothing) when no usable secret is configured', () => {
    rejected(verify(tokenFor('203.0.113.9'), { secrets: [] }), 'disabled');
    rejected(verify(tokenFor('203.0.113.9'), { secrets: ['short'] }), 'disabled');
    rejected(verify(tokenFor('203.0.113.9', { secret: 'short' }), { secrets: ['short'] }), 'disabled');
  });

  test('resolver keys on the verified address, else on req.ip, and its log lines carry no token, secret or address', () => {
    const warnings: string[] = [];
    const resolver = createClientIdentityResolver({ secrets: [SECRET, PREVIOUS_SECRET], warn: (m) => warnings.push(m) });
    const fakeReq = (token: string | undefined, ip: string) =>
      ({ ip, headers: token === undefined ? {} : { [CLIENT_IDENTITY_HEADER]: token } }) as unknown as Parameters<typeof resolver.rateLimitKey>[0];

    assert.equal(resolver.rateLimitKey(fakeReq(tokenFor('203.0.113.9'), '76.76.21.21')), '203.0.113.9');
    assert.equal(resolver.rateLimitKey(fakeReq(undefined, '76.76.21.21')), '76.76.21.21', 'no token ⇒ req.ip');
    const forged = tokenFor('203.0.113.9', { secret: OTHER_SECRET });
    assert.equal(resolver.rateLimitKey(fakeReq(forged, '76.76.21.21')), '76.76.21.21', 'forgery ⇒ req.ip');
    assert.equal(resolver.rateLimitKey(fakeReq(forged, '76.76.21.21')), '76.76.21.21');
    assert.equal(warnings.length, 1, 'one line per distinct reason, not per request');
    assert.equal(resolver.rateLimitKey(fakeReq('garbage', '76.76.21.21')), '76.76.21.21');
    assert.equal(warnings.length, 2, 'a different reason is logged once too');
    for (const line of warnings) {
      assert.ok(!line.includes(forged), 'log line must not contain the token');
      assert.ok(!line.includes(SECRET) && !line.includes(PREVIOUS_SECRET), 'log line must not contain a secret');
      assert.ok(!line.includes('203.0.113.9') && !line.includes('76.76.21.21'), 'log line must not contain an address');
    }
  });
});

// -------------------------------------------------------- config / secrets

describe('CLIENT_IP_SIGNING_SECRET configuration', () => {
  test('defaults to empty (feature off) and accepts a strong value', () => {
    const off = makeConfig({ DATABASE_URL: dbUrl });
    assert.equal(off.CLIENT_IP_SIGNING_SECRET, '');
    assert.equal(off.CLIENT_IP_SIGNING_SECRET_PREVIOUS, '');
    const on = makeConfig({ DATABASE_URL: dbUrl, CLIENT_IP_SIGNING_SECRET: 'a'.repeat(64), CLIENT_IP_SIGNING_SECRET_PREVIOUS: 'b'.repeat(40) });
    assert.equal(on.CLIENT_IP_SIGNING_SECRET, 'a'.repeat(64));
  });

  test('a present-but-weak secret fails the boot instead of silently weakening the attestation', () => {
    for (const bad of ['short', 'x'.repeat(CLIENT_IDENTITY_MIN_SECRET_LENGTH - 1), 'has space in it and is long enough otherwise', 'line1\nline2'.padEnd(40, 'x')]) {
      assert.throws(
        () => makeConfig({ DATABASE_URL: dbUrl, CLIENT_IP_SIGNING_SECRET: bad }),
        (err: Error) => /CLIENT_IP_SIGNING_SECRET/.test(err.message),
        `expected boot failure for ${JSON.stringify(bad)}`,
      );
    }
    assert.throws(
      () => makeConfig({ DATABASE_URL: dbUrl, CLIENT_IP_SIGNING_SECRET_PREVIOUS: 'too-short' }),
      (err: Error) => /CLIENT_IP_SIGNING_SECRET_PREVIOUS/.test(err.message),
    );
  });

  test('isAcceptableClientIpSecret: empty or ≥ 32 printable non-space ASCII characters', () => {
    assert.equal(isAcceptableClientIpSecret(''), true);
    assert.equal(isAcceptableClientIpSecret(randomBytes(32).toString('hex')), true);
    assert.equal(isAcceptableClientIpSecret(randomBytes(32).toString('base64')), true);
    assert.equal(isAcceptableClientIpSecret('x'.repeat(31)), false);
    assert.equal(isAcceptableClientIpSecret('x'.repeat(40) + ' '), false);
    assert.equal(isAcceptableClientIpSecret('x'.repeat(40) + '\n'), false);
    assert.equal(isAcceptableClientIpSecret('é'.repeat(40)), false);
  });
});

// ------------------------------------------------- integration: rate limiter

describe('rate limiting keys on the verified client identity (through the real limiter)', () => {
  test('1 · valid signed identity: the limiter keys on the attested browser address, not the shared egress', async () => {
    const eg = egress();
    const alice = browser();
    // Ten sign-ins from Alice's browser through the web proxy: each carries a fresh valid token.
    for (let i = 0; i < 10; i++) {
      assert.equal(await login(app, viaWeb(alice, eg, tokenFor(alice))), 401, `attempt ${i + 1} reaches the auth guard`);
    }
    // 11 · two clients, independent buckets: Bob is untouched by Alice's attempts …
    const bob = browser();
    assert.equal(await login(app, viaWeb(bob, eg, tokenFor(bob))), 401, 'Bob has his own bucket');
    // … and Alice's eleventh attempt is limited.
    assert.equal(await login(app, viaWeb(alice, eg, tokenFor(alice))), 429, "Alice's eleventh attempt is limited");
    // The egress bucket was NOT consumed by the signed requests: an unsigned proxied caller still gets through.
    assert.equal(await login(app, viaWeb(browser(), eg)), 401, 'the shared egress bucket is untouched by signed traffic');
    // Alice's bucket is per address, not per token: a brand-new token for her address is still limited.
    assert.equal(await login(app, viaWeb(alice, eg, tokenFor(alice))), 429);
  });

  test('2 · invalid signature: a forged token is treated as unsigned and lands on the egress bucket', async () => {
    const eg = egress();
    const victim = browser();
    for (let i = 0; i < 10; i++) assert.equal(await login(app, viaWeb(browser(), eg)), 401);
    assert.equal(await login(app, viaWeb(browser(), eg)), 429, 'the unsigned egress bucket is exhausted');
    // A caller now presents a token "for" a fresh address, signed with the wrong secret: not trusted.
    assert.equal(await login(app, viaWeb(browser(), eg, tokenFor(victim, { secret: OTHER_SECRET }))), 429, 'forged token ⇒ egress bucket');
    // Tampered token (address swapped after signing): not trusted either.
    const honestIp = browser();
    const tampered = tokenFor(honestIp).replace(`.${honestIp}.`, `.${victim}.`);
    assert.equal(await login(app, viaWeb(browser(), eg, tampered)), 429, 'tampered token ⇒ egress bucket');
    // The address the forger claimed is untouched.
    assert.equal(await login(app, direct(directClient())), 401);
    assert.equal(await login(app, viaWeb(victim, egress(), tokenFor(victim))), 401, 'the impersonated address still has a full bucket');
  });

  test('3 · missing signature: proxied traffic without a token keeps today\'s shared-egress behaviour', async () => {
    const eg = egress();
    for (let i = 0; i < 10; i++) assert.equal(await login(app, viaWeb(browser(), eg)), 401);
    assert.equal(await login(app, viaWeb(browser(), eg)), 429, 'eleventh unsigned proxied caller is limited with the first ten');
    assert.equal(await login(app, viaWeb(browser(), egress())), 401, 'a different egress address is a different (shared) bucket');
  });

  test('4–7 · expired, future and replayed tokens are treated as unsigned; a valid one still works', async () => {
    const eg = egress();
    for (let i = 0; i < 10; i++) assert.equal(await login(app, viaWeb(browser(), eg)), 401);
    const now = Date.now();
    const carol = browser();
    assert.equal(await login(app, viaWeb(carol, eg, tokenFor(carol, { nowMs: now - CLIENT_IDENTITY_MAX_AGE_MS - 60_000 }))), 429, 'expired ⇒ egress bucket');
    assert.equal(await login(app, viaWeb(carol, eg, tokenFor(carol, { nowMs: now + CLIENT_IDENTITY_MAX_FUTURE_MS + 60_000 }))), 429, 'future ⇒ egress bucket');
    const once = tokenFor(carol);
    assert.equal(await login(app, viaWeb(carol, eg, once)), 401, 'first use of a valid token ⇒ Carol\'s own bucket');
    assert.equal(await login(app, viaWeb(carol, eg, once)), 429, 'replayed token ⇒ egress bucket');
    assert.equal(await login(app, viaWeb(carol, eg, tokenFor(carol))), 401, 'a fresh valid token is fine again');
  });

  test('8 · malformed IP values: a signature over a non-address never becomes a key', async () => {
    const eg = egress();
    for (let i = 0; i < 10; i++) assert.equal(await login(app, viaWeb(browser(), eg)), 401);
    assert.equal(await login(app, viaWeb(browser(), eg, tokenFor('999.1.1.1'))), 429, 'invalid address ⇒ egress bucket');
    assert.equal(await login(app, viaWeb(browser(), eg, 'v1.1700000000.AAAAAAAAAAAAAAAAAAAAAA.1.2.3.4.AAAA')), 429, 'garbage token ⇒ egress bucket');
    assert.equal(await login(app, viaWeb(browser(), eg, '')), 429, 'empty token ⇒ egress bucket');
  });

  test('9 · direct API requests keep working: no header ⇒ the caller\'s own address (pinned proxy chain)', async () => {
    const mallory = directClient();
    for (let i = 0; i < 10; i++) assert.equal(await login(app, direct(mallory)), 401);
    assert.equal(await login(app, direct(mallory)), 429, 'direct caller is limited on its own address');
    assert.equal(await login(app, direct(directClient())), 401, 'another direct caller is unaffected');
    // A direct caller replaying its OWN valid token is keyed on the same address — nothing gained.
    assert.equal(await login(app, direct(mallory, tokenFor(mallory))), 429);
  });

  test('10 · trusted proxy CIDR handling is unchanged: the signed path never widens the trust list', async () => {
    // Spoofed X-Forwarded-For entries to the LEFT of the address Cloudflare appended are never read,
    // with or without a token (the F1 regressions in api.test.ts cover the unsigned case).
    const attacker = directClient();
    for (let i = 0; i < 10; i++) {
      assert.equal(
        await login(app, { remoteAddress: CF_EDGE, headers: { 'x-forwarded-for': `198.18.0.${i + 1}, ${attacker}` } }),
        401,
      );
    }
    assert.equal(await login(app, { remoteAddress: CF_EDGE, headers: { 'x-forwarded-for': `198.18.0.99, ${attacker}` } }), 429);
    // Vercel egress is NOT a trusted hop: without a token, a browser address placed left of it is ignored.
    const eg = egress();
    for (let i = 0; i < 10; i++) assert.equal(await login(app, viaWeb(`198.18.1.${i + 1}`, eg)), 401);
    assert.equal(await login(app, viaWeb('198.18.1.99', eg)), 429, 'egress bucket exhausted regardless of the left-most value');
    // A request from an UNTRUSTED peer with a spoofed XFF chain resolves to that peer, not the header.
    const res = await app.inject({ url: '/api/health', remoteAddress: '203.0.113.200', headers: { 'x-forwarded-for': '1.1.1.1' } });
    assert.equal(res.statusCode, 200);
  });

  test('12 · an attacker cannot impersonate another client by supplying unsigned headers or forged tokens', async () => {
    const victim = directClient();
    const eg = egress();
    // Attacker via the web proxy: claims the victim's address in every way a client can control.
    for (let i = 0; i < 10; i++) {
      assert.equal(await login(app, viaWeb(victim, eg, tokenFor(victim, { secret: 'guess'.repeat(10) }))), 401);
    }
    assert.equal(await login(app, viaWeb(victim, eg, tokenFor(victim, { secret: 'guess'.repeat(10) }))), 429, 'attacker is limited (on the egress bucket), never on the victim\'s');
    // Attacker direct, spoofing XFF AND sending a forged token: keyed on the attacker's real address.
    const attacker = directClient();
    for (let i = 0; i < 10; i++) assert.equal(await login(app, { ...direct(attacker, tokenFor(victim, { secret: OTHER_SECRET })), headers: { 'x-forwarded-for': `${victim}, ${attacker}` } }), 401);
    assert.equal(await login(app, { ...direct(attacker, tokenFor(victim, { secret: OTHER_SECRET })), headers: { 'x-forwarded-for': `${victim}, ${attacker}` } }), 429);
    // The victim, meanwhile, has a full bucket — both directly and through the web proxy with a genuine token.
    assert.equal(await login(app, direct(victim)), 401, 'victim direct');
    assert.equal(await login(app, viaWeb(victim, egress(), tokenFor(victim))), 401, 'victim via web');
    assert.equal(await login(app, viaWeb(victim, egress(), tokenFor(victim))), 401);
  });

  test('with no secret configured on the API the feature is inert: tokens are ignored, behaviour is exactly as before', async () => {
    const eg = egress();
    for (let i = 0; i < 10; i++) assert.equal(await login(disabledApp, viaWeb(browser(), eg, tokenFor(browser()))), 401);
    assert.equal(await login(disabledApp, viaWeb(browser(), eg, tokenFor(browser()))), 429, 'every proxied caller still shares the egress bucket');
    assert.equal(await login(disabledApp, direct(directClient())), 401, 'direct traffic unaffected');
  });

  test('health and unauthenticated reads are unaffected by tokens of any kind', async () => {
    for (const token of [undefined, 'garbage', tokenFor('203.0.113.9'), `${tokenFor('203.0.113.9')},${tokenFor('203.0.113.9')}`]) {
      const res = await app.inject({ url: '/api/health', ...(token === undefined ? {} : { headers: { [CLIENT_IDENTITY_HEADER]: token } }) });
      assert.equal(res.statusCode, 200, `health with token=${token === undefined ? 'none' : 'present'}`);
      const me = await app.inject({ url: '/api/users/me', ...(token === undefined ? {} : { headers: { [CLIENT_IDENTITY_HEADER]: token } }) });
      assert.equal(me.statusCode, 401);
    }
  });
});
