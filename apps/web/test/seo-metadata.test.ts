/**
 * Stage B (B3-4 audit P1-7) — public-site SEO: robots.txt, sitemap.xml and
 * canonical / Open Graph metadata.
 *
 * The behaviour lives in the pure module `lib/seo.ts` (imported here directly),
 * the Next route files are thin wrappers (pinned by source), and the metadata
 * exports are pinned by source because `app/layout.tsx` imports CSS and the
 * section layouts render components. The sitemap set is asserted against the
 * SAME sources the pages render from (`HELP_ARTICLES`, `LEGAL_NAV`) so the two
 * cannot drift, and against the set of routes that render `RequireAuth` so a
 * private page can never be advertised by accident.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { BRAND } from '../lib/brand';
import { HELP_ARTICLES } from '../lib/help-content';
import { LEGAL_NAV } from '../lib/legal-copy';
import {
  AUTH_ROUTE_PREFIXES,
  DISALLOWED_PREFIXES,
  HELP_ROUTES,
  LEGAL_ROUTES,
  PRIVATE_ROUTE_PREFIXES,
  PUBLIC_ROUTES,
  PUBLIC_STATIC_ROUTES,
  SITE_URL,
  absoluteUrl,
  buildRobots,
  buildSitemap,
  isNonPublicPath,
  publicSitemapEntries,
} from '../lib/seo';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = (rel: string) => readFileSync(path.join(WEB_ROOT, rel), 'utf8');
/** Source without comments — code only. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const PRODUCTION_ORIGIN = 'https://www.veltrixeye.com';

// ------------------------------------------------------------ site origin

test('the production origin is the single source for every public URL', () => {
  assert.equal(BRAND.siteUrl, PRODUCTION_ORIGIN);
  assert.equal(SITE_URL, PRODUCTION_ORIGIN);
  assert.equal(absoluteUrl('/'), `${PRODUCTION_ORIGIN}/`);
  assert.equal(absoluteUrl('/pricing'), `${PRODUCTION_ORIGIN}/pricing`);
  assert.equal(absoluteUrl('/help/create-an-account'), `${PRODUCTION_ORIGIN}/help/create-an-account`);
  for (const bad of ['pricing', '', 'https://evil.example/', '//evil.example/']) {
    assert.throws(() => absoluteUrl(bad), `absoluteUrl refuses ${JSON.stringify(bad)}`);
  }
});

// ------------------------------------------------------------- sitemap

test('sitemap lists exactly the public routes as production URLs', () => {
  const expected = [...PUBLIC_STATIC_ROUTES, ...HELP_ARTICLES.map((a) => `/help/${a.slug}`), ...LEGAL_NAV.map((n) => n.href)];
  const urls = buildSitemap(new Date('2026-12-06T00:00:00Z')).map((entry) => entry.url);
  assert.deepEqual(urls, expected.map(absoluteUrl), 'every public route — static pages, guides, legal — as absolute production URLs');
  assert.equal(new Set(urls).size, urls.length, 'no duplicates');
  assert.deepEqual(PUBLIC_ROUTES, [...PUBLIC_STATIC_ROUTES, ...HELP_ROUTES, ...LEGAL_ROUTES]);
  assert.ok(HELP_ROUTES.length >= 20, `all published guides are listed (${HELP_ROUTES.length})`);
  assert.deepEqual(LEGAL_ROUTES, ['/legal/terms', '/legal/privacy', '/legal/risk', '/legal/cookies']);
});

test('sitemap entries carry sane change frequency, priority and last-modified', () => {
  const now = new Date('2026-12-06T12:00:00Z');
  const entries = buildSitemap(now);
  assert.ok(entries.length > 0);
  for (const entry of entries) {
    assert.ok(entry.url.startsWith(`${PRODUCTION_ORIGIN}/`), entry.url);
    assert.equal(new Date(entry.lastModified ?? '').getTime(), now.getTime());
    assert.ok(['daily', 'weekly', 'monthly', 'yearly', 'always', 'hourly', 'never'].includes(entry.changeFrequency ?? ''), entry.url);
    assert.ok(typeof entry.priority === 'number' && entry.priority > 0 && entry.priority <= 1, entry.url);
  }
  const paths = publicSitemapEntries().map((e) => e.path);
  assert.equal(paths[0], '/');
  assert.equal(publicSitemapEntries()[0]?.priority, 1, 'home has the highest priority');
  const legalPriorities = publicSitemapEntries().filter((e) => e.path.startsWith('/legal/')).map((e) => e.priority);
  assert.ok(legalPriorities.every((p) => p === 0.3));
});

test('no authenticated, auth-flow or API route is ever advertised in the sitemap', () => {
  const paths = publicSitemapEntries().map((e) => e.path);
  for (const prefix of [...PRIVATE_ROUTE_PREFIXES, ...AUTH_ROUTE_PREFIXES, '/api']) {
    for (const p of paths) assert.ok(!p.startsWith(prefix), `${p} must not be in the sitemap (${prefix})`);
  }
  // The private list is derived from the pages that actually render RequireAuth.
  const appDir = path.join(WEB_ROOT, 'app');
  const privatePages: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === 'page.tsx' && /RequireAuth/.test(readFileSync(full, 'utf8'))) {
        privatePages.push('/' + path.relative(appDir, path.dirname(full)).split(path.sep)[0]!);
      }
    }
  };
  walk(appDir);
  const topLevel = [...new Set(privatePages)].sort();
  assert.deepEqual(topLevel, [...PRIVATE_ROUTE_PREFIXES].sort(), 'PRIVATE_ROUTE_PREFIXES mirrors the pages that render RequireAuth');
});

// --------------------------------------------------------------- robots

test('robots.txt allows the public site, disallows private/auth/API routes and points at the production sitemap', () => {
  const robots = buildRobots();
  assert.equal(robots.host, PRODUCTION_ORIGIN);
  assert.equal(robots.sitemap, `${PRODUCTION_ORIGIN}/sitemap.xml`);
  assert.ok(Array.isArray(robots.rules) && robots.rules.length === 1, 'a single rule set applies to every user agent');
  const [rule] = Array.isArray(robots.rules) ? robots.rules : [robots.rules];
  assert.ok(rule);
  assert.equal(rule.userAgent, '*');
  assert.deepEqual(rule.allow, '/');
  assert.deepEqual(rule.disallow, [...DISALLOWED_PREFIXES]);
  for (const prefix of [...PRIVATE_ROUTE_PREFIXES, ...AUTH_ROUTE_PREFIXES, '/api/']) {
    assert.ok(rule.disallow?.includes(prefix), `disallows ${prefix}`);
  }
  assert.ok(!rule.disallow?.includes('/'), 'never "Disallow: /" (the public site must be crawlable)');
  assert.ok(isNonPublicPath('/dashboard') && isNonPublicPath('/settings/notifications') && isNonPublicPath('/login'));
  assert.ok(isNonPublicPath('/api/health') && isNonPublicPath('/api') && isNonPublicPath('/settings'), 'the API rewrite and private roots are non-public with or without a trailing slash');
  assert.ok(!isNonPublicPath('/dashboardx') && !isNonPublicPath('/login-help'), 'prefixes match whole segments only');
  assert.ok(!isNonPublicPath('/pricing') && !isNonPublicPath('/help') && !isNonPublicPath('/legal/terms') && !isNonPublicPath('/'));
});

test('app/robots.ts and app/sitemap.ts are thin wrappers over lib/seo with no API calls', () => {
  for (const file of ['app/robots.ts', 'app/sitemap.ts']) {
    const body = code(src(file));
    assert.ok(body.includes("from '@/lib/seo'"), `${file} imports the shared module`);
    assert.ok(!/\bapi\./.test(body), `${file} calls no API`);
    assert.ok(!/cookies\(\)|headers\(\)/.test(body), `${file} reads no request state (statically renderable)`);
  }
  assert.match(src('app/robots.ts'), /export default function robots\(\): MetadataRoute\.Robots \{\s*return buildRobots\(\);/);
  assert.match(src('app/sitemap.ts'), /export default function sitemap\(\): MetadataRoute\.Sitemap \{\s*return buildSitemap\(\);/);
});

// ------------------------------------------------------------ metadata

test('root layout: metadataBase and share-card defaults on the production origin — and NO canonical', () => {
  const root = src('app/layout.tsx');
  assert.ok(root.includes('metadataBase: new URL(BRAND.siteUrl)'), 'relative canonicals resolve against BRAND.siteUrl');
  assert.ok(root.includes('openGraph: { type: \'website\', siteName: BRAND.name }'), 'Open Graph defaults');
  assert.ok(root.includes("twitter: { card: 'summary' }"), 'Twitter card');
  // Root metadata is inherited by every route without its own (auth pages, authenticated sections,
  // the 404): a root canonical would make all of them canonical to the home page.
  assert.ok(!/\balternates\b|\bcanonical\b/.test(code(root)), 'the root layout declares no alternates/canonical');
  assert.ok(!/\brobots:/.test(code(root)), 'no explicit root robots (index,follow is the default; an explicit value would conflict with deeper noindex)');
  // Existing pins keep holding.
  assert.ok(root.includes('default: `${BRAND.name} — ${BRAND.tagline}`'));
  assert.ok(root.includes('template: `%s · ${BRAND.name}`'));
  assert.ok(root.includes("description: 'Define your own deterministic trading strategies"), 'meta description present');
  assert.ok(!/http:\/\/(?!www\.veltrixeye\.com)/.test(code(root)), 'no non-production absolute URL in the root metadata');
});

/** Every `canonical:` declaration under app/: file → canonical path (relative to apps/web). */
function declaredCanonicals(): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name)) {
        const rel = path.relative(WEB_ROOT, full).split(path.sep).join('/');
        for (const m of code(readFileSync(full, 'utf8')).matchAll(/canonical:\s*(['"`])([^'"`]*)\1/g)) {
          assert.ok(!(rel in found), `${rel} declares one canonical (found a second: ${m[2]})`);
          found[rel] = m[2]!;
        }
      }
    }
  };
  walk(path.join(WEB_ROOT, 'app'));
  return found;
}

test('exactly the public pages declare a canonical, each to itself, site-relative', () => {
  const expected: Record<string, string> = {
    'app/(home)/layout.tsx': '/', // the landing page: client route → canonical comes from its route-group layout
    'app/pricing/layout.tsx': '/pricing',
    'app/help/layout.tsx': '/help',
    'app/help/[slug]/layout.tsx': '/help/${slug}',
    'app/support/layout.tsx': '/support',
    'app/legal/terms/page.tsx': '/legal/terms',
    'app/legal/privacy/page.tsx': '/legal/privacy',
    'app/legal/risk/page.tsx': '/legal/risk',
    'app/legal/cookies/page.tsx': '/legal/cookies',
  };
  const found = declaredCanonicals();
  assert.deepEqual(Object.keys(found).sort(), Object.keys(expected).sort(), 'the set of files declaring a canonical');
  for (const [file, canonical] of Object.entries(expected)) assert.equal(found[file], canonical, `${file} canonical`);
  for (const [file, canonical] of Object.entries(found)) {
    assert.ok(canonical.startsWith('/') || canonical.startsWith('/help/${'), `${file}: site-relative only (${canonical})`);
  }
  // The landing page is a client route in a route group: the layout is the only server file for `/`.
  assert.match(src('app/(home)/layout.tsx'), /^export const metadata: Metadata = \{ alternates: \{ canonical: '\/' \} \};/m);
});

test('auth pages, authenticated pages, the 404 and the error boundaries declare no canonical and inherit none', () => {
  const found = declaredCanonicals();
  // Nothing outside the public set declares one …
  for (const file of Object.keys(found)) {
    const publicFiles = new Set(['app/(home)/layout.tsx', 'app/pricing/layout.tsx', 'app/help/layout.tsx', 'app/help/[slug]/layout.tsx', 'app/support/layout.tsx', ...['terms', 'privacy', 'risk', 'cookies'].map((k) => `app/legal/${k}/page.tsx`)]);
    assert.ok(publicFiles.has(file), `${file} must not declare a canonical`);
  }
  // … and nothing can inherit one: canonicals are inherited only through layouts; the root layout
  // has none, and no layout outside the public tree declares one.
  const layouts: string[] = [];
  const collectLayouts = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) collectLayouts(full);
      else if (entry.name === 'layout.tsx') layouts.push(path.relative(WEB_ROOT, full).split(path.sep).join('/'));
    }
  };
  collectLayouts(path.join(WEB_ROOT, 'app'));
  layouts.sort();
  for (const layout of layouts) {
    const isPublicLayout = /^(app\/\(home\)|app\/pricing|app\/help|app\/support|app\/legal)\//.test(layout);
    assert.ok(isPublicLayout || !/\balternates\b|\bcanonical\b/.test(code(src(layout))), `${layout} (outside the public tree) declares no canonical`);
  }
  for (const file of ['app/not-found.tsx', 'app/error.tsx', 'app/global-error.tsx', 'app/login/page.tsx', 'app/register/page.tsx', 'app/forgot-password/page.tsx', 'app/reset-password/page.tsx', 'app/verify-email/page.tsx', 'app/dashboard/page.tsx', 'app/settings/page.tsx']) {
    assert.ok(!/\balternates\b|\bcanonical\b/.test(code(src(file))), `${file} declares no canonical`);
  }
  // The route group applies to `/` only: no page other than (home)/page.tsx sits under it.
  assert.deepEqual(readdirSync(path.join(WEB_ROOT, 'app/(home)')).sort(), ['layout.tsx', 'page.tsx']);
});

test('public pages keep their per-page title + description (share cards and SERP snippets)', () => {
  const checks: Array<[string, string]> = [
    ['app/pricing/layout.tsx', "title: 'Plans & pricing'"],
    ['app/help/layout.tsx', "title: 'Help centre'"],
    ['app/support/layout.tsx', "title: 'Support'"],
    ['app/legal/layout.tsx', "title: 'Legal'"],
  ];
  for (const [file, pin] of checks) {
    const body = src(file);
    assert.ok(body.includes(pin), `${file} title`);
    assert.ok(/description:\s*\n?\s*['`]/.test(body), `${file} description`);
  }
  for (const key of ['terms', 'privacy', 'risk', 'cookies']) {
    const body = src(`app/legal/${key}/page.tsx`);
    assert.match(body, /title: '[^']+',/, `legal/${key} title`);
    assert.match(body, /description: '[^']+',/, `legal/${key} description`);
  }
  assert.ok(src('app/help/[slug]/layout.tsx').includes('article.summary'), 'guide descriptions derive from the article');
});
