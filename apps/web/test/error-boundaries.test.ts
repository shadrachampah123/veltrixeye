/**
 * Stage B (B3-4 audit P1-7) — error boundaries and the branded 404.
 *
 * `app/not-found.tsx`, `app/error.tsx`, `app/global-error.tsx` and the shared
 * `components/error-screen.tsx` are pinned by source (they are React
 * components; the repo's web tests are pure-function/source tests). The pins
 * cover what matters for a production error screen:
 *  - the boundaries exist at the root and are client components, the 404 is a
 *    server component inside the public chrome, the global boundary renders
 *    its own <html>/<body> and re-imports the stylesheet;
 *  - NO error detail (message, stack, stringified error) is ever rendered —
 *    only Next's opaque `digest`;
 *  - recovery is always available: `reset()`, hard reload, dashboard, home,
 *    support — with an accessible heading structure, a skip link, `role=alert`
 *    on the message and `id="main"`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BRAND } from '../lib/brand';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = (rel: string) => readFileSync(path.join(WEB_ROOT, rel), 'utf8');
/** Source without comments — code only. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const NOT_FOUND = 'app/not-found.tsx';
const ERROR = 'app/error.tsx';
const GLOBAL_ERROR = 'app/global-error.tsx';
const SCREEN = 'components/error-screen.tsx';

test('the boundary files exist at the root of the app tree', () => {
  for (const rel of [NOT_FOUND, ERROR, GLOBAL_ERROR, SCREEN]) assert.ok(existsSync(path.join(WEB_ROOT, rel)), `${rel} exists`);
});

test('error boundaries are client components; the 404 is a server component in the public chrome', () => {
  for (const rel of [ERROR, GLOBAL_ERROR, SCREEN]) {
    assert.match(src(rel), /^['"]use client['"];/, `${rel} is a client component`);
  }
  assert.doesNotMatch(src(NOT_FOUND), /^['"]use client['"]/m, 'the 404 renders on the server (readable without JS)');
  const notFound = src(NOT_FOUND);
  assert.ok(notFound.includes('<PublicPage>'), 'the 404 keeps the public header/footer navigation');
  assert.ok(notFound.includes('Page not found') && notFound.includes('aria-labelledby="not-found-title"'));
  for (const href of ['/', '/dashboard', '/help']) assert.ok(notFound.includes(`href="${href}"`), `404 links to ${href}`);
  assert.ok(!/\bapi\./.test(code(notFound)), 'the 404 calls no API');
});

test('the global boundary replaces the root layout: renders <html lang="en"> + <body> and imports the stylesheet', () => {
  const body = code(src(GLOBAL_ERROR));
  assert.ok(body.includes("import './globals.css'"), 're-imports globals.css (the root layout that normally imports it is replaced)');
  assert.ok(/<html lang="en">/.test(body) && /<body>/.test(body), 'renders the document skeleton');
  assert.ok(body.includes('<ErrorScreen'), 'uses the shared error screen');
  assert.ok(body.includes('onRetry={reset}'), 'reset() is wired up');
});

test('the root error boundary wraps the shared screen and wires reset() and a hard reload', () => {
  const body = code(src(ERROR));
  assert.ok(body.includes('<ErrorScreen'), 'uses the shared error screen');
  assert.ok(body.includes('onRetry={reset}'), 'reset() re-renders the failed boundary');
  assert.ok(body.includes('window.location.reload()'), 'a hard reload is offered');
  assert.ok(body.includes('reference={error.digest}'), 'only the opaque digest is passed to the screen');
});

test('no error detail is ever rendered — only the opaque digest', () => {
  for (const rel of [ERROR, GLOBAL_ERROR, SCREEN]) {
    const body = code(src(rel));
    assert.ok(!/error\.message/.test(body), `${rel}: never reads error.message`);
    assert.ok(!/\.stack\b/.test(body), `${rel}: never reads a stack`);
    assert.ok(!/String\(error|\{error\}|JSON\.stringify\(error/.test(body), `${rel}: never renders or stringifies the error`);
    // The only property ever read off the error object is `digest`.
    for (const m of body.matchAll(/\berror\.([A-Za-z_]+)/g)) assert.equal(m[1], 'digest', `${rel}: reads only error.digest (found error.${m[1]})`);
  }
  const screen = code(src(SCREEN));
  assert.ok(screen.includes('{reference ?') && screen.includes('Reference: {reference}</p>'), 'the reference line is optional and labelled');
});

test('the error screen offers safe recovery/navigation and is accessible and responsive', () => {
  const screen = code(src(SCREEN));
  // Recovery controls.
  assert.ok(screen.includes('Try again') && screen.includes('onClick={onRetry}'), 'retry control');
  assert.ok(screen.includes('Reload page') && screen.includes('onClick={onReload}'), 'reload control');
  for (const href of ['/dashboard', '/', '/help', '/legal/terms', '/legal/privacy', '/legal/risk']) {
    assert.ok(screen.includes(`href="${href}"`), `links to ${href}`);
  }
  assert.ok(screen.includes(`href={\`mailto:\${BRAND.supportEmail}\`}`), 'support mailbox from the brand constant');
  // Accessibility structure.
  assert.ok(screen.includes('<main id="main"'), 'one main landmark');
  assert.ok(screen.includes('href="#main"'), 'skip link');
  assert.match(screen, /<h1 id="error-screen-title"/, 'a single, labelled h1');
  assert.ok(screen.includes('aria-labelledby="error-screen-title"'), 'the region is named by its heading');
  assert.ok(screen.includes('role="alert"'), 'the message is announced assertively');
  assert.ok(screen.includes('<nav aria-label="Legal"'), 'the legal links are a named navigation');
  assert.ok(!/onClick=\{[^}]*\}\s*>[^<]*<a/.test(screen), 'no nested interactive controls');
  // Buttons that act are real buttons; navigation uses links (LinkButton) — no JS-only anchors.
  assert.ok((screen.match(/<Button type="button"/g) ?? []).length === 2, 'exactly two action buttons (retry, reload)');
  // Responsive: constrained width + responsive padding/typography.
  assert.ok(screen.includes('max-w-lg') && screen.includes('sm:p-8') && screen.includes('sm:text-2xl'));
  assert.ok(screen.includes('bg-ink-950') && screen.includes('bg-ink-800'), 'branded dark scheme');
  assert.ok(screen.includes('BRAND.short') && screen.includes('BRAND.name'), 'brand mark and name');
  assert.equal(BRAND.supportEmail, 'support@veltrixeye.com');
});

test('the error screen is dependency-light: no auth context, API client, app shell or router hooks', () => {
  const body = code(src(SCREEN));
  for (const forbidden of ['auth-context', '@/lib/api', 'app-shell', 'useRouter', 'usePathname', 'useAuth', 'fetch(']) {
    assert.ok(!body.includes(forbidden), `${SCREEN} must not depend on ${forbidden}`);
  }
  assert.ok(body.includes("from '@/components/ui'") && body.includes("from '@/lib/brand'"), 'only the UI primitives and the brand constants');
});
