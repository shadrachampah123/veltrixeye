/**
 * B3-3 — Settings cleanup & consistency.
 *
 * Pins the invariants the Settings page must keep after the cleanup:
 *   1. informational text on every Settings surface is AA (no `ink-400`/`ink-500`
 *      on visible text, no opacity-faded text);
 *   2. no developer-facing content (brand card, milestone tags, env var names,
 *      lock codes, layout notes, "no payment flow yet") reaches end users;
 *   3. plan names, prices and limits in Settings come from `lib/pricing-content`
 *      — the SAME source as the public pricing page — so the two cannot drift;
 *   4. the mode sentence is shared and never calls a live build a sandbox;
 *   5. a signed-out visitor on /settings is sent to /login?next=/settings and
 *      the sign-in page's destination logic returns them to /settings;
 *   6. a failed sessions read is reported, never shown as "No active sessions";
 *   7. every literal link on the Settings surfaces resolves to a route or guide.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  BILLING_CHECKOUT_SELLABLE_PLANS,
  billingStateDtoSchema,
  type BillingStateDto,
} from '@veltrixeye/contracts';

import { loginRedirectPath, nextParamFromLocation, safeNextPath } from '../components/auth-context';
import { PlanComparison, SubscriptionPanel } from '../components/subscription-panel';
import { BILLING_STATUS, INTERNAL_PLAN_FOR_COMMERCIAL, PUBLIC_PLANS, checkoutModeSentence, commercialPlanName, planLimitRows } from '../lib/pricing-content';
import { articleBySlug } from '../lib/help-content';

const webRoot = fileURLToPath(new URL('../', import.meta.url));
const src = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
/** Source without comments — code and copy only. */
const code = (rel: string) =>
  src(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
const render = (element: React.ReactElement) => renderToStaticMarkup(element);

/** Every file that renders part of the Settings page, plus the shared primitives it uses. */
const SETTINGS_SURFACES = [
  '../app/settings/page.tsx',
  '../components/subscription-panel.tsx',
  '../components/billing-checkout.tsx',
  '../components/billing-portal.tsx',
  '../components/billing-payment-records.tsx',
  '../components/notification-preferences.tsx',
  '../components/notification-center.tsx',
  '../components/watchlist.tsx',
  '../components/account-recovery.tsx',
  '../components/data-requests-panel.tsx',
  '../components/legal-consent.tsx',
  '../components/ui.tsx',
  '../components/app-shell.tsx',
] as const;

const SUBSCRIPTION_ID = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d';
const FREE_ENTITLEMENTS = {
  maxStrategies: 1,
  maxBacktestsPerMonth: 100,
  maxAlertsPerMonth: 1000,
  maxSavedSetups: 1000,
  canAccessScanner: false,
  canAccessAdvancedStrategies: false,
  canAccessAdvancedAlerts: false,
  canAccessAutomation: false,
};

function billingState(plan: 'free' | 'pro' | 'premium'): BillingStateDto {
  return billingStateDtoSchema.parse({
    mode: 'test',
    subscription: { id: SUBSCRIPTION_ID, plan, status: 'active', currentPeriodEnd: null, cancelAtPeriodEnd: false },
    entitlements: plan === 'free' ? FREE_ENTITLEMENTS : { ...FREE_ENTITLEMENTS, maxStrategies: 5, canAccessScanner: true },
    providerStatus: { provider: null, providerState: null, paymentConfirmed: false },
    entitlementGrant: null,
  });
}

function appRoutes(): string[] {
  const appDir = `${webRoot}app`;
  const routes: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir)) {
      const full = `${dir}/${entry}`;
      if (statSync(full).isDirectory()) {
        if (entry.startsWith('[')) continue;
        walk(full, `${prefix}/${entry.replace(/^\(.*\)$/, '')}`.replace(/\/$/, ''));
      } else if (entry === 'page.tsx') {
        routes.push(prefix === '' ? '/' : prefix);
      }
    }
  };
  walk(appDir, '');
  return routes;
}

const resolves = (href: string, routes: string[]) =>
  href.startsWith('/help/') ? Boolean(articleBySlug(href.slice('/help/'.length))) : routes.includes(href);

/* -------------------------------------------------------------------------- */
/* 1. Contrast                                                                */
/* -------------------------------------------------------------------------- */

test('Settings surfaces keep informational text at AA contrast (ink-300 or lighter), sub-AA tokens only on hidden glyphs', () => {
  // `ink-400` on `ink-900` is ≈3.6:1 — below WCAG AA for small text. The shared
  // CardHeader subtitle, Field hint and input placeholders were the main source.
  for (const rel of SETTINGS_SURFACES) {
    const source = src(rel);
    for (const tag of source.matchAll(/<[a-z]+\b[^>]*>/g)) {
      if (/text-ink-[45]00\b/.test(tag[0])) {
        assert.ok(tag[0].includes('aria-hidden="true"'), `${rel}: sub-AA token only on decorative, hidden glyphs (${tag[0].slice(0, 80)})`);
      }
      if (/placeholder:text-ink-[45]00\b/.test(tag[0])) {
        assert.fail(`${rel}: placeholder below AA (${tag[0].slice(0, 80)})`);
      }
    }
    // Opacity-faded text has no defined contrast; Settings uses explicit tokens.
    assert.doesNotMatch(source, /text-(?:xs|sm)\s+opacity-[0-7]0\b/, `${rel}: no opacity-faded text`);
  }
});

/* -------------------------------------------------------------------------- */
/* 2. No developer-facing content                                             */
/* -------------------------------------------------------------------------- */

test('the Settings page shows no developer-facing cards or internal jargon', () => {
  const page = code('../app/settings/page.tsx');
  for (const banned of ['Branding', 'Safety Status', 'Responsive Layout', 'lib/brand.ts', 'next.config', 'w-60', 'M8', 'M9', 'DAILY', 'WEEKLY', 'MAX_DRAWDOWN']) {
    assert.ok(!page.includes(banned), `settings page does not render "${banned}"`);
  }
  for (const rel of SETTINGS_SURFACES) {
    const source = code(rel);
    for (const banned of ['WEBHOOK_SECRET_ENCRYPTION_KEY', '611_231_008', '_claims', 'no payment flow yet', 'Entitlement foundation', 'Automation (M8)', 'M8.7', 'M9.2', 'Billing Step']) {
      assert.ok(!source.includes(banned), `${rel} does not show "${banned}"`);
    }
  }
  // The checkout header no longer appends the internal build stage.
  const checkout = code('../components/billing-checkout.tsx');
  assert.ok(!checkout.includes('BRAND.stage'), 'checkout copy carries no build stage');
});

test('the Settings page is grouped into anchored sections the help centre refers to', () => {
  const page = code('../app/settings/page.tsx');
  for (const id of ['profile', 'notifications', 'subscription', 'privacy', 'watchlist']) {
    assert.ok(page.includes(`id: '${id}'`), `section ${id} is declared`);
  }
  assert.match(page, /aria-label="Settings sections"/, 'the in-page navigation is a labelled landmark');
  // Card titles the help centre quotes by name.
  for (const title of ['Profile', 'Change Password', 'Active Sessions', 'Your data & privacy']) {
    assert.ok(page.includes(`title="${title}"`), `card "${title}" exists`);
  }
});

/* -------------------------------------------------------------------------- */
/* 3. Pricing consistency: Settings reads lib/pricing-content                  */
/* -------------------------------------------------------------------------- */

test('subscription-panel.tsx takes plan names, limits and billing facts from lib/pricing-content, not local literals', () => {
  const source = code('../components/subscription-panel.tsx');
  assert.match(source, /from '@\/lib\/pricing-content'/, 'imports the shared pricing source');
  for (const symbol of ['BILLING_STATUS', 'INTERNAL_PLAN_FOR_COMMERCIAL', 'PLAN_LIMITS', 'commercialPlanName', 'formatLimit', 'planLimitRows', 'checkoutModeSentence']) {
    assert.ok(source.includes(symbol), `uses ${symbol}`);
  }
  assert.doesNotMatch(source, /BILLING_CURRENCY|BILLING_PROVIDER/, 'currency/provider are not read directly from contracts');
  assert.doesNotMatch(source, /'premium'|'elite'|'Elite'/, 'no local plan-name literals');
  assert.doesNotMatch(source, /'\$39'|'\$99'|\b390\b|\b990\b/, 'no local price literals');
});

test('the plan comparison shows exactly the public pricing page’s names, prices and enforced limits for every plan', () => {
  const markup = render(React.createElement(PlanComparison, { currentPlan: 'free', mode: 'test' }));
  const free = PUBLIC_PLANS.find((plan) => plan.id === 'free')!;
  const starter = PUBLIC_PLANS.find((plan) => plan.id === 'starter')!;
  for (const plan of PUBLIC_PLANS) {
    // The comparison lists the commercial catalogue (Starter / Pro / Elite); the
    // free tier is represented by Starter's card, which carries the free limits.
    if (plan.id === 'free') {
      assert.ok(starter.limits.maxStrategies === free.limits.maxStrategies, 'Starter and Free share the one-strategy allowance');
      continue;
    }
    assert.ok(markup.includes(`>${plan.name}</span>`), `${plan.name} is listed with its public name`);
    if (plan.monthly && plan.annual) {
      assert.ok(markup.includes(plan.monthly), `${plan.name} monthly price ${plan.monthly} matches the pricing page`);
      assert.ok(markup.includes(plan.annual), `${plan.name} annual price ${plan.annual} matches the pricing page`);
    }
    for (const row of planLimitRows(plan.limits, plan.strategyAllowance)) {
      assert.ok(markup.includes(`>${row.value}</span>`), `${plan.name}: limit "${row.label}" renders ${row.value} as the pricing page does`);
    }
    // Sellability is the catalogue's, not a local list.
    const sellable = BILLING_CHECKOUT_SELLABLE_PLANS.includes(plan.id as (typeof BILLING_CHECKOUT_SELLABLE_PLANS)[number]);
    assert.equal(plan.sellable, sellable, `${plan.name}: public sellability equals the contracts' sellable list`);
  }
  assert.match(markup, /Not available yet/, 'the non-sellable concept is marked as on the pricing page');
  for (const row of planLimitRows(free.limits, free.strategyAllowance)) {
    assert.ok(markup.includes(`>${row.value}</span>`), `free limits (${row.label} ${row.value}) are shown on the Starter card`);
  }
  // The shared mapping is the contracts constant, not a copy.
  assert.deepEqual(
    { ...INTERNAL_PLAN_FOR_COMMERCIAL },
    { starter: null, pro: 'pro', elite: 'premium' },
  );
});

test('the subscription card names the plan the way the public site does (Free / Pro / Elite), never the internal value', () => {
  const premium = render(React.createElement(SubscriptionPanel, { billing: billingState('premium') }));
  assert.match(premium, /Elite plan/);
  assert.doesNotMatch(premium, /premium plan/i);
  const pro = render(React.createElement(SubscriptionPanel, { billing: billingState('pro') }));
  assert.match(pro, /Pro plan/);
  const free = render(React.createElement(SubscriptionPanel, { billing: billingState('free') }));
  assert.match(free, /Free plan/);
  assert.equal(commercialPlanName('free'), 'Free');
  assert.equal(commercialPlanName('pro'), 'Pro');
  assert.equal(commercialPlanName('premium'), 'Elite');
  // Limits use the shared grouping (5,000), the same as the pricing page.
  assert.match(pro, />5</, 'pro strategy limit');
  assert.match(free, />1,000</, 'free alert limit is grouped');
});

test('the profile badge and the pricing page share one plan-name source', () => {
  const page = code('../app/settings/page.tsx');
  assert.match(page, /commercialPlanName\(user\.plan\)/, 'the Settings badge uses commercialPlanName');
  const shell = code('../components/app-shell.tsx');
  assert.match(shell, /commercialPlanName\(/, 'the sidebar badge uses commercialPlanName');
});

test('billing status facts are read from BILLING_STATUS on every Settings surface that states them', () => {
  for (const rel of ['../components/subscription-panel.tsx', '../components/billing-checkout.tsx']) {
    const source = code(rel);
    assert.match(source, /BILLING_STATUS/, `${rel} reads BILLING_STATUS`);
    assert.doesNotMatch(source, /'Paystack'|'USD'|'GHS'/, `${rel} has no currency/provider literals`);
  }
  assert.equal(BILLING_STATUS.provider, 'Paystack');
  assert.equal(BILLING_STATUS.commercialCurrency, 'USD');
  assert.equal(BILLING_STATUS.paymentCurrency, 'GHS');
});

/* -------------------------------------------------------------------------- */
/* 4. Mode sentence                                                           */
/* -------------------------------------------------------------------------- */

test('the checkout mode sentence is shared and a live build is never called a sandbox', () => {
  const sandbox = checkoutModeSentence('test');
  assert.equal(sandbox.lead, 'Sandbox billing only:');
  assert.equal(sandbox.domain, 'sandbox');
  assert.ok(sandbox.after.includes('(test-mode)'));
  assert.ok(sandbox.tail.length > 40, 'the shared tail states the read-only/activation facts');

  const live = checkoutModeSentence('live');
  assert.equal(live.lead, 'Live billing:');
  assert.equal(live.domain, 'live-mode');
  assert.ok(!live.lead.includes('Sandbox') && !live.after.includes('test-mode'));

  const unknown = checkoutModeSentence(null);
  assert.equal(unknown.lead, 'Billing:');
  assert.equal(unknown.domain, null);
  for (const sentence of [sandbox, live, unknown]) {
    const whole = `${sentence.lead}${sentence.before}${sentence.domain ?? ''}${sentence.after}${sentence.tail}`;
    assert.ok(whole.includes(BILLING_STATUS.provider), 'names the configured provider');
    assert.ok(!/M8|M9|Step \d/.test(whole), 'no internal milestone tags');
  }
  // The Settings page never guesses the mode: it passes the server's or null.
  const page = code('../app/settings/page.tsx');
  assert.match(page, /mode=\{billing\?\.mode \?\? null\}/);
});

/* -------------------------------------------------------------------------- */
/* 5. Signed-out → /login?next=/settings → back to /settings                  */
/* -------------------------------------------------------------------------- */

test('a signed-out visitor to /settings is sent to /login?next=/settings and returns to /settings after signing in', () => {
  // Guard side (RequireAuth → loginRedirectPath).
  assert.equal(loginRedirectPath('/settings'), '/login?next=%2Fsettings');
  assert.equal(loginRedirectPath('/'), '/login', 'the home page is not remembered');
  assert.equal(loginRedirectPath('/login'), '/login', 'the sign-in page is not remembered');
  assert.equal(loginRedirectPath(undefined), '/login');
  assert.equal(loginRedirectPath('/strategies/123?tab=versions'), '/login?next=%2Fstrategies%2F123%3Ftab%3Dversions');
  // Sign-in side (login page → destination()): the remembered path is read back
  // from the URL and accepted only as a same-site absolute path.
  const remembered = nextParamFromLocation('?next=%2Fsettings');
  assert.equal(remembered, '/settings');
  assert.equal(safeNextPath(remembered), '/settings');
  // The round trip is closed by the real sources: RequireAuth uses the helper,
  // the login page uses the same two functions.
  const guard = code('../components/auth-context.tsx');
  assert.match(guard, /router\.replace\(loginRedirectPath\(pathname\)\)/);
  // (Stage A / PR 1: the login page now calls the shared `authDestination`, which is
  // exactly `safeNextPath(nextParamFromLocation(search))` — pinned in auth-redirect.test.ts.)
  assert.match(code('../app/login/page.tsx'), /authDestination\(window\.location\.search\)/);
  assert.match(guard, /export function authDestination\(search: string\): string \{\s*return safeNextPath\(nextParamFromLocation\(search\)\);\s*\}/);
  assert.match(code('../app/settings/page.tsx'), /<RequireAuth>\s*<SettingsContent \/>/, 'Settings is wrapped by RequireAuth');
  // Hostile values still fall back to the dashboard.
  assert.equal(safeNextPath('//evil.example/settings'), '/dashboard');
  assert.equal(safeNextPath('https://evil.example/settings'), '/dashboard');
});

/* -------------------------------------------------------------------------- */
/* 6. Sessions read failure is a state of its own                             */
/* -------------------------------------------------------------------------- */

test('a failed sessions read is reported with a retry, never rendered as "No active sessions"', () => {
  const page = code('../app/settings/page.tsx');
  assert.match(page, /sessionsError/, 'the page tracks a failed read separately');
  assert.match(page, /could not be loaded/, 'the failure is stated');
  assert.match(page, /Try again/, 'a retry is offered');
  assert.doesNotMatch(page, /\.catch\(\(\) => setSessions\(\[\]\)\)/, 'a failure is not turned into an empty list');
  assert.doesNotMatch(page, /deleteSession\([^)]*\)[^\n]*\.catch\(\(\) => \{\}\)/, 'a failed revoke is not swallowed');
});

/* -------------------------------------------------------------------------- */
/* 7. Links                                                                   */
/* -------------------------------------------------------------------------- */

test('every literal link on the Settings surfaces resolves to an app route or a published guide', () => {
  const routes = appRoutes();
  const seen = new Set<string>();
  for (const rel of SETTINGS_SURFACES) {
    const source = code(rel);
    for (const match of source.matchAll(/href[:=]\s*["'`](\/[^"'`\s${}]*)["'`]/g)) {
      const href = match[1];
      if (href.startsWith('#')) continue;
      seen.add(href);
      assert.ok(resolves(href, routes), `${rel}: ${href} resolves`);
    }
  }
  for (const expected of ['/help', '/pricing', '/support', '/help/plans-and-limits', '/help/subscribe-and-pay', '/help/billing-problems', '/help/change-your-password', '/help/change-account-email', '/help/sign-in-and-sessions', '/help/notification-preferences', '/help/markets-and-watchlist']) {
    assert.ok(seen.has(expected), `Settings links to ${expected}`);
  }
});

test('the help centre describes the Settings cards as they are (section names, read-only routing, sign-out location)', () => {
  const help = JSON.stringify(articleBySlug('sign-in-and-sessions'));
  assert.ok(help.includes('Active Sessions') && help.includes('Revoke'), 'sessions guide names the card and its action');
  assert.ok(help.includes('sidebar'), 'sign-out location matches the app shell');
  const notifications = JSON.stringify(articleBySlug('notification-preferences'));
  assert.ok(notifications.includes('Alert delivery'), 'the notification guide names the delivery card');
  assert.ok(notifications.includes('read-only'), 'per-strategy routing is described as read-only');
  const password = JSON.stringify(articleBySlug('change-your-password'));
  assert.ok(password.includes('twice'), 'the password guide describes the confirmation field');
  const page = code('../app/settings/page.tsx');
  assert.match(page, /label="Confirm New Password"/, 'Settings has the confirmation field the guide describes');
});
