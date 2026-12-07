'use client';

/**
 * B3-2 — customer support page view.
 *
 * One contact channel only: the support mailbox configured in `lib/brand.ts`
 * (`BRAND.supportEmail`). No phone number, chat widget, WhatsApp number or
 * response-time promise is invented here. The guidance tells a visitor what
 * to send for account, billing and technical issues — and what never to send
 * (passwords, reset/verification links, session cookies, webhook secrets,
 * card details). Self-service links point at routes that exist.
 */
import * as React from 'react';
import Link from 'next/link';
import { BRAND } from '@/lib/brand';
import { BILLING_STATUS } from '@/lib/pricing-content';
import { LinkButton } from '@/components/ui';

const CONTAINER = 'mx-auto max-w-6xl';
const LINK = 'text-signal-400 underline-offset-4 hover:underline';

type Category = {
  id: string;
  title: string;
  intro: string;
  include: string[];
  selfService: { href: string; label: string }[];
};

const CATEGORIES: Category[] = [
  {
    id: 'account',
    title: 'Account and sign-in',
    intro:
      'Problems registering, signing in, verifying an e-mail address, resetting or changing a password, changing the account e-mail, or notification preferences.',
    include: [
      'The e-mail address the account is registered with (never the password)',
      'What you did and what happened: the exact on-screen message, the page you were on and the time (with time zone)',
      'For verification or reset e-mails that did not arrive: when you requested it, whether you checked spam, and whether you have waited out the resend cooldown',
      'The browser and device you were using',
    ],
    selfService: [
      { href: '/forgot-password', label: 'Reset your password' },
      { href: '/help/reset-your-password', label: 'Guide: reset your password' },
      { href: '/help/verify-your-email', label: 'Guide: verify your e-mail' },
      { href: '/help/sign-in-and-sessions', label: 'Guide: sign-in and sessions' },
    ],
  },
  {
    id: 'billing',
    title: 'Billing and subscriptions',
    intro: `Payments, activation, plan state shown in Settings, and requests the app cannot handle itself (plan changes, refunds). Cancellation is self-service in Settings (stops renewals only). Checkout runs through ${BILLING_STATUS.provider}.`,
    include: [
      'The e-mail address of the account and the plan and interval (monthly or yearly) you paid for',
      'The payment reference from the provider receipt, the amount, the currency and the date and time of the payment',
      'What Settings → Subscription shows (the state label, for example “awaiting activation”)',
      'If a plan change or refund is what you need: say so explicitly — there is no in-app control for either; the operator handles these. Cancellation is self-service in Settings (non-immediate)',
    ],
    selfService: [
      { href: '/help/billing-problems', label: 'Guide: when a payment looks stuck' },
      { href: '/help/subscribe-and-pay', label: 'Guide: subscribing and paying' },
      { href: '/pricing', label: 'Plans, prices and billing terms' },
    ],
  },
  {
    id: 'technical',
    title: 'Technical problems',
    intro: 'A page that fails or hangs, an alert that did not arrive, a scanner or backtest run that errored, webhook deliveries, or anything that looks wrong in the data.',
    include: [
      'The page or route (copy the address bar), what you clicked and what you expected',
      'The exact error text or code shown, and a screenshot of it (with your e-mail address covered if you prefer)',
      'When it happened, with your time zone, and whether it happens every time',
      'For alerts: the strategy, the instrument and timeframe, and the alert identifier if one is shown',
      'For webhooks: the endpoint URL (without any secret), the response status your endpoint returned and the delivery entry shown in the alert ledger',
      'Browser and operating system, or “mobile browser” / “desktop”',
    ],
    selfService: [
      { href: '/help/report-an-issue', label: 'Guide: reporting an issue' },
      { href: '/help/alerts-delivery', label: 'Guide: alert delivery' },
      { href: '/help/service-waking-up', label: 'Guide: “the service is waking up”' },
    ],
  },
];

const NEVER_SEND = [
  'Your password, or any part of it',
  'A password-reset or e-mail verification link (anyone holding it can take over the account)',
  'Your browser cookies or the value of the session cookie',
  'A webhook signing secret or any API credential',
  'Card numbers, card verification codes or bank login details — payment is handled by the provider and VeltrixEye never stores them',
];

export function SupportView() {
  const mailto = `mailto:${BRAND.supportEmail}`;
  return (
    <>
      <section className="border-b border-ink-800/70 px-4 pb-12 pt-14 sm:px-6 sm:pt-20" aria-labelledby="support-title">
        <div className={`${CONTAINER} grid gap-10 lg:grid-cols-[1.1fr_0.9fr] lg:items-start`}>
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.18em] text-signal-400">Support</p>
            <h1 id="support-title" className="mt-4 text-3xl font-semibold tracking-tight text-ink-50 sm:text-4xl">
              Contact support
            </h1>
            <p className="mt-4 text-base leading-relaxed text-ink-300">
              {BRAND.name} support is handled by e-mail. Write to{' '}
              <a href={mailto} className={`font-medium ${LINK}`}>
                {BRAND.supportEmail}
              </a>{' '}
              and include the details listed below so the issue can be understood and acted on without back-and-forth. There is no phone line or live chat.
            </p>
            <p className="mt-3 text-sm leading-relaxed text-ink-300">
              Please write from the e-mail address your account uses whenever the request is about that account.
            </p>
            <div className="mt-6 flex flex-wrap gap-3">
              <a
                href={mailto}
                className="inline-flex items-center justify-center rounded-md bg-signal-600 px-5 py-2.5 text-sm font-semibold text-ink-950 transition-colors hover:bg-signal-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal-500"
              >
                E-mail {BRAND.supportEmail}
              </a>
              <LinkButton href="/help" variant="secondary" className="px-5 py-2.5">
                Browse the help centre
              </LinkButton>
            </div>
          </div>

          <div className="rounded-xl border border-amber-450/40 bg-amber-450/10 p-5" role="note">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-amber-450">Never send these by e-mail</h2>
            <ul className="mt-3 space-y-2 text-sm leading-relaxed text-ink-100">
              {NEVER_SEND.map((item) => (
                <li key={item} className="flex gap-2">
                  <span aria-hidden="true" className="text-amber-450">
                    ✕
                  </span>
                  <span>{item}</span>
                </li>
              ))}
            </ul>
            <p className="mt-3 text-xs leading-relaxed text-ink-300">Support will never ask you for any of these.</p>
          </div>
        </div>
      </section>

      <section className={`${CONTAINER} px-4 py-12 sm:px-6 sm:py-16`} aria-labelledby="categories-title">
        <h2 id="categories-title" className="text-2xl font-semibold tracking-tight text-ink-50">
          What to include
        </h2>
        <p className="mt-3 max-w-3xl text-base leading-relaxed text-ink-300">
          Grouped by the kind of problem. The more precise the report, the faster it can be reproduced and resolved.
        </p>
        <div className="mt-10 grid gap-6 lg:grid-cols-3">
          {CATEGORIES.map((category) => (
            <section key={category.id} aria-labelledby={`support-${category.id}`} className="flex flex-col rounded-xl border border-ink-800 bg-ink-900/70 p-6">
              <h3 id={`support-${category.id}`} className="text-lg font-semibold text-ink-50">
                {category.title}
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-ink-300">{category.intro}</p>
              <h4 className="mt-5 text-xs font-semibold uppercase tracking-wider text-ink-300">Include</h4>
              <ul className="mt-2 space-y-2 text-sm leading-relaxed text-ink-200">
                {category.include.map((item) => (
                  <li key={item} className="flex gap-2">
                    <span aria-hidden="true" className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-signal-500" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
              <h4 className="mt-5 text-xs font-semibold uppercase tracking-wider text-ink-300">Try first</h4>
              <ul className="mt-2 space-y-1.5 text-sm">
                {category.selfService.map((item) => (
                  <li key={item.href + item.label}>
                    <Link href={item.href} className={LINK}>
                      {item.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </section>

      <section className={`${CONTAINER} border-t border-ink-800/70 bg-ink-900/40 px-4 py-12 sm:px-6 sm:py-16`} aria-labelledby="expectations-title">
        <div className="grid gap-10 lg:grid-cols-[1fr_1fr]">
          <div>
            <h2 id="expectations-title" className="text-2xl font-semibold tracking-tight text-ink-50">
              What to expect
            </h2>
            <ul className="mt-5 space-y-3 text-sm leading-relaxed text-ink-200">
              <li>Replies come to the e-mail address you wrote from. Support cannot act on an account from a different address.</li>
              <li>Account-specific requests may take longer than general questions because they are checked against the account record.</li>
              <li>Billing changes — activation, plan changes, refunds — are processed by the operator; cancellation is self-service in Settings (non-immediate), everything else them.</li>
              <li>The service runs on free-tier infrastructure: after a quiet period the first request can take up to about a minute while it wakes. If a page says the service is waking up, reload after a minute before reporting it.</li>
            </ul>
          </div>
          <div className="rounded-xl border border-ink-800 bg-ink-900/70 p-6">
            <h2 className="text-lg font-semibold text-ink-50">Before you write</h2>
            <ul className="mt-4 space-y-3 text-sm leading-relaxed text-ink-200">
              <li>
                Search the{' '}
                <Link href="/help" className={LINK}>
                  help centre
                </Link>{' '}
                — most sign-in, scanner, alert and billing questions are answered there.
              </li>
              <li>Sign out and back in, and reload the page once, to rule out an expired session.</li>
              <li>
                Check the plan limits on the{' '}
                <Link href="/pricing" className={LINK}>
                  pricing page
                </Link>{' '}
                if the question is about an allowance.
              </li>
              <li>
                Terms, privacy, risk and cookie notices are on the{' '}
                <Link href="/legal/terms" className={LINK}>
                  legal pages
                </Link>
                .
              </li>
            </ul>
          </div>
        </div>
      </section>
    </>
  );
}
