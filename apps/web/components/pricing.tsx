/**
 * B3-2 — pricing page view (server component: no hooks, no data fetching).
 *
 * Everything shown is derived at render time from `lib/pricing-content.ts`:
 * prices and descriptors come from the frozen commercial catalogue in
 * `@veltrixeye/contracts`, limits from the entitlement mirror, billing terms
 * and status from the documented decisions. No checkout happens here — the
 * calls to action lead to Settings (signed-in checkout) or registration.
 */
import * as React from 'react';
import Link from 'next/link';
import { BILLING_CURRENCY } from '@veltrixeye/contracts';
import { LinkButton } from '@/components/ui';
import { LegalFooter } from '@/components/legal';
import {
  BILLING_STATUS,
  BILLING_TERMS,
  PRICING_FAQ,
  PUBLIC_PLANS,
  type PublicPlan,
  type PublicPlanId,
} from '@/lib/pricing-content';

const SECTION = 'px-4 py-16 sm:px-6 sm:py-20';
const CONTAINER = 'mx-auto max-w-6xl';

function priceLine(plan: PublicPlan) {
  if (!plan.monthly) {
    return (
      <p className="font-mono text-3xl font-semibold text-ink-50">
        Free
        <span className="text-sm font-normal text-ink-400"> · included</span>
      </p>
    );
  }
  return (
    <>
      <p className="font-mono text-3xl font-semibold text-ink-50">
        {plan.monthly}
        <span className="text-sm font-normal text-ink-400"> / month</span>
      </p>
      <p className="mt-1 text-xs text-ink-400">
        or {plan.annual} / year · billed via {BILLING_STATUS.provider}
      </p>
    </>
  );
}

function PlanCard({ plan, highlight = false }: { plan: PublicPlan; highlight?: boolean }) {
  return (
    <div
      className={`flex flex-col rounded-xl border p-6 ${highlight ? 'border-signal-500/50 bg-signal-600/5' : 'border-ink-800 bg-ink-900/70'} ${plan.sellable ? '' : 'opacity-90'}`}
      data-plan={plan.id}
    >
      <div className="flex items-start justify-between gap-3">
        <h3 className="text-lg font-semibold text-ink-50">{plan.name}</h3>
        {!plan.sellable && plan.id !== 'free' && (
          <span className="rounded-md border border-ink-700 bg-ink-800 px-2 py-0.5 text-[11px] font-medium text-ink-300">Not available yet</span>
        )}
      </div>
      <p className="mt-1 text-sm leading-relaxed text-ink-300">{plan.tagline}</p>
      <div className="mt-5">{priceLine(plan)}</div>
      <dl className="mt-5 space-y-2 border-t border-ink-800 pt-4 text-sm">
        <div className="flex justify-between gap-3">
          <dt className="text-ink-400">Strategies</dt>
          <dd className="font-medium text-ink-100">{plan.strategyAllowance}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-ink-400">Backtests / month</dt>
          <dd className="font-medium text-ink-100">{plan.limits.maxBacktestsPerMonth.toLocaleString('en-US')}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-ink-400">Alerts / month</dt>
          <dd className="font-medium text-ink-100">{plan.limits.maxAlertsPerMonth.toLocaleString('en-US')}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-ink-400">Live scanner</dt>
          <dd className="font-medium text-ink-100">{plan.limits.canAccessScanner ? 'Included' : '—'}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-ink-400">Market coverage</dt>
          <dd className="text-right font-medium text-ink-100">{plan.marketCoverage}</dd>
        </div>
      </dl>
      <div className="mt-6 pt-1">
        {plan.cta ? (
          <LinkButton href={plan.cta.href} variant={highlight ? 'primary' : 'secondary'} className="w-full">
            {plan.cta.label}
          </LinkButton>
        ) : (
          <p className="text-center text-xs text-ink-400">Catalogue concept only — not sold in this build.</p>
        )}
      </div>
    </div>
  );
}

type Row = { label: string; values: Record<PublicPlanId, string>; note?: string };

function comparisonRows(): Row[] {
  const by = (id: PublicPlanId): PublicPlan => {
    const plan = PUBLIC_PLANS.find((candidate) => candidate.id === id);
    if (!plan) throw new Error(`public plan "${id}" is not defined`);
    return plan;
  };
  const free = by('free');
  const pro = by('pro');
  const elite = by('elite');
  const yes = (v: boolean) => (v ? 'Included' : '—');
  const strategies = (plan: PublicPlan) => (plan.limits.maxStrategies === null ? 'Unlimited' : String(plan.limits.maxStrategies));
  return [
    { label: 'Price', values: { free: 'Free', starter: 'Not sold', pro: `${pro.monthly} / mo · ${pro.annual} / yr`, elite: `${elite.monthly} / mo · ${elite.annual} / yr` } },
    { label: 'Active strategies', values: { free: strategies(free), starter: '1', pro: strategies(pro), elite: strategies(elite) } },
    { label: 'Backtests per month', values: { free: String(free.limits.maxBacktestsPerMonth), starter: '—', pro: String(pro.limits.maxBacktestsPerMonth), elite: String(elite.limits.maxBacktestsPerMonth) } },
    { label: 'Alerts per month', values: { free: String(free.limits.maxAlertsPerMonth), starter: '—', pro: String(pro.limits.maxAlertsPerMonth), elite: String(elite.limits.maxAlertsPerMonth) } },
    { label: 'Saved setups', values: { free: String(free.limits.maxSavedSetups), starter: '—', pro: String(pro.limits.maxSavedSetups), elite: String(elite.limits.maxSavedSetups) } },
    { label: 'Manual detection, scoring and alerts', values: { free: 'Included', starter: '—', pro: 'Included', elite: 'Included' } },
    { label: 'Live scanner (closed-candle evaluation of published strategies)', values: { free: '—', starter: '—', pro: yes(pro.limits.canAccessScanner), elite: yes(elite.limits.canAccessScanner) } },
    { label: 'Backtesting engine (R-based, explicit pip costs)', values: { free: 'Included', starter: '—', pro: 'Included', elite: 'Included' } },
    { label: 'Alert channels (e-mail; webhook and push where configured)', values: { free: 'Included', starter: '—', pro: 'Included', elite: 'Included' } },
    { label: 'Paper trading and risk controls', values: { free: 'Included', starter: '—', pro: 'Included', elite: 'Included' } },
    { label: '“Advanced strategies” / “advanced alerts” entitlements', values: { free: '—', starter: '—', pro: yes(pro.limits.canAccessAdvancedStrategies), elite: yes(elite.limits.canAccessAdvancedStrategies) }, note: 'Part of the plan definition and reported on your account; today they gate nothing beyond what every plan already has.' },
    { label: 'Market coverage (catalogue)', values: { free: free.marketCoverage, starter: '1 market category', pro: pro.marketCoverage, elite: elite.marketCoverage } },
    { label: 'Data servicing (catalogue descriptor)', values: { free: '—', starter: 'Delayed / limited', pro: 'Real-time', elite: 'Real-time + priority execution*' }, note: '*A commercial descriptor only: it grants no execution capability. Automation, live execution and broker execution remain unavailable on every plan.' },
    { label: 'Automated or live trading', values: { free: 'Never', starter: 'Never', pro: 'Never', elite: 'Never' } },
  ];
}

export function PricingView() {
  const rows = comparisonRows();
  return (
    <>
      <section className={`${SECTION} border-b border-ink-800/70`} aria-labelledby="pricing-title">
        <div className={CONTAINER}>
          <p className="text-xs font-semibold uppercase tracking-[0.18em] text-signal-400">Plans &amp; pricing</p>
          <h1 id="pricing-title" className="mt-4 text-3xl font-semibold tracking-tight text-ink-50 sm:text-4xl">
            Every account starts free. Upgrade for the live scanner and higher allowances.
          </h1>
          <p className="mt-4 max-w-3xl text-base leading-relaxed text-ink-300">
            Prices below come from the same commercial catalogue the application enforces and the Settings page renders from —
            nothing on this page is quoted separately. Prices are in {BILLING_CURRENCY}; payment is taken in {BILLING_STATUS.paymentCurrency} at the rate shown at checkout.
          </p>
          <div role="note" className="mt-8 flex flex-col gap-3 rounded-xl border border-amber-450/40 bg-amber-450/10 p-5 text-sm leading-relaxed text-amber-450 sm:flex-row sm:items-start">
            <span className="font-semibold uppercase tracking-wider">Checkout status</span>
            <span className="text-ink-200">
              Online checkout is in <strong className="text-amber-450">{BILLING_STATUS.provider} sandbox (test mode)</strong> today: you can review the exact
              {' '}{BILLING_STATUS.paymentCurrency} amount and walk through checkout from Settings, but no live payment is taken until live billing is enabled.
              Plan activation is confirmed by the operator after a verified payment.
            </span>
          </div>
        </div>
      </section>

      <section className={SECTION} aria-label="Plans">
        <div className={CONTAINER}>
          <div className="grid gap-6 md:grid-cols-2 xl:grid-cols-4">
            {PUBLIC_PLANS.map((plan) => (
              <PlanCard key={plan.id} plan={plan} highlight={plan.id === 'pro'} />
            ))}
          </div>
          <p className="mt-6 text-xs leading-relaxed text-ink-400">
            Annual prices are the yearly catalogue prices for the same plan. Starter is listed because it exists in the catalogue as a documented concept; it has no
            separate entitlement tier, cannot be purchased, and the free tier already applies the same one-strategy allowance.
          </p>
        </div>
      </section>

      <section className={`${SECTION} border-t border-ink-800/70 bg-ink-900/40`} aria-labelledby="compare-title">
        <div className={CONTAINER}>
          <h2 id="compare-title" className="text-2xl font-semibold tracking-tight text-ink-50 sm:text-3xl">
            Compare plans in detail
          </h2>
          <p className="mt-3 max-w-3xl text-base leading-relaxed text-ink-300">
            What the server enforces today, next to the commercial descriptors of each plan.
          </p>
          <div className="mt-8 overflow-x-auto rounded-xl border border-ink-800">
            <table className="w-full min-w-[720px] border-collapse text-sm">
              <caption className="sr-only">Feature comparison of the free tier, Starter, Pro and Elite</caption>
              <thead>
                <tr className="bg-ink-900 text-left text-ink-300">
                  <th scope="col" className="px-4 py-3 font-medium">Feature</th>
                  <th scope="col" className="px-4 py-3 font-medium">Free</th>
                  <th scope="col" className="px-4 py-3 font-medium">Starter</th>
                  <th scope="col" className="px-4 py-3 font-medium text-signal-400">Pro</th>
                  <th scope="col" className="px-4 py-3 font-medium">Elite</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-800">
                {rows.map((row) => (
                  <tr key={row.label} className="bg-ink-900/60 align-top">
                    <th scope="row" className="px-4 py-3 text-left font-medium text-ink-100">
                      {row.label}
                      {row.note && <span className="mt-1 block text-xs font-normal text-ink-400">{row.note}</span>}
                    </th>
                    <td className="px-4 py-3 text-ink-200">{row.values.free}</td>
                    <td className="px-4 py-3 text-ink-400">{row.values.starter}</td>
                    <td className="px-4 py-3 text-ink-100">{row.values.pro}</td>
                    <td className="px-4 py-3 text-ink-200">{row.values.elite}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <section className={SECTION} aria-labelledby="terms-title">
        <div className={`${CONTAINER} grid gap-10 lg:grid-cols-[0.8fr_1.2fr]`}>
          <div>
            <h2 id="terms-title" className="text-2xl font-semibold tracking-tight text-ink-50 sm:text-3xl">
              Billing terms, plainly
            </h2>
            <p className="mt-3 text-base leading-relaxed text-ink-300">
              How payment, activation and plan changes work in the current build — including what does not exist yet.
            </p>
            <div className="mt-6">
              <LinkButton href="/settings" variant="secondary">
                Open Settings → Subscription
              </LinkButton>
            </div>
          </div>
          <dl className="divide-y divide-ink-800 rounded-xl border border-ink-800 bg-ink-900/70">
            {BILLING_TERMS.map((term) => (
              <div key={term.title} className="p-5">
                <dt className="text-sm font-semibold text-ink-50">{term.title}</dt>
                <dd className="mt-2 text-sm leading-relaxed text-ink-300">{term.body}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      <section className={`${SECTION} border-t border-ink-800/70 bg-ink-900/40`} aria-labelledby="pricing-faq-title">
        <div className={`${CONTAINER} grid gap-10 lg:grid-cols-[0.8fr_1.2fr]`}>
          <div>
            <h2 id="pricing-faq-title" className="text-2xl font-semibold tracking-tight text-ink-50 sm:text-3xl">
              Pricing questions
            </h2>
            <p className="mt-3 text-base leading-relaxed text-ink-300">
              More about plans and limits in the{' '}
              <Link href="/help/plans-and-limits" className="text-signal-400 underline-offset-4 hover:underline">
                help centre
              </Link>
              .
            </p>
          </div>
          <div className="divide-y divide-ink-800 rounded-xl border border-ink-800 bg-ink-900/70">
            {PRICING_FAQ.map((item) => (
              <details key={item.q} className="p-5">
                <summary className="cursor-pointer list-none text-sm font-semibold text-ink-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal-500 [&::-webkit-details-marker]:hidden">
                  {item.q}
                </summary>
                <p className="mt-3 text-sm leading-relaxed text-ink-300">{item.a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>

      <section className={SECTION} aria-label="Get started">
        <div className={`${CONTAINER} text-center`}>
          <h2 className="text-2xl font-semibold tracking-tight text-ink-50">Start on the free tier</h2>
          <p className="mx-auto mt-3 max-w-2xl text-base leading-relaxed text-ink-300">
            One strategy, manual detection, alerts and 100 backtests a month — no payment details needed. Upgrade from Settings when you want the live scanner.
          </p>
          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <LinkButton href="/register" className="px-5 py-2.5 text-base">
              Create a free account
            </LinkButton>
            <LinkButton href="/login" variant="secondary" className="px-5 py-2.5 text-base">
              Sign in
            </LinkButton>
          </div>
          <p className="mt-6 text-xs text-ink-400">
            VeltrixEye provides information and analysis tools only and does not provide investment advice. It never places orders.
          </p>
          <div className="mt-6">
            <LegalFooter />
          </div>
        </div>
      </section>
    </>
  );
}
