/**
 * B3-2 — public website, pricing, help centre and customer support.
 *
 * What these tests pin:
 *  1. every new route exists, is a client route (route boundary) and has a
 *     server layout that supplies title + description (or generates them);
 *  2. the public surface is static: no API client, no session read, no
 *     `RequireAuth`, no external script/CDN/tracker, no external URL at all;
 *  3. landing facts mirror their sources of truth — the canonical timeframes
 *     and the 19 condition labels come from `@veltrixeye/contracts`;
 *  4. pricing is derived, not typed: plan prices equal the frozen commercial
 *     catalogue, the README quotes the same prices, the enforced limit matrix
 *     mirrors `packages/core/src/billing/entitlements.ts` (parsed from its
 *     source — the web app must not import the server package) and the
 *     checkout mode equals the README's "sandbox only";
 *  5. help content is well formed — unique slugs, known sections, every link
 *     resolves to an existing route, every guide renders, unknown slugs raise
 *     the not-found boundary, the search helper is deterministic;
 *  6. the support page offers exactly the configured mailbox and no invented
 *     channel or response-time promise;
 *  7. copy never promises profits: "guarantee" appears only in negations.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  BILLING_CHECKOUT_SELLABLE_PLANS,
  COMMERCIAL_PLAN_CATALOGUE,
  CONDITION_TYPE_REGISTRY,
  TIMEFRAMES,
  type CommercialPlanId,
} from '@veltrixeye/contracts';

import { BRAND } from '../lib/brand';
import { LEGAL_NAV, RISK_DISCLAIMERS } from '../lib/legal-copy';
import {
  AUDIENCE_SECTION,
  CONDITION_TYPES,
  FEATURES,
  FEATURE_HEADLINE,
  FINAL_CTA,
  HERO,
  HOW_IT_WORKS,
  HOW_IT_WORKS_HEADLINE,
  LANDING_FAQ,
  MARKETS_SECTION,
  PLANS_TEASER,
  RULES_HEADLINE,
  SAFETY_SECTION,
  TIMEFRAMES_SECTION,
} from '../lib/site-content';
import { BILLING_STATUS, INTERNAL_PLAN_FOR_COMMERCIAL, PLAN_LIMITS, PUBLIC_PLANS, type InternalPlan } from '../lib/pricing-content';
import {
  HELP_ARTICLES,
  HELP_FAQ,
  HELP_SECTIONS,
  articleBySlug,
  articlesInSection,
  type HelpArticle,
} from '../lib/help-content';
import { LandingView } from '../components/landing';
import { PricingView } from '../components/pricing';
import { HelpArticleView, HelpHubView, searchArticles } from '../components/help';
import { SupportView } from '../components/support';
import { PublicFooter, PUBLIC_NAV } from '../components/public-footer';
import { PublicPage } from '../components/public-page';
import { AuthProvider } from '../components/auth-context';
import { PublicHeader } from '../components/public-header';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const webRoot = fileURLToPath(new URL('../', import.meta.url));
const src = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
/** Source with comments stripped — assertions pin CODE, not documentation. */
const code = (rel: string) =>
  src(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
const render = (element: React.ReactElement) => renderToStaticMarkup(element);

/* ------------------------------------------------------------------ */
/* 1. Routes and metadata                                              */
/* ------------------------------------------------------------------ */

const ROUTES = ['(home)/page', 'pricing/page', 'support/page', 'help/page', 'help/[slug]/page'] as const;
const LAYOUTS = ['pricing/layout', 'support/layout', 'help/layout', 'help/[slug]/layout'] as const;
const PUBLIC_FILES = [
  ...ROUTES.map((route) => `../app/${route}.tsx`),
  ...LAYOUTS.map((layout) => `../app/${layout}.tsx`),
  '../components/public-page.tsx',
  '../components/public-header.tsx',
  '../components/public-footer.tsx',
  '../components/landing.tsx',
  '../components/pricing.tsx',
  '../components/help.tsx',
  '../components/support.tsx',
  '../lib/site-content.ts',
  '../lib/pricing-content.ts',
  '../lib/help-content.ts',
] as const;

test('every public route and its metadata layout exist', () => {
  for (const rel of PUBLIC_FILES) assert.ok(existsSync(new URL(rel, import.meta.url)), `${rel} exists`);
});

test('every public route file is a client route (framework cache boundary) and delegates to a view', () => {
  for (const route of ROUTES) {
    const source = src(`../app/${route}.tsx`);
    assert.match(source, /^['"]use client['"];?\s/, `${route} starts with 'use client'`);
    assert.doesNotMatch(source, /export\s+const\s+(revalidate|dynamic)\s*=/, `${route} does not opt into ISR/force-static`);
    assert.ok(!/\bapi\./.test(code(`../app/${route}.tsx`)), `${route} calls no API`);
  }
  assert.match(src('../app/(home)/page.tsx'), /<PublicPage>\s*<LandingView \/>\s*<\/PublicPage>/, 'the landing composes the shared chrome around the landing view');
  // B3-4 Stage B: the landing's canonical lives in the route-group layout (a client page cannot export
  // metadata). It must stay a server pass-through — the page renders the chrome itself.
  const homeLayout = src('../app/(home)/layout.tsx');
  assert.ok(homeLayout.includes('<>{children}</>'), 'the (home) layout is a pass-through — the page renders PublicPage');
  assert.doesNotMatch(homeLayout, /^['"]use client['"]/m, 'the (home) layout stays a server component');
  assert.ok(!homeLayout.includes('<PublicPage>'), 'the (home) layout renders no second header/footer');
  assert.match(src('../app/pricing/page.tsx'), /<PricingView \/>/);
  assert.match(src('../app/support/page.tsx'), /<SupportView \/>/);
  assert.match(src('../app/help/page.tsx'), /<HelpHubView \/>/);
  assert.match(src('../app/help/[slug]/page.tsx'), /<HelpArticleView slug=\{slug\} \/>/);
});

test('every public section layout supplies title + description and renders the shared chrome', () => {
  for (const layout of LAYOUTS) {
    const source = src(`../app/${layout}.tsx`);
    if (layout === 'help/[slug]/layout') {
      // Nested under app/help/layout.tsx, which owns the chrome: the article layout must not render a second header/footer.
      assert.ok(source.includes('<>{children}</>'), `${layout} nests inside the help chrome`);
      assert.ok(src('../app/help/layout.tsx').includes('<PublicPage>'), 'the parent help layout renders PublicPage');
    } else {
      assert.ok(source.includes('<PublicPage>'), `${layout} renders PublicPage`);
    }
    assert.ok(/export\s+(const\s+metadata|async\s+function\s+generateMetadata)/.test(source), `${layout} exports metadata or generateMetadata`);
    assert.doesNotMatch(source, /^['"]use client['"]/m, `${layout} stays a server component`);
    assert.ok(!/\bapi\./.test(code(`../app/${layout}.tsx`)), `${layout} calls no API`);
  }
  // The landing is a client route, so its title comes from the root layout default.
  const root = src('../app/layout.tsx');
  assert.ok(root.includes('default: `${BRAND.name} — ${BRAND.tagline}`'), 'root default title carries the brand and the positioning line');
  assert.ok(root.includes('template: `%s · ${BRAND.name}`'), 'section titles are suffixed with the brand');
  const hub = src('../app/help/layout.tsx');
  assert.ok(hub.includes("title: 'Help centre'") && hub.includes('description:'), 'help hub metadata');
  const pricing = src('../app/pricing/layout.tsx');
  assert.ok(pricing.includes("title: 'Plans & pricing'") && pricing.includes('description:'), 'pricing metadata');
  const support = src('../app/support/layout.tsx');
  assert.ok(support.includes("title: 'Support'") && support.includes('description:'), 'support metadata');
  // Per-guide metadata comes from the article itself; every published slug is prerendered and
  // unknown slugs are rejected by the layout before the route file renders.
  const articleLayout = src('../app/help/[slug]/layout.tsx');
  assert.ok(articleLayout.includes('export function generateStaticParams()'), 'guides are prerendered');
  assert.ok(articleLayout.includes('article.title') && articleLayout.includes('article.summary'), 'title and description derive from the article');
  assert.ok(articleLayout.includes('notFound()'), 'unknown slugs raise the not-found boundary');
});

/* ------------------------------------------------------------------ */
/* 2. Public surface is static and self-contained                      */
/* ------------------------------------------------------------------ */

test('the public surface reads no session-bearing API and gates nothing', () => {
  for (const rel of PUBLIC_FILES) {
    const source = code(rel);
    assert.ok(!/from\s+['"]@\/lib\/api['"]/.test(source), `${rel} does not import the API client`);
    assert.ok(!/\bfetch\(/.test(source), `${rel} performs no fetch`);
    assert.ok(!source.includes('RequireAuth'), `${rel} gates nothing`);
  }
  // The header is the one client island that reads the auth context — for its call to action only.
  const header = code('../components/public-header.tsx');
  assert.ok(header.includes('useAuth()'), 'header reads the auth context');
  assert.ok(header.includes('href="/dashboard"'), 'signed-in call to action goes to the dashboard');
  assert.ok(header.includes('href="/login"') && header.includes('href="/register"'), 'signed-out calls to action exist');
  assert.ok(!header.includes('router.'), 'the header never redirects — public pages stay public for signed-in visitors');
});

test('the header renders statically with the public navigation and no signed-in call to action', () => {
  const html = render(React.createElement(SignedOutHeader));
  for (const item of PUBLIC_NAV) assert.ok(html.includes(`href="${item.href}"`), `header links ${item.href}`);
  // Before the session is known the call-to-action slot is a neutral placeholder: no wrong button flashes for
  // either audience. The hero carries the signed-out calls to action in the static HTML (asserted below).
  assert.ok(html.includes('aria-hidden="true"'), 'the call-to-action placeholder is hidden from assistive technology');
  assert.ok(!html.includes('Open dashboard'), 'no signed-in call to action before the session is known');
  assert.ok(html.includes('<nav aria-label="Site"') && html.includes('<nav aria-label="Mobile"'), 'navigation landmarks');
  assert.ok(html.includes('<details'), 'the mobile menu is a native disclosure');
});

test('no external script, CDN, tracker or external URL is introduced anywhere in the public surface', () => {
  for (const rel of PUBLIC_FILES) {
    const source = code(rel);
    for (const tracker of ['googletagmanager', 'google-analytics', 'gtag(', 'doubleclick', 'connect.facebook', 'cdn.', '<script src=', 'https://', 'http://']) {
      assert.ok(!source.includes(tracker), `${rel} contains no tracker/CDN/external URL (${tracker})`);
    }
  }
  for (const rel of ['../components/public-footer.tsx', '../components/public-header.tsx', '../components/landing.tsx', '../components/pricing.tsx', '../components/help.tsx', '../components/support.tsx', '../components/public-page.tsx']) {
    const html = render(React.createElement(viewFor(rel)));
    assert.ok(!/href="https?:\/\//.test(html), `${rel} renders only same-origin links`);
  }
});

/** Renders a view by module path for the link check above (views with required props are covered elsewhere). */
function viewFor(rel: string): React.ComponentType {
  switch (rel) {
    case '../components/public-footer.tsx':
      return PublicFooter;
    case '../components/public-header.tsx':
      return SignedOutHeader;
    case '../components/public-page.tsx':
      return SignedOutChrome;
    case '../components/landing.tsx':
      return LandingView;
    case '../components/pricing.tsx':
      return PricingView;
    case '../components/help.tsx':
      return HelpHubView;
    case '../components/support.tsx':
      return SupportView;
    default:
      throw new Error(rel);
  }
}

function SignedOutHeader() {
  return React.createElement(AuthProvider, { children: React.createElement(PublicHeader) });
}

/* ------------------------------------------------------------------ */
/* 3. Landing facts mirror their sources of truth                      */
/* ------------------------------------------------------------------ */

test('the landing lists exactly the canonical timeframes and the three role labels from contracts', () => {
  assert.deepEqual([...TIMEFRAMES_SECTION.timeframes], [...TIMEFRAMES]);
  assert.deepEqual(
    TIMEFRAMES_SECTION.roles.map((role) => role.label),
    ['Higher-timeframe bias', 'Setup timeframe', 'Entry timeframe'],
  );
  const html = render(React.createElement(LandingView));
  for (const tf of TIMEFRAMES) assert.ok(html.includes(`>${tf}</li>`), `landing shows timeframe ${tf}`);
});

test('the landing names the 19 condition types of the registry — no more, no fewer', () => {
  const registryLabels = Object.values(CONDITION_TYPE_REGISTRY).map((definition) => definition.label).sort();
  assert.equal(registryLabels.length, 19);
  assert.equal(CONDITION_TYPES.length, 19);
  assert.equal(new Set(CONDITION_TYPES).size, 19, 'condition types are unique');
  assert.deepEqual([...CONDITION_TYPES].sort(), registryLabels);
});

test('the landing renders every section, the pinned risk sentences and working calls to action', () => {
  const html = render(React.createElement(LandingView));
  for (const text of [HERO.title, FEATURE_HEADLINE.title, HOW_IT_WORKS_HEADLINE.title, RULES_HEADLINE.title, TIMEFRAMES_SECTION.title, MARKETS_SECTION.title, SAFETY_SECTION.title, AUDIENCE_SECTION.title, PLANS_TEASER.title, FINAL_CTA.title]) {
    const escaped = text.replace(/&/g, '&amp;');
    assert.ok(html.includes(text) || html.includes(escaped), `landing renders "${text}"`);
  }
  assert.equal(FEATURES.length, 6);
  assert.equal(HOW_IT_WORKS.length, 5);
  for (const feature of FEATURES) assert.ok(html.includes(feature.title), `feature ${feature.title}`);
  for (const step of HOW_IT_WORKS) assert.ok(html.includes(step.title), `step ${step.title}`);
  for (const item of LANDING_FAQ) assert.ok(html.includes(item.q), `faq ${item.q}`);
  for (const line of RISK_DISCLAIMERS) assert.ok(html.includes(line), `landing carries "${line}"`);
  assert.ok(html.includes('href="/legal/risk"'), 'links the full risk disclosure');
  assert.equal(HERO.primaryCta.href, '/register');
  assert.equal(HERO.secondaryCta.href, '/login');
  assert.equal(HERO.signedInCta.href, '/dashboard');
  for (const cta of [HERO.primaryCta.href, HERO.secondaryCta.href, PLANS_TEASER.cta.href, FINAL_CTA.primary.href, FINAL_CTA.secondary.href, FINAL_CTA.help.href]) {
    assert.ok(html.includes(`href="${cta}"`), `landing links ${cta}`);
  }
  // `signedInCta` is rendered by the header once the session is known, never into the static page.
  assert.ok(!html.includes(`href="${HERO.signedInCta.href}"`), 'the static landing does not point at the dashboard');
  assert.ok(html.includes('id="hero-title"') && html.includes('<h1'), 'one h1');
  assert.equal(html.split('<h1').length - 1, 1, 'exactly one h1');
  assert.ok(html.includes('Paper') && html.includes('no orders'), 'the hero states the paper-only boundary');
  assert.ok(html.includes('Not built for'), 'the audience section states who it is not for');
  for (const stat of SAFETY_SECTION.items) assert.ok(html.includes(stat.value), `safety ceiling ${stat.label} ${stat.value}`);
});

/* ------------------------------------------------------------------ */
/* 4. Pricing is derived from the catalogue, README and entitlements    */
/* ------------------------------------------------------------------ */

test('public plan prices equal the frozen commercial catalogue; Starter is shown but not sellable', () => {
  assert.deepEqual(
    PUBLIC_PLANS.map((plan) => plan.id),
    ['free', ...COMMERCIAL_PLAN_CATALOGUE.map((plan) => plan.id)],
  );
  for (const entry of COMMERCIAL_PLAN_CATALOGUE) {
    const plan = PUBLIC_PLANS.find((candidate) => candidate.id === entry.id)!;
    assert.equal(plan.name, entry.name);
    assert.equal(plan.monthly, entry.pricing.monthly.display);
    assert.equal(plan.annual, entry.pricing.annual.display);
    assert.equal(plan.sellable, (BILLING_CHECKOUT_SELLABLE_PLANS as readonly CommercialPlanId[]).includes(entry.id));
    assert.equal(plan.strategyAllowance, entry.activeStrategies.display);
    assert.equal(plan.marketCoverage, entry.markets.display);
    const internal = INTERNAL_PLAN_FOR_COMMERCIAL[entry.id];
    assert.equal(plan.internalPlan, internal ?? 'free');
    assert.deepEqual(plan.limits, PLAN_LIMITS[internal ?? 'free']);
    if (plan.sellable) assert.deepEqual(plan.cta, { href: '/settings', label: 'Subscribe in Settings' }, 'checkout happens in Settings only');
    else assert.equal(plan.cta, null, `${entry.id} has no checkout call to action`);
  }
  assert.equal(PUBLIC_PLANS[0].id, 'free');
  assert.equal(PUBLIC_PLANS[0].monthly, null);
  assert.deepEqual(PUBLIC_PLANS[0].limits, PLAN_LIMITS.free);
  assert.deepEqual(PUBLIC_PLANS[0].cta, { href: '/register', label: 'Create a free account' });
  const starter = PUBLIC_PLANS.find((plan) => plan.id === 'starter')!;
  assert.equal(starter.sellable, false, 'Starter is a catalogue concept only');
});

test('the README quotes the same prices the catalogue sells (independent human-readable source)', () => {
  const readme = readFileSync(`${repoRoot}README.md`, 'utf8');
  for (const entry of COMMERCIAL_PLAN_CATALOGUE) {
    const monthly = entry.pricing.monthly.display.replace('$', '\\$');
    const annual = entry.pricing.annual.display.replace('$', '\\$');
    assert.ok(new RegExp(`${entry.name}[^.]*${monthly}/mo`).test(readme), `README quotes ${entry.name} ${entry.pricing.monthly.display}/mo`);
    assert.ok(new RegExp(`${annual}/yr`).test(readme), `README quotes ${entry.name} ${entry.pricing.annual.display}/yr`);
  }
});

interface ParsedTier {
  maxStrategies: number | null;
  maxBacktestsPerMonth: number;
  maxAlertsPerMonth: number;
  maxSavedSetups: number;
  canAccessScanner: boolean;
  canAccessAdvancedStrategies: boolean;
  canAccessAdvancedAlerts: boolean;
  canAccessAutomation: boolean;
}

/** Parses `X_ENTITLEMENTS: Entitlements = { key: value, … };` blocks out of the server source. */
function parseEntitlements(source: string): Record<string, ParsedTier> {
  const tiers: Record<string, ParsedTier> = {};
  const block = /const\s+([A-Z_]+)_ENTITLEMENTS[^=]*=\s*\{([\s\S]*?)\};/g;
  for (const match of source.matchAll(block)) {
    const tier: Record<string, unknown> = {};
    for (const line of match[2].split('\n')) {
      const field = /^\s*([a-zA-Z]+):\s*(null|true|false|\d+),/.exec(line);
      if (field) {
        const raw = field[2];
        tier[field[1]] = raw === 'null' ? null : raw === 'true' ? true : raw === 'false' ? false : Number(raw);
      }
    }
    tiers[match[1].toLowerCase()] = tier as unknown as ParsedTier;
  }
  return tiers;
}

test('PLAN_LIMITS mirrors the enforced entitlement matrix in packages/core (parsed from source)', () => {
  const core = readFileSync(`${repoRoot}packages/core/src/billing/entitlements.ts`, 'utf8');
  const tiers = parseEntitlements(core);
  assert.deepEqual(Object.keys(tiers).sort(), ['free', 'premium', 'pro'], 'all three enforced tiers were parsed');
  for (const plan of Object.keys(PLAN_LIMITS) as InternalPlan[]) {
    assert.deepEqual(PLAN_LIMITS[plan], tiers[plan], `web mirror of ${plan} equals the server matrix`);
  }
  for (const plan of Object.values(PLAN_LIMITS)) {
    assert.equal(plan.canAccessAutomation, false, 'no plan grants automation');
  }
});

test('the billing status matches the README: sandbox checkout, USD prices, GHS payment, Paystack, the configured mailbox', () => {
  const readme = readFileSync(`${repoRoot}README.md`, 'utf8');
  assert.equal(BILLING_STATUS.mode, 'sandbox');
  assert.match(readme, /\*\*Billing — sandbox only/, 'README still says sandbox only');
  assert.equal(BILLING_STATUS.commercialCurrency, 'USD');
  assert.equal(BILLING_STATUS.paymentCurrency, 'GHS');
  assert.equal(BILLING_STATUS.provider, 'Paystack');
  assert.equal(BILLING_STATUS.supportEmail, BRAND.supportEmail);
  assert.match(readme, /billed through \*\*Paystack\*\*/, 'README names Paystack');
});

test('the pricing view renders prices, limits, the sandbox notice, the Starter disposition and the billing terms', () => {
  const html = render(React.createElement(PricingView));
  for (const entry of COMMERCIAL_PLAN_CATALOGUE) {
    assert.ok(html.includes(entry.pricing.monthly.display), `${entry.name} monthly price`);
    assert.ok(html.includes(entry.pricing.annual.display), `${entry.name} annual price`);
  }
  assert.ok(html.includes('Not available yet'), 'Starter is marked not available');
  assert.ok(html.includes('sandbox'), 'sandbox notice');
  assert.ok(html.includes('GHS'), 'GHS payment disclosure');
  assert.ok(html.includes('Paystack'), 'provider named');
  assert.ok(html.includes('5,000') && html.includes('10,000') && html.includes('1,000'), 'enforced allowances rendered with separators');
  assert.ok(html.includes('Unlimited'), 'Elite strategy allowance');
  assert.ok(html.includes('Never'), 'automated/live trading row says never for every plan');
  assert.ok(html.includes('activation'), 'operator activation explained');
  assert.ok(html.includes('cancellation'), 'non-immediate self-service cancellation stated');
  for (const forbidden of ['discount', 'early-bird', 'money-back', 'refund guarantee', 'cancel anytime', 'per-user', 'seat']) {
    assert.ok(!html.toLowerCase().includes(forbidden.toLowerCase()), `no invented commercial claim: ${forbidden}`);
  }
  assert.ok(html.includes(RISK_DISCLAIMERS[0]) || html.includes('does not provide investment advice'), 'no-advice statement');
  assert.ok(html.includes('<caption'), 'the comparison table has a caption');
  assert.ok(html.includes('scope="col"') && html.includes('scope="row"'), 'table headers are scoped');
  assert.ok(html.includes('href="/settings"') && html.includes('href="/register"'), 'calls to action');
  assert.ok(html.includes('href="/help/plans-and-limits"'), 'links the plans guide');
});

test('the plan teaser on the landing only advertises the free tier, Pro and Elite', () => {
  const html = render(React.createElement(LandingView));
  assert.ok(html.includes('href="/pricing"'));
  assert.ok(html.includes('$39') && html.includes('$99') && !html.includes('$15'), 'Starter price is not advertised on the landing');
});

/* ------------------------------------------------------------------ */
/* 5. Help centre content is well formed and fully renders             */
/* ------------------------------------------------------------------ */

function appRoutes(): string[] {
  const appDir = `${webRoot}app`;
  const routes: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir)) {
      const full = `${dir}/${entry}`;
      if (statSync(full).isDirectory()) {
        if (entry.startsWith('[')) continue; // dynamic segments are matched by prefix below
        walk(full, `${prefix}/${entry.replace(/^\(.*\)$/, '')}`.replace(/\/$/, ''));
      } else if (entry === 'page.tsx') {
        routes.push(prefix === '' ? '/' : prefix);
      }
    }
  };
  walk(appDir, '');
  return routes;
}

function resolves(href: string, routes: string[]): boolean {
  if (href.startsWith('/help/')) return Boolean(articleBySlug(href.slice('/help/'.length)));
  return routes.includes(href);
}

test('help slugs are unique, sections known, and every guide belongs to a declared section', () => {
  const slugs = HELP_ARTICLES.map((article) => article.slug);
  assert.equal(new Set(slugs).size, slugs.length, 'slugs unique');
  assert.ok(slugs.length >= 20, 'the help centre is substantial');
  for (const slug of slugs) assert.match(slug, /^[a-z0-9]+(-[a-z0-9]+)*$/, `slug ${slug} is URL-safe`);
  const sectionIds = new Set(HELP_SECTIONS.map((section) => section.id));
  for (const article of HELP_ARTICLES) {
    assert.ok(sectionIds.has(article.section), `${article.slug} → known section ${article.section}`);
    assert.ok(article.title.length > 3 && article.summary.length > 20, `${article.slug} has a title and summary`);
    assert.ok(article.blocks.length >= 2, `${article.slug} has content`);
    assert.equal(articleBySlug(article.slug), article);
    assert.ok(articlesInSection(article.section).includes(article));
  }
  for (const section of HELP_SECTIONS) assert.ok(articlesInSection(section.id).length > 0, `section ${section.id} has guides`);
  for (const item of HELP_FAQ) assert.ok(item.href && item.q && item.a, 'faq entries complete');
});

test('every link in the help centre, landing, pricing and footer resolves to an existing route or a published guide', () => {
  const routes = appRoutes();
  for (const expected of ['/', '/register', '/login', '/forgot-password', '/dashboard', '/settings', '/scanner', '/strategies', '/strategies/new', '/workbench', '/alerts', '/trading', '/markets', '/backtests/new', '/pricing', '/help', '/support', '/legal/risk']) {
    assert.ok(routes.includes(expected), `route ${expected} exists in apps/web/app`);
  }
  const hrefs: string[] = [];
  for (const article of HELP_ARTICLES) {
    for (const block of article.blocks) if (block.type === 'links') for (const link of block.items) hrefs.push(link.href);
  }
  for (const item of HELP_FAQ) hrefs.push(item.href);
  hrefs.push(...PUBLIC_NAV.map((item) => item.href), ...LEGAL_NAV.map((item) => item.href));
  hrefs.push(HERO.primaryCta.href, HERO.secondaryCta.href, HERO.signedInCta.href, PLANS_TEASER.cta.href, FINAL_CTA.primary.href, FINAL_CTA.secondary.href, FINAL_CTA.help.href);
  for (const plan of PUBLIC_PLANS) if (plan.cta) hrefs.push(plan.cta.href);
  for (const href of hrefs) {
    assert.ok(href.startsWith('/'), `${href} is same-origin`);
    assert.ok(resolves(href, routes), `${href} resolves to an app route or a published guide`);
  }
  // Literal hrefs used directly in the views (breadcrumb, risk, support, legal).
  for (const rel of ['../components/landing.tsx', '../components/pricing.tsx', '../components/help.tsx', '../components/support.tsx', '../components/public-footer.tsx']) {
    const source = code(rel);
    for (const match of source.matchAll(/href=["'`{`](\/[^"'`}\s]*)/g)) {
      const href = match[1].startsWith('${') ? null : match[1];
      if (href) assert.ok(resolves(href, routes), `${rel}: ${href} resolves`);
    }
  }
});

test('every guide renders with its title, blocks, section navigation and previous/next links', () => {
  const sections = new Set(HELP_SECTIONS.map((section) => section.title));
  for (const article of HELP_ARTICLES as readonly HelpArticle[]) {
    const html = render(React.createElement(HelpArticleView, { slug: article.slug }));
    const escapedTitle = article.title.replace(/&/g, '&amp;');
    assert.ok(html.includes(article.title) || html.includes(escapedTitle), `${article.slug} renders its title`);
    assert.ok(html.includes(`<h1 id="help-${article.slug}"`), `${article.slug} has one labelled h1`);
    assert.ok(html.includes('aria-label="Breadcrumb"') && html.includes('href="/help"'), `${article.slug} breadcrumb`);
    assert.ok(html.includes('aria-label="Guide pagination"'), `${article.slug} previous/next`);
    assert.ok(html.includes(`aria-current="page"`), `${article.slug} marks itself in the section navigation`);
    for (const block of article.blocks) {
      if (block.type === 'h') assert.ok(html.includes(block.text), `${article.slug} heading ${block.text}`);
      if (block.type === 'note') assert.ok(html.includes('role="note"'), `${article.slug} note`);
    }
    for (const section of sections) assert.ok(html.includes(section) || html.includes(section.replace('&', '&amp;')), `${article.slug} section navigation lists ${section}`);
    assert.ok(html.includes(RISK_DISCLAIMERS[0]), `${article.slug} carries the no-advice statement`);
    assert.ok(html.includes('href="/support"'), `${article.slug} links support`);
  }
  assert.ok(HELP_ARTICLES.some((article) => article.blocks.some((block) => block.type === 'note' && block.tone === 'warning')), 'warning notes exist');
});

test('an unknown guide raises the not-found boundary', () => {
  assert.throws(
    () => render(React.createElement(HelpArticleView, { slug: 'no-such-guide' })),
    (error: unknown) => {
      const digest = (error as { digest?: string }).digest;
      return digest === 'NEXT_HTTP_ERROR_FALLBACK;404';
    },
    'notFound() digest',
  );
});

test('the help hub renders every section and guide, the FAQ and the search control', () => {
  const html = render(React.createElement(HelpHubView));
  for (const section of HELP_SECTIONS) {
    assert.ok(html.includes(`id="help-section-${section.id}"`), `section ${section.id}`);
    assert.ok(html.includes(section.title) || html.includes(section.title.replace('&', '&amp;')), `section title ${section.title}`);
  }
  for (const article of HELP_ARTICLES) assert.ok(html.includes(`href="/help/${article.slug}"`), `hub links ${article.slug}`);
  for (const item of HELP_FAQ) assert.ok(html.includes(item.q) && html.includes(`href="${item.href}"`), `faq ${item.q}`);
  assert.ok(html.includes('type="search"') && html.includes('for="help-search"'), 'labelled search control');
  assert.ok(html.includes('aria-live="polite"'), 'result count is announced');
  assert.ok(html.includes('href="/support"') && html.includes('href="/pricing"'), 'hub links support and pricing');
  assert.equal((html.split('<h1').length - 1), 1, 'one h1');
});

test('the search helper is deterministic and matches title, summary, keywords and section', () => {
  assert.deepEqual(searchArticles(''), [...HELP_ARTICLES]);
  assert.ok(searchArticles('zzzqqqxx').length === 0, 'no match for gibberish');
  const password = searchArticles('password');
  assert.ok(password.length > 0 && password.length < HELP_ARTICLES.length);
  for (const article of password) {
    const haystack = `${article.title} ${article.summary} ${article.keywords ?? ''}`.toLowerCase();
    assert.ok(haystack.includes('password'), `${article.slug} matches "password"`);
  }
  const ghs = searchArticles('GHS');
  assert.ok(ghs.length > 0 && ghs.every((article) => article.section === 'billing' || /ghs/i.test(`${article.title} ${article.summary} ${article.keywords ?? ''}`)), 'GHS finds billing guides');
  assert.ok(searchArticles('webhook secret').every((article) => /webhook/i.test(`${article.title} ${article.summary} ${article.keywords ?? ''}`)), 'multi-term search requires every term');
  assert.equal(searchArticles('webhook secret').length, searchArticles('secret webhook').length, 'term order does not matter');
});

test('help copy describes the real product: registration, password rules, scanner outcomes, webhook signing, plan facts', () => {
  const all = JSON.stringify(HELP_ARTICLES);
  for (const fact of [
    '8', // password minimum length context appears with the rule
    'Trigger Scan', // the scanner page label
    'evaluated', // scanner outcome key
    'stale', // scanner outcome key
    'x-veltrixeye-signature', // webhook signing header
    'HTTPS', // webhook endpoint requirement
    'GHS', // payment currency
    'Paystack', // provider
    'sandbox', // checkout mode
    'Not available yet', // Starter disposition
    'minimum quality score', // alert gate
    'closed candles', // evaluation basis
  ]) {
    assert.ok(all.includes(fact), `help content states: ${fact}`);
  }
  const create = articleBySlug('create-an-account')!;
  assert.ok(JSON.stringify(create).includes('optional') || !JSON.stringify(create).includes('required name'), 'registration does not claim the name is required');
  const plans = JSON.stringify(articleBySlug('plans-and-limits'));
  assert.ok(plans.includes('gate nothing') || plans.includes('today'), 'plans guide states what the advanced entitlements gate today');
});

/* ------------------------------------------------------------------ */
/* 6. Support: one configured channel, no invented promises            */
/* ------------------------------------------------------------------ */

test('the support page offers exactly the configured mailbox and no invented channel or promise', () => {
  const html = render(React.createElement(SupportView));
  assert.ok(html.includes(`href="mailto:${BRAND.supportEmail}"`), 'mailto link to the configured mailbox');
  const emails = new Set(html.match(/[a-z0-9.-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) ?? []);
  assert.deepEqual([...emails], [BRAND.supportEmail], 'exactly one e-mail address appears');
  assert.ok(!html.includes('href="tel:') && !/wa\.me|whatsapp|telegram|calendly|intercom|zendesk|crisp/i.test(html), 'no other channel');
  const text = html.replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' '); // markup stripped: Tailwind opacity classes such as ink-800/70 are not prose
  assert.ok(!/\b(\d+\s*(hours?|days?|mins?|minutes?|business days?)\b|\d+\/\d+|24\/7|within \d+)/i.test(text), 'no response-time promise');
  for (const category of ['Account and sign-in', 'Billing and subscriptions', 'Technical problems']) assert.ok(html.includes(category), `category ${category}`);
  assert.ok(html.includes('Never send these by e-mail'), 'never-send list');
  assert.ok(html.includes('password') && html.includes('Card numbers'), 'never-send list covers passwords and cards');
  assert.ok(html.includes('href="/help"') && html.includes('href="/pricing"') && html.includes('href="/forgot-password"'), 'self-service links');
  assert.ok(html.includes(BILLING_STATUS.provider), 'names the payment provider for billing reports');
  assert.equal(html.split('<h1').length - 1, 1, 'one h1');
});

/* ------------------------------------------------------------------ */
/* 7. Shared chrome and copy hygiene                                   */
/* ------------------------------------------------------------------ */

test('the public footer links the product, account and all four legal documents, and the brand docs link points at the help centre', () => {
  const html = render(React.createElement(PublicFooter));
  for (const item of PUBLIC_NAV) assert.ok(html.includes(`href="${item.href}"`), `footer links ${item.href}`);
  for (const item of LEGAL_NAV) assert.ok(html.includes(`href="${item.href}"`), `footer links ${item.href}`);
  for (const href of ['/login', '/register', '/forgot-password', '/']) assert.ok(html.includes(`href="${href}"`), `footer links ${href}`);
  assert.ok(html.includes(BRAND.supportEmail), 'footer carries the support address');
  assert.ok(html.includes(RISK_DISCLAIMERS[0]), 'footer carries the no-advice statement');
  assert.equal(BRAND.links.docs, '/help', 'the brand docs link resolves to the help centre');
});

test('the shared chrome renders header, main landmark and footer around any page', () => {
  const html = render(React.createElement(SignedOutChrome));
  assert.ok(html.includes('Skip to content') && html.includes('href="#main"'), 'skip link');
  assert.ok(html.includes('<main id="main"'), 'main landmark');
  assert.ok(html.includes('<footer'), 'footer');
});

function SignedOutChrome() {
  return React.createElement(AuthProvider, {
    children: React.createElement(PublicPage, { children: React.createElement('p', {}, 'Body') }),
  });
}

test('public views keep informational text at AA contrast (ink-300 or lighter) and expose landmarks, labels and state', () => {
  // `ink-400` on `ink-900` is ≈3.6:1 — below WCAG AA for small text — so the public views use
  // ink-300 (≈6.3:1) for captions, notes and table text. Decorative glyphs are not text.
  for (const rel of ['../components/landing.tsx', '../components/pricing.tsx', '../components/help.tsx', '../components/support.tsx', '../components/public-footer.tsx', '../components/public-header.tsx', '../components/public-page.tsx']) {
    const source = code(rel);
    for (const tag of source.matchAll(/<[a-z]+\b[^>]*>/g)) {
      if (/text-ink-[45]00\b/.test(tag[0])) {
        assert.ok(tag[0].includes('aria-hidden="true"'), `${rel}: sub-AA token only on decorative, hidden glyphs (${tag[0].slice(0, 80)})`);
      }
    }
  }
  const pricing = render(React.createElement(PricingView));
  assert.ok(pricing.includes('<caption class="sr-only">'), 'comparison table caption');
  const hub = render(React.createElement(HelpHubView));
  assert.ok(hub.includes('<label for="help-search" class="sr-only">'), 'search input has a programmatic label');
  assert.ok(hub.includes('<details'), 'FAQ uses native disclosures');
  const landing = render(React.createElement(LandingView));
  assert.ok(landing.includes('<ol'), 'the how-it-works steps are an ordered list');
  assert.ok(landing.includes('<details'), 'the landing FAQ uses native disclosures');
  const support = render(React.createElement(SupportView));
  assert.ok(support.includes('role="note"'), 'the never-send list is a note landmark');
  const footer = render(React.createElement(PublicFooter));
  assert.equal((footer.match(/<nav /g) ?? []).length, 3, 'product, account and the shared legal navigation are the footer landmarks');
});

test('copy never promises profits or guaranteed outcomes, and invents no testimonials or statistics', () => {
  const modules = ['../lib/site-content.ts', '../lib/pricing-content.ts', '../lib/help-content.ts'].map((rel) => src(rel)).join('\n');
  for (const match of modules.matchAll(/guarantee/gi)) {
    const before = modules.slice(Math.max(0, match.index! - 40), match.index!).toLowerCase();
    assert.ok(/not|never|no |without/.test(before), `"guarantee" only appears negated (…${before})`);
  }
  for (const forbidden of ['testimonial', 'our users earn', 'win rate of', 'accuracy of', 'risk-free', 'profit guaranteed', 'guaranteed returns', 'passive income', 'monthly return']) {
    assert.ok(!modules.toLowerCase().includes(forbidden), `no fabricated claim: ${forbidden}`);
  }
});
