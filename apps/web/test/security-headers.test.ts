/**
 * Stage C (B3-4) — web security headers.
 *
 * The headers are produced by `headers()` in `next.config.mjs`; this test
 * imports THAT config and asserts on its real output, so the policy is pinned
 * in one place only. What is asserted, and why:
 *
 *  - presence and exact values of X-Content-Type-Options, X-Frame-Options,
 *    Referrer-Policy, Permissions-Policy, both CSP headers and HSTS;
 *  - the CSP has no wildcards, no 'unsafe-eval', no third-party origins and
 *    'unsafe-inline' only in style-src (justified: React `style` props with
 *    data-driven values can neither carry a nonce nor be hashed);
 *  - the ENFORCING policy is exactly the full policy minus the two directives
 *    that need a per-request nonce (`default-src`, `script-src`) — those are
 *    report-only while pages are statically prerendered (see next.config.mjs);
 *  - HSTS is Vercel's own value (an app-set header REPLACES Vercel's default,
 *    so a shorter max-age would weaken it), has no includeSubDomains/preload,
 *    and is sent only on HTTPS requests (RFC 6797 §7.2);
 *  - no duplicates: each header appears once per rule, `middleware.ts` sets
 *    no response security header (it is the API-only signed client-IP
 *    forwarder and must stay that way) and `vercel.json` defines no headers;
 *  - the signed client-IP forwarding itself is covered by
 *    client-ip-signing.test.ts; here we pin that its matcher is untouched.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = (rel: string) => readFileSync(path.join(WEB_ROOT, rel), 'utf8');
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

interface HeaderRule {
  source: string;
  has?: Array<{ type: string; key: string; value?: string }>;
  headers: Array<{ key: string; value: string }>;
}

// Loaded through a variable specifier so TypeScript does not try to resolve the
// `.mjs` module (there are no types for it); the value is checked at runtime.
const nextConfigUrl = new URL('../next.config.mjs', import.meta.url).href;
const nextConfig = (await import(nextConfigUrl)).default as { poweredByHeader?: boolean; headers: () => Promise<HeaderRule[]> };
const rules = await nextConfig.headers();

/** `rule.headers` as a plain object; fails on a duplicate key inside one rule. */
function headersOf(rule: HeaderRule): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { key, value } of rule.headers) {
    assert.ok(!(key.toLowerCase() in out), `${key} is set once per rule`);
    out[key.toLowerCase()] = value;
  }
  return out;
}

/** Parse a CSP header value into a directive map (`name → tokens`). */
function parseCsp(value: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const part of value.split(';').map((p) => p.trim()).filter(Boolean)) {
    const [name, ...tokens] = part.split(/\s+/);
    assert.ok(!directives.has(name!), `${name} appears once`);
    directives.set(name!, tokens);
  }
  return directives;
}

const baseRule = rules.find((rule) => rule.has === undefined);
const hstsRule = rules.find((rule) => rule.has?.some((h) => h.key === 'x-forwarded-proto'));

test('next.config: X-Powered-By hidden; exactly two header rules, both for every path', () => {
  assert.equal(nextConfig.poweredByHeader, false);
  assert.equal(rules.length, 2);
  assert.ok(baseRule && hstsRule, 'one unconditional rule and one HTTPS-gated rule');
  assert.equal(baseRule.source, '/:path*');
  assert.equal(hstsRule.source, '/:path*');
});

test('base headers: nosniff, DENY, strict-origin-when-cross-origin (unchanged) + CSP ×2 + Permissions-Policy, each once, no HSTS over plain HTTP', () => {
  const h = headersOf(baseRule!);
  assert.equal(h['x-content-type-options'], 'nosniff');
  assert.equal(h['x-frame-options'], 'DENY');
  assert.equal(h['referrer-policy'], 'strict-origin-when-cross-origin');
  assert.ok(h['content-security-policy'], 'enforcing CSP present');
  assert.ok(h['content-security-policy-report-only'], 'report-only CSP present');
  assert.ok(h['permissions-policy'], 'Permissions-Policy present');
  assert.ok(!('strict-transport-security' in h), 'HSTS is never sent on the unconditional rule (RFC 6797 §7.2)');
  assert.deepEqual(Object.keys(h).sort(), [
    'content-security-policy',
    'content-security-policy-report-only',
    'permissions-policy',
    'referrer-policy',
    'x-content-type-options',
    'x-frame-options',
  ]);
});

test('HSTS: Vercel’s own value, no includeSubDomains, no preload, only when the request came over HTTPS', () => {
  const h = headersOf(hstsRule!);
  assert.deepEqual(Object.keys(h), ['strict-transport-security']);
  assert.equal(h['strict-transport-security'], 'max-age=63072000');
  assert.ok(!/includeSubDomains|preload/i.test(h['strict-transport-security']!));
  assert.deepEqual(hstsRule!.has, [{ type: 'header', key: 'x-forwarded-proto', value: 'https' }]);
});

test('the full (report-only) policy is strict: no wildcards, no unsafe-eval, self only, unsafe-inline only for styles', () => {
  const reportOnly = parseCsp(headersOf(baseRule!)['content-security-policy-report-only']!);
  const enforcing = parseCsp(headersOf(baseRule!)['content-security-policy']!);

  const all = [...reportOnly.values(), ...enforcing.values()].flat();
  for (const token of all) {
    assert.ok(!token.includes('*'), `no wildcard (${token})`);
    assert.ok(!/^https?:/i.test(token), `no external origin (${token})`);
    assert.ok(token === "'self'" || token === "'none'" || token === "'unsafe-inline'" || token === "'upgrade-insecure-requests'" || token === 'data:' || token === "'strict-dynamic'", `unexpected source ${token}`);
  }
  assert.ok(!all.includes("'unsafe-eval'"), "no 'unsafe-eval' anywhere (not even in development)");
  assert.ok(!all.includes("'unsafe-hashes'"));
  // 'unsafe-inline' is tolerated ONLY in style-src, never in a script directive.
  for (const [policy, directives] of [['report-only', reportOnly], ['enforcing', enforcing]] as const) {
    for (const [name, tokens] of directives) {
      if (tokens.includes("'unsafe-inline'")) assert.equal(name, 'style-src', `${policy}: 'unsafe-inline' only in style-src (found in ${name})`);
    }
    assert.ok(!directives.get('script-src')?.includes("'unsafe-inline'"), `${policy}: script-src never allows 'unsafe-inline'`);
  }

  // Every directive of the full policy, pinned.
  assert.deepEqual([...reportOnly.entries()].map(([n, t]) => [n, ...t].join(' ')).sort(), [
    "base-uri 'self'",
    "connect-src 'self'",
    "default-src 'self'",
    "font-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "frame-src 'none'",
    "img-src 'self' data:",
    "object-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "upgrade-insecure-requests",
    "worker-src 'self'",
  ]);
});

test('the enforcing policy is the full policy minus exactly the two nonce-dependent directives (default-src, script-src)', () => {
  const reportOnly = parseCsp(headersOf(baseRule!)['content-security-policy-report-only']!);
  const enforcing = parseCsp(headersOf(baseRule!)['content-security-policy']!);
  assert.ok(!enforcing.has('script-src'), 'no enforcing script-src while pages are statically prerendered');
  assert.ok(!enforcing.has('default-src'), 'no enforcing default-src (it would make scripts fall back to self and break hydration)');
  const reportOnlyWithoutScripts = [...reportOnly.entries()].filter(([name]) => name !== 'script-src' && name !== 'default-src');
  assert.deepEqual([...enforcing.entries()], reportOnlyWithoutScripts, 'everything else is enforced, with identical tokens, in the same order');
  // What IS enforced today.
  for (const name of ['object-src', 'base-uri', 'form-action', 'frame-ancestors', 'frame-src', 'connect-src', 'worker-src', 'img-src', 'font-src', 'style-src']) {
    assert.ok(enforcing.has(name), `${name} is enforced`);
  }
  assert.deepEqual(enforcing.get('frame-ancestors'), ["'none'"], 'clickjacking: no framing (with X-Frame-Options: DENY for legacy browsers)');
  assert.deepEqual(enforcing.get('object-src'), ["'none'"]);
  assert.deepEqual(enforcing.get('connect-src'), ["'self'"], 'fetch/XHR/WebSocket only to the same origin (the /api proxy)');
  assert.deepEqual(enforcing.get('base-uri'), ["'self'"]);
  assert.deepEqual(enforcing.get('form-action'), ["'self'"]);
});

test('Permissions-Policy denies every powerful feature the app does not use — no feature is allowed', () => {
  const value = headersOf(baseRule!)['permissions-policy']!;
  const features = value.split(',').map((p) => p.trim());
  assert.equal(new Set(features.map((f) => f.split('=')[0])).size, features.length, 'no duplicated feature');
  for (const feature of features) {
    assert.ok(/^[a-z-]+=$/.test(feature.replace('()', '')) && feature.endsWith('=()'), `${feature} is denied outright — the only allowed form is feature=()`);
  }
  // The ones that matter for a trading dashboard with Web Push: nothing is granted.
  for (const required of ['camera', 'microphone', 'geolocation', 'payment', 'usb', 'display-capture', 'fullscreen', 'browsing-topics', 'clipboard-read', 'clipboard-write']) {
    assert.ok(features.includes(`${required}=()`), `${required} denied`);
  }
  assert.ok(!value.includes('*') && !value.includes('(self)'), 'nothing is allow-listed');
});

test('no duplicates or conflicts with other header sources: middleware sets no security header and is still API-only; vercel.json has no headers', () => {
  const middleware = code(src('middleware.ts'));
  assert.match(middleware, /matcher:\s*'\/api\/:path\*'/, 'the middleware still runs for API paths only');
  for (const header of ['Content-Security-Policy', 'Strict-Transport-Security', 'Permissions-Policy', 'X-Frame-Options', 'X-Content-Type-Options', 'Referrer-Policy']) {
    assert.ok(!middleware.includes(header), `middleware.ts does not set ${header}`);
  }
  // The only header it writes is the REQUEST header carrying the signed client-identity token; it
  // never writes a response header, so nothing can duplicate or conflict with headers().
  assert.ok(middleware.includes('NextResponse.next({ request: { headers } })'), 'the middleware only forwards request headers');
  assert.ok(!/response\.headers|new NextResponse\(|NextResponse\.next\(\{\s*headers|NextResponse\.redirect|NextResponse\.rewrite/.test(middleware), 'the middleware writes no response headers');
  assert.ok(middleware.includes('headers.set(CLIENT_IDENTITY_HEADER'), 'signed client-IP forwarding intact');

  const vercel = JSON.parse(src('vercel.json')) as Record<string, unknown>;
  assert.equal(vercel.headers, undefined, 'headers live in next.config.mjs only');
});

test('security.md documents the headers and the report-only limitation', () => {
  const doc = src('../../docs/security.md');
  for (const needle of ['Content-Security-Policy-Report-Only', 'Permissions-Policy', 'Strict-Transport-Security', 'max-age=63072000', 'nonce', 'unsafe-inline']) {
    assert.ok(doc.includes(needle), `docs/security.md mentions ${needle}`);
  }
});
