/**
 * B3-2 — public pricing content.
 *
 * Source of truth, in this order:
 *  1. prices, allowances and descriptors: `BILLING_CATALOGUE` /
 *     `COMMERCIAL_PLAN_CATALOGUE` / `BILLING_CHECKOUT_SELLABLE_PLANS` from
 *     `@veltrixeye/contracts` — the same frozen object the API validates and
 *     the Settings plan comparison renders from;
 *  2. enforced limits: `PLAN_LIMITS` below mirrors
 *     `packages/core/src/billing/entitlements.ts` (the web app does not import
 *     the server package; `test/public-site.test.ts` pins the two together);
 *  3. billing status and terms: `README.md` → "Billing" and `docs/billing.md`
 *     (sandbox-only today, USD price + exact GHS amount, operator activation,
 *     no self-service cancellation). `BILLING_STATUS.mode` is cross-checked
 *     against the README by the same test so the page cannot silently claim
 *     "sandbox" once live billing is authorised (or the reverse).
 *
 * Nothing here invents a price, a discount, a limit or a payment capability.
 */
import {
  BILLING_CHECKOUT_SELLABLE_PLANS,
  BILLING_CURRENCY,
  BILLING_PROVIDER,
  COMMERCIAL_PLAN_CATALOGUE,
  type CommercialPlanId,
} from '@veltrixeye/contracts';
import { BRAND } from '@/lib/brand';

/** The internal plan values the server enforces (`users.plan`). */
export type InternalPlan = 'free' | 'pro' | 'premium';

/** One row of the enforced entitlement matrix (`packages/core/src/billing/entitlements.ts`). */
export interface PlanLimitRow {
  /** `null` = unlimited. */
  maxStrategies: number | null;
  maxBacktestsPerMonth: number;
  maxAlertsPerMonth: number;
  maxSavedSetups: number;
  canAccessScanner: boolean;
  canAccessAdvancedStrategies: boolean;
  canAccessAdvancedAlerts: boolean;
  /** Always false: no plan grants automation. */
  canAccessAutomation: boolean;
}

/** Mirror of `FREE_ENTITLEMENTS` / `PRO_ENTITLEMENTS` / `PREMIUM_ENTITLEMENTS`. Pinned by test. */
export const PLAN_LIMITS: Readonly<Record<InternalPlan, PlanLimitRow>> = {
  free: {
    maxStrategies: 1,
    maxBacktestsPerMonth: 100,
    maxAlertsPerMonth: 1000,
    maxSavedSetups: 1000,
    canAccessScanner: false,
    canAccessAdvancedStrategies: false,
    canAccessAdvancedAlerts: false,
    canAccessAutomation: false,
  },
  pro: {
    maxStrategies: 5,
    maxBacktestsPerMonth: 1000,
    maxAlertsPerMonth: 5000,
    maxSavedSetups: 5000,
    canAccessScanner: true,
    canAccessAdvancedStrategies: true,
    canAccessAdvancedAlerts: true,
    canAccessAutomation: false,
  },
  premium: {
    maxStrategies: null,
    maxBacktestsPerMonth: 5000,
    maxAlertsPerMonth: 10000,
    maxSavedSetups: 10000,
    canAccessScanner: true,
    canAccessAdvancedStrategies: true,
    canAccessAdvancedAlerts: true,
    canAccessAutomation: false,
  },
};

/** Commercial plan → internal plan value it maps onto (Starter has none: not sold). */
export const INTERNAL_PLAN_FOR_COMMERCIAL: Readonly<Record<CommercialPlanId, InternalPlan | null>> = {
  starter: null,
  pro: 'pro',
  elite: 'premium',
};

export type PublicPlanId = 'free' | CommercialPlanId;

export interface PublicPlan {
  id: PublicPlanId;
  internalPlan: InternalPlan;
  name: string;
  tagline: string;
  /** Catalogue display strings (`$39`), `null` for the free tier and for non-sellable concepts. */
  monthly: string | null;
  annual: string | null;
  /** Sold through checkout today (`BILLING_CHECKOUT_SELLABLE_PLANS`). */
  sellable: boolean;
  /** Catalogue descriptor; the free tier has no catalogue entry. */
  strategyAllowance: string;
  marketCoverage: string;
  dataServicing: string;
  limits: PlanLimitRow;
  cta: { href: string; label: string } | null;
}

const providerName = BILLING_PROVIDER === 'paystack' ? 'Paystack' : BILLING_PROVIDER;

function cataloguePlan(planId: CommercialPlanId, tagline: string, cta: PublicPlan['cta']): PublicPlan {
  const entry = COMMERCIAL_PLAN_CATALOGUE.find((plan) => plan.id === planId);
  if (!entry) throw new Error(`commercial catalogue has no plan "${planId}"`);
  const internalPlan = INTERNAL_PLAN_FOR_COMMERCIAL[planId];
  // Widened to the full commercial id set: Starter is in the catalogue but not sellable.
  const sellable = (BILLING_CHECKOUT_SELLABLE_PLANS as readonly CommercialPlanId[]).includes(planId);
  return {
    id: planId,
    // A concept without an internal tier is shown with the free tier's enforced limits
    // (it cannot be bought), exactly as the Settings comparison explains it.
    internalPlan: internalPlan ?? 'free',
    name: entry.name,
    tagline,
    monthly: entry.pricing.monthly.display,
    annual: entry.pricing.annual.display,
    sellable,
    strategyAllowance: entry.activeStrategies.display,
    marketCoverage: entry.markets.display,
    dataServicing:
      entry.tradeFrequency.display + (entry.tradeFrequency.note ? ` — ${entry.tradeFrequency.note}` : ''),
    limits: PLAN_LIMITS[internalPlan ?? 'free'],
    cta: sellable ? cta : null,
  };
}

/** The plans as presented publicly: the free tier first, then the catalogue in ascending order. */
export const PUBLIC_PLANS: readonly PublicPlan[] = [
  {
    id: 'free',
    internalPlan: 'free',
    name: 'Free',
    tagline: 'Included with every account — one strategy, manual detection, alerts and backtests.',
    monthly: null,
    annual: null,
    sellable: false,
    strategyAllowance: '1',
    marketCoverage: 'Every instrument in the curated universe',
    dataServicing: '—',
    limits: PLAN_LIMITS.free,
    cta: { href: '/register', label: 'Create a free account' },
  },
  cataloguePlan('starter', 'Catalogue concept only — not sold in this build.', { href: '/register', label: 'Create a free account' }),
  cataloguePlan('pro', 'For active traders: the live scanner, 5 strategies and higher allowances.', {
    href: '/settings',
    label: 'Subscribe in Settings',
  }),
  cataloguePlan('elite', 'Unlimited strategies and the highest replay and alert allowances.', {
    href: '/settings',
    label: 'Subscribe in Settings',
  }),
];

export const BILLING_STATUS = {
  /**
   * `'sandbox'`: the checkout surface initialises a Paystack test-mode checkout
   * and no live payment is taken (README "Billing — sandbox only"). Change to
   * `'live'` only together with the README once live billing is authorised —
   * the public-site test pins the two together.
   */
  mode: 'sandbox' as 'sandbox' | 'live',
  commercialCurrency: BILLING_CURRENCY,
  paymentCurrency: 'GHS',
  provider: providerName,
  supportEmail: BRAND.supportEmail,
} as const;

/** Short, factual statements about how billing works today (docs/billing.md → Decisions). */
export const BILLING_TERMS: readonly { title: string; body: string }[] = [
  {
    title: `Prices in ${BILLING_STATUS.commercialCurrency}, payment in ${BILLING_STATUS.paymentCurrency}`,
    body: `Plan prices are set in ${BILLING_STATUS.commercialCurrency}. At checkout the server converts the price into ${BILLING_STATUS.paymentCurrency} using the current reference exchange rate and shows you the exact ${BILLING_STATUS.paymentCurrency} amount, the rate and its timestamp before you pay. VeltrixEye never stores your card details: payment happens on ${BILLING_STATUS.provider}'s hosted checkout.`,
  },
  {
    title: 'Checkout is in sandbox (test mode) today',
    body: `Online checkout currently runs in ${BILLING_STATUS.provider}'s sandbox. You can see the price and the exact ${BILLING_STATUS.paymentCurrency} amount and walk through the checkout, but no live payment is taken until live billing is enabled. Nothing on this page takes payment.`,
  },
  {
    title: 'Activation is confirmed by the operator',
    body:
      'After a verified payment, the subscription is activated by the operator out of band. Until then your account keeps the free-tier limits and Settings shows the payment as awaiting activation. Your entitlements change only when the server reports the activated plan.',
  },
  {
    title: 'Monthly or annual',
    body: 'Pro and Elite are offered per month or per year. The interval you choose is recorded on the subscription and shown in the Billing Overview; a renewal date is displayed when the provider states one.',
  },
  {
    title: 'No self-service cancellation or plan change yet',
    body: `There is no in-app cancellation, plan change, payment-method management or refund flow. If you need any of these, contact ${BILLING_STATUS.supportEmail} from the support page and the operator will handle it.`,
  },
  {
    title: 'Upgrades and downgrades',
    body: `There is no upgrade or downgrade flow in the app yet. To move between plans, contact ${BILLING_STATUS.supportEmail} from the support page; the operator handles the change and tells you what applies to your current period.`,
  },
  {
    title: 'What no plan includes',
    body: 'Automated trading, live execution and broker execution are unavailable on every plan, and “priority execution” on Elite is a commercial descriptor only. VeltrixEye is an analysis tool; it never places orders.',
  },
];

export const PRICING_FAQ: readonly { q: string; a: string }[] = [
  {
    q: 'What is the difference between the free tier and Starter?',
    a: 'The free tier is what every account has without a subscription: one strategy, manual detection, alerts and up to 100 backtests a month. Starter is a catalogue concept with the same one-strategy allowance that is not sold in this build — it is shown as “Not available yet” and cannot be purchased.',
  },
  {
    q: 'What do I get with Pro?',
    a: 'Pro adds the live scanner (automatic evaluation of your published strategies across the universe on closed candles), up to 5 strategies, 1,000 backtests and 5,000 alerts a month, and the “advanced strategies” and “advanced alerts” entitlements on your account.',
  },
  {
    q: 'What do I get with Elite?',
    a: 'Elite removes the strategy limit and raises the allowances to 5,000 backtests and 10,000 alerts a month. The live scanner and the advanced entitlements are the same as Pro.',
  },
  {
    q: 'Why is the price in USD but the charge in GHS?',
    a: `Plan prices are defined in ${BILLING_STATUS.commercialCurrency}; ${BILLING_STATUS.provider} charges in ${BILLING_STATUS.paymentCurrency}. The exact ${BILLING_STATUS.paymentCurrency} amount is calculated by the server at checkout from the current reference rate and shown before you pay — the page does not quote a converted amount because the rate is only fixed at checkout.`,
  },
  {
    q: 'When does my plan become active?',
    a: 'After the payment is verified, the operator activates the subscription. Settings shows the state (awaiting verification, awaiting activation, activated) and your limits change when the server reports the activated plan.',
  },
  {
    q: 'Can I cancel or change my plan myself?',
    a: `Not yet. There is no cancellation or plan-change control in the app. Contact ${BILLING_STATUS.supportEmail} and the operator will process the change.`,
  },
  {
    q: 'Do you store my card details?',
    a: `No. Payment is collected by ${BILLING_STATUS.provider}'s hosted checkout; VeltrixEye only records verified payment evidence (amount, currency, reference and status) and never a card number.`,
  },
  {
    q: 'Does any plan place trades?',
    a: 'No. VeltrixEye never connects to a broker and never places orders. The paper simulator is a rehearsal tool under server-enforced risk limits.',
  },
];
