/**
 * B3-2 — landing page view (no hooks, no data fetching, no account data).
 *
 * Renders the copy in `lib/site-content.ts`, the plan teaser from the
 * authoritative catalogue (`lib/pricing-content.ts`) and the pinned risk
 * sentences verbatim. Composed by `app/(home)/page.tsx` inside `PublicPage` (header,
 * skip link, footer with the shared legal nav).
 */
import * as React from 'react';
import Link from 'next/link';
import { BILLING_CURRENCY } from '@veltrixeye/contracts';
import { BRAND } from '@/lib/brand';
import { RISK_DISCLAIMERS } from '@/lib/legal-copy';
import { LinkButton } from '@/components/ui';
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
} from '@/lib/site-content';
import { PUBLIC_PLANS, formatLimit } from '@/lib/pricing-content';

const SECTION = 'px-4 py-16 sm:px-6 sm:py-20';
const CONTAINER = 'mx-auto max-w-6xl';

function SectionHeading({ title, subtitle, id }: { title: string; subtitle: string; id?: string }) {
  return (
    <div className="max-w-3xl">
      <h2 id={id} className="text-2xl font-semibold tracking-tight text-ink-50 sm:text-3xl">
        {title}
      </h2>
      <p className="mt-3 text-base leading-relaxed text-ink-300">{subtitle}</p>
    </div>
  );
}

/** Schematic only: labels of the fields a setup carries, no invented numbers. */
function SetupAnatomy() {
  const rows = [
    ['Instrument · direction', 'e.g. long on a forex major'],
    ['Quality score & grade', 'confluence with your own criteria'],
    ['Entry', 'derived on the entry timeframe'],
    ['Stop-loss', 'from your risk model and the candles'],
    ['Targets TP1 · TP2 · TP3', 'in R, or the structural target'],
    ['Reward:risk', 'computed from the levels above'],
    ['Conditions met', 'the rule groups that produced it'],
  ] as const;
  return (
    <div className="rounded-xl border border-ink-700 bg-ink-900/80 p-5 shadow-xl shadow-black/30">
      <div className="flex items-center justify-between border-b border-ink-700 pb-3">
        <span className="text-xs font-semibold uppercase tracking-wider text-ink-300">Anatomy of a setup</span>
        <span className="rounded bg-signal-600/15 px-2 py-0.5 text-[11px] font-medium text-signal-400">explained</span>
      </div>
      <dl className="mt-3 divide-y divide-ink-800 text-sm">
        {rows.map(([label, hint]) => (
          <div key={label} className="flex items-baseline justify-between gap-4 py-2">
            <dt className="font-medium text-ink-100">{label}</dt>
            <dd className="text-right text-xs text-ink-300">{hint}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-3 text-[11px] leading-relaxed text-ink-300">
        Schematic of the fields every setup and alert carries — the real values come from your rules and closed candles.
      </p>
    </div>
  );
}

export function LandingView() {
  const teaserPlans = PUBLIC_PLANS.filter((plan) => plan.id !== 'starter');
  return (
    <>
      {/* Hero */}
      <section className={`relative overflow-hidden ${SECTION}`} aria-labelledby="hero-title">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-[480px] bg-[radial-gradient(60%_60%_at_50%_0%,rgba(16,185,129,0.16),transparent_70%)]"
        />
        <div className={`${CONTAINER} relative grid items-center gap-12 lg:grid-cols-[1.15fr_0.85fr]`}>
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.18em] text-signal-400">{HERO.eyebrow}</p>
            <h1 id="hero-title" className="mt-4 text-4xl font-semibold leading-tight tracking-tight text-ink-50 sm:text-5xl lg:text-[3.4rem]">
              {HERO.title}
            </h1>
            <p className="mt-5 max-w-2xl text-lg leading-relaxed text-ink-300">{HERO.subtitle}</p>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <LinkButton href={HERO.primaryCta.href} className="px-5 py-2.5 text-base">
                {HERO.primaryCta.label}
              </LinkButton>
              <LinkButton href={HERO.secondaryCta.href} variant="secondary" className="px-5 py-2.5 text-base">
                {HERO.secondaryCta.label}
              </LinkButton>
              <Link href="/help" className="px-2 text-sm text-ink-300 underline-offset-4 hover:text-ink-50 hover:underline">
                Read the help centre
              </Link>
            </div>
            <ul className="mt-8 flex flex-wrap gap-x-6 gap-y-2 text-sm text-ink-300" aria-label="Key facts">
              {HERO.trust.map((item) => (
                <li key={item} className="flex items-center gap-2">
                  <span aria-hidden="true" className="text-signal-400">✓</span>
                  {item}
                </li>
              ))}
            </ul>
          </div>
          <SetupAnatomy />
        </div>
      </section>

      {/* What it does */}
      <section className={`${SECTION} border-t border-ink-800/70 bg-ink-900/40`} aria-labelledby="features-title">
        <div className={CONTAINER}>
          <SectionHeading id="features-title" title={FEATURE_HEADLINE.title} subtitle={FEATURE_HEADLINE.subtitle} />
          <div className="mt-12 grid gap-6 md:grid-cols-2 lg:grid-cols-3">
            {FEATURES.map((feature) => (
              <article key={feature.title} className="flex flex-col rounded-xl border border-ink-800 bg-ink-900/70 p-6">
                <span aria-hidden="true" className="flex h-10 w-10 items-center justify-center rounded-lg border border-signal-500/30 bg-signal-600/10 text-lg text-signal-400">
                  {feature.icon}
                </span>
                <h3 className="mt-4 text-lg font-semibold text-ink-50">{feature.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-ink-300">{feature.body}</p>
                <ul className="mt-4 space-y-2 text-sm text-ink-300">
                  {feature.bullets.map((bullet) => (
                    <li key={bullet} className="flex gap-2">
                      <span aria-hidden="true" className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-signal-500" />
                      <span>{bullet}</span>
                    </li>
                  ))}
                </ul>
              </article>
            ))}
          </div>
        </div>
      </section>

      {/* How it works */}
      <section className={SECTION} aria-labelledby="how-title">
        <div className={CONTAINER}>
          <SectionHeading id="how-title" title={HOW_IT_WORKS_HEADLINE.title} subtitle={HOW_IT_WORKS_HEADLINE.subtitle} />
          <ol className="mt-12 grid gap-6 md:grid-cols-5">
            {HOW_IT_WORKS.map((step, index) => (
              <li key={step.title} className="relative rounded-xl border border-ink-800 bg-ink-900/60 p-5">
                <div className="flex items-center gap-3">
                  <span aria-hidden="true" className="flex h-8 w-8 items-center justify-center rounded-full bg-signal-600 font-mono text-sm font-bold text-white">
                    {index + 1}
                  </span>
                  <h3 className="text-base font-semibold text-ink-50">{step.title}</h3>
                </div>
                <p className="mt-3 text-sm leading-relaxed text-ink-300">{step.body}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      {/* Rules / conditions */}
      <section className={`${SECTION} border-t border-ink-800/70 bg-ink-900/40`} aria-labelledby="rules-title">
        <div className={CONTAINER}>
          <SectionHeading id="rules-title" title={RULES_HEADLINE.title} subtitle={RULES_HEADLINE.subtitle} />
          <ul className="mt-8 flex flex-wrap gap-2" aria-label="Condition types">
            {CONDITION_TYPES.map((type) => (
              <li key={type} className="rounded-full border border-ink-700 bg-ink-800 px-3 py-1 text-xs font-medium text-ink-200">
                {type}
              </li>
            ))}
          </ul>
          <div className="mt-10 grid gap-6 md:grid-cols-3">
            {RULES_HEADLINE.rules.map((rule) => (
              <div key={rule.title} className="rounded-xl border border-ink-800 bg-ink-900/70 p-6">
                <h3 className="text-base font-semibold text-ink-50">{rule.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-ink-300">{rule.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Timeframes */}
      <section className={SECTION} aria-labelledby="timeframes-title">
        <div className={CONTAINER}>
          <SectionHeading id="timeframes-title" title={TIMEFRAMES_SECTION.title} subtitle={TIMEFRAMES_SECTION.subtitle} />
          <ul className="mt-8 flex flex-wrap gap-2" aria-label="Supported timeframes" data-testid="timeframes">
            {TIMEFRAMES_SECTION.timeframes.map((tf) => (
              <li key={tf} className="rounded-md border border-signal-500/30 bg-signal-600/10 px-3 py-1.5 font-mono text-sm font-semibold text-signal-400">
                {tf}
              </li>
            ))}
          </ul>
          <div className="mt-10 grid gap-6 md:grid-cols-3">
            {TIMEFRAMES_SECTION.roles.map((role) => (
              <div key={role.label} className="rounded-xl border border-ink-800 bg-ink-900/70 p-6">
                <h3 className="text-base font-semibold text-ink-50">{role.label}</h3>
                <p className="mt-2 text-sm leading-relaxed text-ink-300">{role.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Markets */}
      <section className={`${SECTION} border-t border-ink-800/70 bg-ink-900/40`} aria-labelledby="markets-title">
        <div className={CONTAINER}>
          <SectionHeading id="markets-title" title={MARKETS_SECTION.title} subtitle={MARKETS_SECTION.subtitle} />
          <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            {MARKETS_SECTION.classes.map((item) => (
              <div key={item.label} className="rounded-xl border border-ink-800 bg-ink-900/70 p-5">
                <h3 className="text-sm font-semibold text-ink-50">{item.label}</h3>
                <p className="mt-2 text-sm leading-relaxed text-ink-300">{item.body}</p>
              </div>
            ))}
          </div>
          <p className="mt-6 text-sm leading-relaxed text-ink-300">{MARKETS_SECTION.note}</p>
        </div>
      </section>

      {/* Safety */}
      <section className={SECTION} aria-labelledby="safety-title">
        <div className={CONTAINER}>
          <SectionHeading id="safety-title" title={SAFETY_SECTION.title} subtitle={SAFETY_SECTION.subtitle} />
          <dl className="mt-10 grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-6">
            {SAFETY_SECTION.items.map((item) => (
              <div key={item.label} className="rounded-xl border border-ink-800 bg-ink-900/70 p-4 text-center">
                <dt className="text-[11px] font-medium uppercase tracking-wider text-ink-300">{item.label}</dt>
                <dd className="mt-2 font-mono text-2xl font-semibold text-signal-400">{item.value}</dd>
              </div>
            ))}
          </dl>
          <ul className="mt-8 space-y-2 text-sm leading-relaxed text-ink-300">
            {SAFETY_SECTION.notes.map((note) => (
              <li key={note} className="flex gap-2">
                <span aria-hidden="true" className="text-signal-400">✓</span>
                <span>{note}</span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      {/* Audience */}
      <section className={`${SECTION} border-t border-ink-800/70 bg-ink-900/40`} aria-labelledby="audience-title">
        <div className={CONTAINER}>
          <SectionHeading id="audience-title" title={AUDIENCE_SECTION.title} subtitle={AUDIENCE_SECTION.subtitle} />
          <div className="mt-10 grid gap-6 md:grid-cols-2">
            <div className="rounded-xl border border-signal-500/30 bg-signal-600/5 p-6">
              <h3 className="text-base font-semibold text-ink-50">Built for</h3>
              <ul className="mt-4 space-y-3 text-sm leading-relaxed text-ink-200">
                {AUDIENCE_SECTION.for.map((item) => (
                  <li key={item} className="flex gap-2">
                    <span aria-hidden="true" className="text-signal-400">✓</span>
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="rounded-xl border border-ink-700 bg-ink-900/70 p-6">
              <h3 className="text-base font-semibold text-ink-50">Not built for</h3>
              <ul className="mt-4 space-y-3 text-sm leading-relaxed text-ink-300">
                {AUDIENCE_SECTION.notFor.map((item) => (
                  <li key={item} className="flex gap-2">
                    <span aria-hidden="true" className="text-ink-400">—</span>
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      </section>

      {/* Plans teaser */}
      <section className={SECTION} aria-labelledby="plans-title">
        <div className={CONTAINER}>
          <SectionHeading id="plans-title" title={PLANS_TEASER.title} subtitle={PLANS_TEASER.subtitle} />
          <div className="mt-10 grid gap-6 md:grid-cols-3">
            {teaserPlans.map((plan) => (
              <div key={plan.id} className={`rounded-xl border p-6 ${plan.id === 'pro' ? 'border-signal-500/50 bg-signal-600/5' : 'border-ink-800 bg-ink-900/70'}`}>
                <h3 className="text-lg font-semibold text-ink-50">{plan.name}</h3>
                <p className="mt-1 text-sm text-ink-300">{plan.tagline}</p>
                <p className="mt-4 font-mono text-3xl font-semibold text-ink-50">
                  {plan.monthly ?? 'Free'}
                  {plan.monthly && <span className="text-sm font-normal text-ink-300"> /mo</span>}
                </p>
                {plan.annual && (
                  <p className="text-xs text-ink-300">
                    or {plan.annual} /yr · prices in {BILLING_CURRENCY}, charged in GHS
                  </p>
                )}
                <ul className="mt-4 space-y-1.5 text-sm text-ink-300">
                  <li>{plan.strategyAllowance === 'Unlimited' ? 'Unlimited strategies' : `${plan.strategyAllowance} strateg${plan.strategyAllowance === '1' ? 'y' : 'ies'}`}</li>
                  <li>{plan.limits.canAccessScanner ? 'Live scanner included' : 'Manual detection'}</li>
                  <li>{formatLimit(plan.limits.maxBacktestsPerMonth)} backtests / month</li>
                </ul>
              </div>
            ))}
          </div>
          <div className="mt-8">
            <LinkButton href={PLANS_TEASER.cta.href} variant="secondary" className="px-5 py-2.5">
              {PLANS_TEASER.cta.label}
            </LinkButton>
          </div>
        </div>
      </section>

      {/* FAQ */}
      <section className={`${SECTION} border-t border-ink-800/70 bg-ink-900/40`} aria-labelledby="faq-title">
        <div className={`${CONTAINER} grid gap-10 lg:grid-cols-[0.8fr_1.2fr]`}>
          <div>
            <h2 id="faq-title" className="text-2xl font-semibold tracking-tight text-ink-50 sm:text-3xl">
              Questions people ask first
            </h2>
            <p className="mt-3 text-base leading-relaxed text-ink-300">
              Straight answers about what {BRAND.name} is and is not. More in the{' '}
              <Link href="/help" className="text-signal-400 underline-offset-4 hover:underline">
                help centre
              </Link>
              .
            </p>
          </div>
          <div className="divide-y divide-ink-800 rounded-xl border border-ink-800 bg-ink-900/70">
            {LANDING_FAQ.map((item) => (
              <details key={item.q} className="group p-5">
                <summary className="cursor-pointer list-none text-sm font-semibold text-ink-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal-500 [&::-webkit-details-marker]:hidden">
                  {item.q}
                </summary>
                <p className="mt-3 text-sm leading-relaxed text-ink-300">{item.a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>

      {/* Final CTA + risk */}
      <section className={SECTION} aria-labelledby="cta-title">
        <div className={CONTAINER}>
          <div className="rounded-2xl border border-signal-500/30 bg-[radial-gradient(70%_120%_at_50%_0%,rgba(16,185,129,0.18),transparent_70%)] p-8 text-center sm:p-12">
            <h2 id="cta-title" className="text-2xl font-semibold tracking-tight text-ink-50 sm:text-3xl">
              {FINAL_CTA.title}
            </h2>
            <p className="mx-auto mt-3 max-w-2xl text-base leading-relaxed text-ink-300">{FINAL_CTA.subtitle}</p>
            <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
              <LinkButton href={FINAL_CTA.primary.href} className="px-5 py-2.5 text-base">
                {FINAL_CTA.primary.label}
              </LinkButton>
              <LinkButton href={FINAL_CTA.secondary.href} variant="secondary" className="px-5 py-2.5 text-base">
                {FINAL_CTA.secondary.label}
              </LinkButton>
              <Link href={FINAL_CTA.help.href} className="px-2 text-sm text-ink-300 underline-offset-4 hover:text-ink-50 hover:underline">
                {FINAL_CTA.help.label}
              </Link>
            </div>
          </div>
          <div className="mx-auto mt-10 max-w-3xl text-center">
            <ul className="space-y-1 text-xs leading-relaxed text-ink-300" aria-label="Risk disclosure">
              {RISK_DISCLAIMERS.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            <Link href="/legal/risk" className="mt-3 inline-block text-xs text-ink-300 underline-offset-4 hover:text-ink-50 hover:underline">
              Read the full risk disclosure
            </Link>
          </div>
        </div>
      </section>
    </>
  );
}
