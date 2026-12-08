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
 *     self-service non-immediate cancellation). `BILLING_STATUS.mode` is cross-checked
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
  INTERNAL_PLAN_FOR_COMMERCIAL_PLAN,
  commercialPlanCatalogueEntry,
  type CommercialPlanId,
  type UserPlan,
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

/**
 * Commercial plan → internal plan value it maps onto (Starter has none: not sold).
 * The contracts constant itself — B3-3 removed a local copy of this mapping so
 * Settings and the public site cannot disagree about it.
 */
export const INTERNAL_PLAN_FOR_COMMERCIAL: Readonly<Record<CommercialPlanId, InternalPlan | null>> =
  INTERNAL_PLAN_FOR_COMMERCIAL_PLAN;

/** Group digits the same way on every surface (`5000` → `5,000`). */
export function formatLimit(value: number | null): string {
  return value === null ? 'Unlimited' : new Intl.NumberFormat('en-US').format(value);
}

/**
 * The customer-facing plan name for an internal plan value: the commercial
 * name from the catalogue (`premium` → "Elite", `pro` → "Pro"), "Free" for the
 * free tier. Settings and the app shell use this so the app never shows the
 * internal value `premium` where the public site says Elite.
 */
export function commercialPlanName(internalPlan: UserPlan | string): string {
  if (internalPlan === 'free') return 'Free';
  const entry = commercialPlanCatalogueEntry(internalPlan as UserPlan);
  return entry?.name ?? String(internalPlan).charAt(0).toUpperCase() + String(internalPlan).slice(1);
}

export interface PlanLimitDisplay {
  label: string;
  value: string;
}

/**
 * The enforced limits of one plan as display rows — the single formatting
 * path shared by the public pricing page and the Settings plan comparison, so
 * the two surfaces cannot drift. `strategyAllowance` is the catalogue's own
 * display string when one exists (it matches the enforced ceiling).
 */
export function planLimitRows(limits: PlanLimitRow, strategyAllowance?: string): PlanLimitDisplay[] {
  return [
    { label: 'Strategies', value: strategyAllowance ?? formatLimit(limits.maxStrategies) },
    { label: 'Backtests / month', value: formatLimit(limits.maxBacktestsPerMonth) },
    { label: 'Alerts / month', value: formatLimit(limits.maxAlertsPerMonth) },
    { label: 'Saved setups', value: formatLimit(limits.maxSavedSetups) },
    { label: 'Live scanner', value: limits.canAccessScanner ? 'Included' : '—' },
  ];
}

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

export interface CheckoutModeSentence {
  /** Amber lead-in label, e.g. "Sandbox billing only:". */
  lead: string;
  /** Text between the lead and the domain word. */
  before: string;
  /** The provider domain, emphasised in the UI; `null` when the mode is unknown. */
  domain: string | null;
  /** Text after the domain word, down to the shared tail. */
  after: string;
  /** Facts that hold in every mode: read-only overview, operator activation, self-service non-immediate cancellation. */
  tail: string;
}

/**
 * How the checkout on the Settings page behaves in the server-configured
 * provider domain. `test` is the sandbox copy, `live` the live copy, `null`
 * (mode not yet known) claims neither. Shared by the Settings plan comparison
 * so its three mode paragraphs cannot drift apart or from the billing terms.
 */
export function checkoutModeSentence(mode: 'test' | 'live' | null): CheckoutModeSentence {
  const provider = BILLING_STATUS.provider;
  const tail =
    'The Billing Overview card on this page is read-only. This page cannot activate a plan — activation is an out-of-band operator action — and there is still no saved payment method or plan change (non-immediate cancellation IS self-service). “Priority execution” on Elite is a commercial descriptor only: automation, live execution and broker execution remain unavailable on every plan.';
  if (mode === 'live') {
    return {
      lead: 'Live billing:',
      before: ` the checkout on this page opens a ${provider} `,
      domain: 'live-mode',
      after:
        ' checkout, shows the server’s price and FX disclosure and can record verified payment evidence. This is the live environment: a completed payment is real money. ',
      tail,
    };
  }
  if (mode === 'test') {
    return {
      lead: 'Sandbox billing only:',
      before: ` the checkout on this page opens a ${provider} `,
      domain: 'sandbox',
      after: ' (test-mode) checkout, shows the server’s price and FX disclosure and can record verified payment evidence. No live payment is taken. ',
      tail,
    };
  }
  return {
    lead: 'Billing:',
    before: ` the checkout on this page opens a ${provider} checkout in the domain the server has configured`,
    domain: null,
    after: ', shows the server’s price and FX disclosure and can record verified payment evidence. ',
    tail,
  };
}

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
    title: 'Cancellation and plan change',
    body: `Cancelling stops future renewals only — the paid period you already have runs to its end and is never refunded for unused time. You can schedule it yourself in Settings; there is no plan change, payment-method management or refund flow, so for those contact ${BILLING_STATUS.supportEmail} from the support page and the operator will handle it.`,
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
    a: `Scheduling a cancellation, yes: Settings → Subscription & billing lets you stop future renewals yourself — access continues until the end of the period you paid for. Plan changes, payment-method management and refunds are still handled by support — contact ${BILLING_STATUS.supportEmail}.`,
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
