/**
 * Stage A / PR 2 — web side of signed client-IP forwarding.
 *
 * `middleware.ts` runs before the `/api/*` rewrite and attaches an
 * HMAC-SHA256-signed token naming the browser address Vercel's edge observed,
 * so the API's rate limiter can give each browser its own bucket instead of
 * one shared Vercel-egress bucket (API half: apps/api/src/client-identity.ts).
 *
 * These tests pin the pure signer and the middleware source:
 *  - the address is taken ONLY from headers Vercel overwrites, never from a
 *    raw `x-forwarded-for` a client (or a proxy in front of Vercel) can set;
 *  - the secret is read from `process.env.CLIENT_IP_SIGNING_SECRET` in
 *    server-side code only, is never `NEXT_PUBLIC_*`, and a short value means
 *    "off";
 *  - a browser-supplied `X-VeltrixEye-Client` header is deleted before the
 *    middleware's own token is set, so nothing a client sends is ever forwarded;
 *  - the token format matches the API verifier's shared test vector.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CLIENT_IDENTITY_HEADER,
  CLIENT_IDENTITY_VERSION,
  CLIENT_IP_SIGNING_MIN_SECRET_LENGTH,
  CLIENT_IP_SIGNING_SECRET_ENV,
  isIpAddress,
  pickClientIp,
  signingSecret,
  signClientIdentity,
} from '../lib/client-ip-signing';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = (rel: string) => readFileSync(path.join(WEB_ROOT, rel), 'utf8');
/** Source without comments — code only. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/** Fixed vector shared with apps/api/test/client-identity.test.ts: same secret + message ⇒ same HMAC. */
const VECTOR_SECRET = 'test-secret-0123456789abcdef0123456789abcdef';
const VECTOR_SIGNATURE = '8KEbqeJBBek2eOMxHgJrtANJqHGxYKlj3KkdPvgOVIs';
const SECRET = 'a'.repeat(32) + 'b'.repeat(32);

function headersOf(entries: Record<string, string>): { get(name: string): string | null } {
  const map = new Map(Object.entries(entries).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name: string) => map.get(name.toLowerCase()) ?? null };
}

// ------------------------------------------------------------------ address

test('pickClientIp prefers the Vercel-overwritten headers and never reads x-forwarded-for', () => {
  assert.equal(pickClientIp(headersOf({ 'x-vercel-forwarded-for': '203.0.113.9' })), '203.0.113.9');
  assert.equal(pickClientIp(headersOf({ 'x-real-ip': '203.0.113.10' })), '203.0.113.10');
  assert.equal(
    pickClientIp(headersOf({ 'x-vercel-forwarded-for': '203.0.113.9', 'x-real-ip': '203.0.113.10', 'x-forwarded-for': '198.18.0.1' })),
    '203.0.113.9',
    'x-vercel-forwarded-for wins over x-real-ip and over the raw x-forwarded-for',
  );
  assert.equal(
    pickClientIp(headersOf({ 'x-forwarded-for': '198.18.0.1' })),
    null,
    'a raw x-forwarded-for (client- or proxy-controlled) is never an identity source',
  );
  assert.equal(pickClientIp(headersOf({})), null);
  // First entry of a list, in case an edge ever appends.
  assert.equal(pickClientIp(headersOf({ 'x-vercel-forwarded-for': '203.0.113.9, 10.0.0.1' })), '203.0.113.9');
  // Garbage in the preferred header falls through to the next trusted one, then to null.
  assert.equal(pickClientIp(headersOf({ 'x-vercel-forwarded-for': 'unknown', 'x-real-ip': '203.0.113.11' })), '203.0.113.11');
  assert.equal(pickClientIp(headersOf({ 'x-vercel-forwarded-for': 'unknown', 'x-real-ip': '' })), null);
  assert.equal(pickClientIp(headersOf({ 'x-vercel-forwarded-for': '999.1.1.1' })), null);
});

test('isIpAddress accepts IPv4 and IPv6 shapes and rejects non-addresses', () => {
  for (const good of ['203.0.113.9', '0.0.0.0', '255.255.255.255', '2001:db8::1', '2001:db8:0:0:0:0:0:1', '::1', '::ffff:203.0.113.9', 'fe80::']) {
    assert.equal(isIpAddress(good), true, good);
  }
  for (const bad of ['', 'a:'.repeat(5000), '1.2.3.4'.repeat(40), 'unknown', '1.2.3', '1.2.3.4.5', '256.1.1.1', '01.2.3.4', '1.2.3.4:443', '203.0.113.9, 10.0.0.1', '2001:db8:::1', '12345::1', '1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7', '::ffff:300.1.2.3', 'fe80::1%eth0', '2001:db8::zz', 'null', 'undefined']) {
    assert.equal(isIpAddress(bad), false, bad);
  }
});

// -------------------------------------------------------------------- secret

test('signingSecret: a usable value is returned, a missing or short one disables signing', () => {
  assert.equal(signingSecret(undefined), null);
  assert.equal(signingSecret(''), null);
  assert.equal(signingSecret('   '), null);
  assert.equal(signingSecret('x'.repeat(CLIENT_IP_SIGNING_MIN_SECRET_LENGTH - 1)), null);
  assert.equal(signingSecret(SECRET), SECRET);
  assert.equal(signingSecret(`  ${SECRET}\n`), SECRET, 'surrounding whitespace from a pasted value is tolerated');
  assert.equal(CLIENT_IP_SIGNING_SECRET_ENV, 'CLIENT_IP_SIGNING_SECRET');
  assert.ok(!CLIENT_IP_SIGNING_SECRET_ENV.startsWith('NEXT_PUBLIC_'), 'a NEXT_PUBLIC_ name would ship the secret to the browser');
});

// -------------------------------------------------------------------- signer

test('signClientIdentity produces the API verifier format and the shared test vector', async () => {
  const token = await signClientIdentity('203.0.113.9', SECRET);
  // Parsed from both ends exactly like the API verifier: the address sits between the nonce and the signature.
  const signature = token.slice(token.lastIndexOf('.') + 1);
  const message = token.slice(0, token.lastIndexOf('.'));
  const [version, iat, nonce] = message.split('.');
  const ip = message.split('.').slice(3).join('.');
  assert.equal(version, CLIENT_IDENTITY_VERSION);
  assert.match(iat!, /^\d{10}$/);
  assert.match(nonce!, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(ip, '203.0.113.9');
  assert.match(signature, /^[A-Za-z0-9_-]{43}$/);
  // Independent HMAC (node:crypto, not Web Crypto) over the signed part must match.
  assert.equal(createHmac('sha256', SECRET).update(message).digest('base64url'), signature);
  // Two signatures differ (random nonce), and an IPv4-mapped IPv6 address keeps its dots inside the address field.
  assert.notEqual(await signClientIdentity('203.0.113.9', SECRET), token);
  const v6 = await signClientIdentity('::ffff:203.0.113.9', SECRET);
  const v6Message = v6.slice(0, v6.lastIndexOf('.'));
  assert.equal(v6Message.split('.').slice(3).join('.'), '::ffff:203.0.113.9');
  // The fixed vector: same secret + message ⇒ the HMAC the API tests pin.
  const vector = await signClientIdentity('203.0.113.9', VECTOR_SECRET, 1700000000000, 'AAAAAAAAAAAAAAAAAAAAAA');
  assert.equal(vector, `v1.1700000000.AAAAAAAAAAAAAAAAAAAAAA.203.0.113.9.${VECTOR_SIGNATURE}`);
  await assert.rejects(signClientIdentity('not-an-ip', SECRET));
});

test('the imported key is cached per secret and re-imported after a rotation', async () => {
  const now = Date.now();
  const nonce = 'AAAAAAAAAAAAAAAAAAAAAA';
  const a = await signClientIdentity('203.0.113.9', SECRET, now, nonce);
  const b = await signClientIdentity('203.0.113.9', SECRET, now, nonce);
  assert.equal(a, b, 'same secret + same inputs ⇒ same token (the cached key is transparent)');
  const rotated = await signClientIdentity('203.0.113.9', 'r'.repeat(64), now, nonce);
  assert.notEqual(rotated, a, 'a different secret yields a different signature');
  assert.equal(rotated.slice(0, rotated.lastIndexOf('.')), a.slice(0, a.lastIndexOf('.')), '… over the same signed message');
});

// --------------------------------------------------------------- middleware

test('middleware.ts: signs API rewrites only, deletes any client-supplied identity header first, and reads the secret server-side', () => {
  const source = src('middleware.ts');
  const body = code(source);
  assert.match(body, /matcher:\s*'\/api\/:path\*'/, 'runs for the rewritten API paths only, never for pages');
  assert.ok(body.includes(`from '@/lib/client-ip-signing'`), 'the signer lives in the pure lib');
  assert.ok(body.includes('process.env.CLIENT_IP_SIGNING_SECRET'), 'secret read from the documented variable');
  assert.ok(!body.includes(`process.env[${CLIENT_IP_SIGNING_SECRET_ENV}]`), 'static access so bundlers and reviewers can see it');
  assert.ok(!/NEXT_PUBLIC_/.test(body), 'never a browser-exposed variable');

  const deleteAt = body.indexOf('headers.delete(CLIENT_IDENTITY_HEADER)');
  const setAt = body.indexOf('headers.set(CLIENT_IDENTITY_HEADER');
  assert.ok(deleteAt > 0, 'a browser-supplied identity header is deleted');
  assert.ok(setAt > deleteAt, '… before the middleware sets its own token');
  assert.ok(body.includes("pickClientIp(request.headers)"), 'the address comes from the Vercel-overwritten headers only');
  assert.ok(!/x-forwarded-for/i.test(body), 'middleware never consults the raw X-Forwarded-For');
  assert.ok(body.includes('NextResponse.next({ request: { headers } })'), 'the token travels as a REQUEST header on the rewrite');
  assert.ok(!body.includes('NextResponse.json') && !body.includes('new NextResponse('), 'no response body is produced');
  assert.ok(!/console\.(log|error|info)\(/.test(body), 'no logging of any kind in the request path');
  // The only warn line interpolates the variable NAME, never the secret, a token or an address.
  const warnStart = body.indexOf('console.warn(');
  const warnBlock = body.slice(warnStart, body.indexOf(');', warnStart));
  assert.ok(warnBlock.includes('${CLIENT_IP_SIGNING_SECRET_ENV}'), 'names the variable so the operator knows what to check');
  assert.ok(!/\$\{secret\}|\$\{token\}|\$\{ip\}|signClientIdentity\(|headers\.get\(|pickClientIp\(/.test(warnBlock), 'carries no secret, token or address');
});

test('the signing secret is referenced only by server-side web code', () => {
  const offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === '.next' || entry === 'test') continue;
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx|mjs|js|json)$/.test(entry)) {
        const text = readFileSync(full, 'utf8');
        if (text.includes('CLIENT_IP_SIGNING_SECRET') && !full.endsWith('client-ip-signing.ts') && !full.endsWith('middleware.ts')) {
          offenders.push(path.relative(WEB_ROOT, full));
        }
        if (/use client/.test(text) && text.includes('client-ip-signing')) offenders.push(`${path.relative(WEB_ROOT, full)} (client component imports the signer)`);
      }
    }
  };
  walk(WEB_ROOT);
  assert.deepEqual(offenders, [], `CLIENT_IP_SIGNING_SECRET must stay in middleware.ts / lib/client-ip-signing.ts; found: ${offenders.join(', ')}`);
  assert.equal(CLIENT_IDENTITY_HEADER, 'x-veltrixeye-client');
  // The rewrite the token rides on is unchanged and still same-origin for the browser.
  const nextConfig = src('next.config.mjs');
  assert.ok(nextConfig.includes("source: '/api/:path*'") && nextConfig.includes('destination: `${apiBase}/api/:path*`'));
  assert.ok(!/NEXT_PUBLIC_API|API_INTERNAL_BASE.*NEXT_PUBLIC/.test(nextConfig), 'the API base stays server-side');
});
