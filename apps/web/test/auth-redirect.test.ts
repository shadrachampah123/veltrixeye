/**
 * Stage A / PR 1 — registration redirect preservation.
 *
 * A signed-out visitor who opens a protected page (e.g. Settings after
 * "Subscribe in Settings") is sent to `/login?next=%2Fsettings`. If they have
 * no account and click "Create one", the remembered page used to be dropped
 * and sign-up always landed on the dashboard. These tests pin the whole chain
 * on the pure helpers and on the page sources:
 *
 *   RequireAuth → loginRedirectPath → /login?next=… → "Create one" keeps it →
 *   /register?next=… → after sign-up authDestination → the same page
 *
 * and that every unsafe `next` (foreign origin, protocol-relative URL,
 * backslash, control characters, the auth pages themselves, duplicated
 * parameters) falls back to `/dashboard` at every hop.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  authDestination,
  authLinkHref,
  loginRedirectPath,
  nextParamFromLocation,
  safeNextPath,
} from '../components/auth-context';

const src = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
/** Source without comments — code only. */
const code = (rel: string) =>
  src(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

const SEARCH_OF = (href: string): string => {
  const index = href.indexOf('?');
  return index === -1 ? '' : href.slice(index);
};

/* -------------------------------------------------------------------------- */
/* The destination after signing in or signing up                              */
/* -------------------------------------------------------------------------- */

test('authDestination returns the remembered same-site path, else the dashboard', () => {
  assert.equal(authDestination('?next=%2Fsettings'), '/settings');
  assert.equal(authDestination('?next=/alerts?id=7'), '/alerts?id=7');
  assert.equal(authDestination('?next=%2Fstrategies%2F123%3Ftab%3Dversions'), '/strategies/123?tab=versions');
  assert.equal(authDestination(''), '/dashboard', 'no query');
  assert.equal(authDestination('?foo=1'), '/dashboard', 'unrelated query');
  assert.equal(authDestination('?next='), '/dashboard', 'empty next');
  assert.equal(authDestination('?next=%2Fdashboard'), '/dashboard');
});

test('authDestination never leaves the site: hostile next values fall back to the dashboard', () => {
  for (const hostile of [
    'https://evil.example/',
    'http://evil.example/settings',
    '//evil.example/settings',
    '/\\evil.example',
    '\\\\evil.example',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    '/settings\\n',
    '/settings\\r\\n',
    '/settings\\u007f',
    '/settings\\u0000',
    '/login',
    '/login?next=/dashboard',
    '/register',
    '/register?next=%2Fsettings',
    'settings',
    'evil.example',
    '',
  ]) {
    const viaParam = authDestination(`?next=${encodeURIComponent(hostile)}`);
    assert.equal(viaParam, '/dashboard', `next=${JSON.stringify(hostile)} → ${viaParam}`);
    // The same rule the sign-in page has always applied — one source of truth.
    assert.equal(viaParam, safeNextPath(hostile), `agrees with safeNextPath for ${JSON.stringify(hostile)}`);
  }
  // A duplicated parameter is refused outright (nextParamFromLocation → null).
  assert.equal(authDestination('?next=%2Fsettings&next=%2Falerts'), '/dashboard');
  assert.equal(nextParamFromLocation('?next=%2Fsettings&next=%2Falerts'), null);
});

/* -------------------------------------------------------------------------- */
/* Carrying a safe next between the two auth pages                             */
/* -------------------------------------------------------------------------- */

test('authLinkHref forwards only a safe next and drops everything else', () => {
  assert.equal(authLinkHref('/register', '?next=%2Fsettings'), '/register?next=%2Fsettings');
  assert.equal(authLinkHref('/login', '?next=%2Fsettings'), '/login?next=%2Fsettings');
  // Query and fragment inside the remembered path survive one encoding.
  assert.equal(authLinkHref('/register', '?next=%2Falerts%3Fid%3D7'), '/register?next=%2Falerts%3Fid%3D7');
  // Nothing to carry → the bare path.
  assert.equal(authLinkHref('/register', ''), '/register');
  assert.equal(authLinkHref('/register', '?foo=1'), '/register');
  assert.equal(authLinkHref('/login', '?next='), '/login');
  // Unsafe values are NOT forwarded (not even to be rejected later): the link
  // must not become a carrier for an attacker-chosen string.
  for (const hostile of ['https://evil.example/', '//evil.example/', '/\\evil.example', '/login', '/register', '/settings\\n']) {
    assert.equal(authLinkHref('/register', `?next=${encodeURIComponent(hostile)}`), '/register', hostile);
    assert.equal(authLinkHref('/login', `?next=${encodeURIComponent(hostile)}`), '/login', hostile);
  }
  assert.equal(authLinkHref('/register', '?next=%2Fsettings&next=%2Falerts'), '/register', 'duplicated → nothing carried');
});

test('the full chain keeps the page: guard → sign-in link → sign-up → destination', () => {
  for (const pathname of ['/settings', '/alerts', '/strategies/123?tab=versions', '/scanner']) {
    const login = loginRedirectPath(pathname);
    const register = authLinkHref('/register', SEARCH_OF(login));
    assert.equal(register, `/register?next=${encodeURIComponent(pathname)}`);
    assert.equal(authDestination(SEARCH_OF(register)), pathname);
    // And back again from sign-up to sign-in, for a visitor who already has an account.
    const backToLogin = authLinkHref('/login', SEARCH_OF(register));
    assert.equal(authDestination(SEARCH_OF(backToLogin)), pathname);
  }
  // The home page and the sign-in page are never remembered, so nothing is carried.
  assert.equal(loginRedirectPath('/'), '/login');
  assert.equal(authLinkHref('/register', SEARCH_OF(loginRedirectPath('/'))), '/register');
  assert.equal(authDestination(SEARCH_OF(loginRedirectPath('/'))), '/dashboard');
});

/* -------------------------------------------------------------------------- */
/* The pages use the helpers (source pins)                                     */
/* -------------------------------------------------------------------------- */

test('the sign-up page sends the new user to the safe destination, never to a hard-coded dashboard', () => {
  const page = code('../app/register/page.tsx');
  assert.match(page, /router\.replace\(authDestination\(window\.location\.search\)\)/, 'destination after sign-up is the validated next');
  assert.doesNotMatch(page, /router\.(push|replace)\(['"]\/dashboard['"]\)/, 'no hard-coded dashboard redirect remains');
  assert.match(page, /href=\{authLinkHref\('\/login', search\)\}/, 'the "Sign in" link carries a safe next back');
  // Hydration safety: the href input starts empty and is read only after mount.
  assert.match(page, /const \[search, setSearch\] = React\.useState\(''\)/);
  assert.match(page, /setSearch\(window\.location\.search\)/);
  assert.doesNotMatch(page, /window\.location\.search\)\}/, 'window.location.search is never read during render');
});

test('the sign-in page forwards a safe next to sign-up and keeps its own validated destination', () => {
  const page = code('../app/login/page.tsx');
  assert.match(page, /href=\{authLinkHref\('\/register', search\)\}/, 'the "Create one" link carries a safe next');
  assert.doesNotMatch(page, /href="\/register"/, 'the bare /register link is gone');
  assert.match(page, /return authDestination\(window\.location\.search\)/, 'post-sign-in destination uses the shared helper');
  assert.doesNotMatch(page, /router\.replace\(['"]\/dashboard['"]\)/, 'no hard-coded dashboard redirect remains');
  assert.match(page, /const \[search, setSearch\] = React\.useState\(''\)/);
  assert.doesNotMatch(page, /window\.location\.search\)\}/, 'window.location.search is never read during render');
});

test('the helpers live next to the guard and use the same rule the guard has always used', () => {
  const source = code('../components/auth-context.tsx');
  assert.match(source, /export function authDestination\(search: string\): string \{\s*return safeNextPath\(nextParamFromLocation\(search\)\);\s*\}/);
  assert.match(source, /next !== null && safeNextPath\(next\) === next \? next : null/, 'a next is forwarded only when it survives validation unchanged');
  // RequireAuth still produces the only shape the chain starts from.
  assert.match(source, /router\.replace\(loginRedirectPath\(pathname\)\)/);
});
