# Billing (in progress)

> **Step 7 (this change) establishes durable payment evidence** (`billing_verified_transactions`, migration `0033`), and a sandbox transaction-verification + reconciliation boundary (`POST /api/billing/verify`). **Transaction verification through the documented `GET /transaction/verify/:reference` read is the confirmation authority for evidence.** `charge.success` remains a receipt/event signal and does not itself activate payment. **Exact amount/currency reconciliation is required** against the immutable pricing snapshot. **Payment evidence does NOT activate entitlements in Step 7.** The verification records evidence only — it changes no subscription plan, no provider lifecycle state, no automation and no execution. **Subscription lifecycle remains `unknown` for Paystack transaction verification** (the verified transaction status is never promoted to a subscription state). **Live Paystack remains prohibited** — sandbox/test only (`domain: test`, `sk_test_` keys). The historical readiness report recorded `GET /api/health/ready` at 32/32; this reconciliation does not reverify production health, and **production FX/provider-plan provisioning is NOT verified** — the previous audit established that production provisioning is not verified, and this change publishes no FX rate, registers no provider-plan epoch, creates no Paystack plan and provisions no production data.
>
> **Current billing surface:** the following session-authenticated billing routes exist —
> `GET /api/billing/me` (read-only state), `POST /api/billing/checkout`
> (PR-C: sandbox checkout initialization against a registered epoch and an
> operator-published FX rate; it writes a pending provider-backed row and an
> immutable pricing lock, and it never *confirms* a payment — since **Billing
> Step 9** it answers with the DISCLOSED `BillingCheckoutSessionDto` instead of
> the internal seam session), `POST /api/billing/customer` (Billing Step 6: sandbox customer provisioning, idempotent) and the new `POST /api/billing/verify` (Step 7: sandbox transaction verification + reconciliation + durable evidence, empty body, per-IP rate-limited to 10/min) — plus the Step 5.2 **secure webhook receiver** `POST /api/billing/webhook`
> (signature-verified, rate-limited, source-IP allow-listed; it records ONE
> `billing_provider_events` row per verified delivery and nothing else) —
> and the Later-billing-PR #7 **verification + synchronization** route
> `POST /api/billing/sync` (session-authenticated, no request body; it
> reads the caller's bound subscription code/id when present, otherwise
> verifies the caller's checkout reference, and applies the result only through
> `SUBSCRIPTION_STATUS_FOR_PROVIDER_STATE` — see *Verification +
> synchronization (Later-billing-PR #7)* below). The verify response publishes
> no subscription status, so the transaction-verification fallback reports `unknown`
> (manual review). Subscription reads can report lifecycle state, but sync
> grants no paid entitlement.
> **Step 8 (this change) adds the ACTIVATION AUTHORITY** — the one missing half of the paid-entitlement authority, and the only thing in this build that can turn verified payment evidence into a paid entitlement. It is an **out-of-band, DB-connected operator action**: `npm run billing:activate -- --user <email|uuid> --by <operator-id> --reason <text>` (`scripts/billing/activate.ts` → `BillingActivationService`) writes exactly ONE immutable **activation fact** (`billing_subscription_activations`, migration `0034`) plus its transactional `billing.subscription_activated` audit event. **There is deliberately no HTTP route, no admin role, no operator endpoint and no activation token**, so no user session can reach it and no client payload can supply a payment confirmation. `paymentConfirmed` on `GET /api/billing/me` is now **DERIVED** from the existence of that fact (`z.boolean()`, never a stored column, never client input): a provider-backed row with no fact stays `false` and free; a provider-backed row WITH a fact resolves to its paid entitlement through `resolveEntitlements(plan, status, provider, activated)`. `grantsExecution` stays `false` and `canAccessAutomation` stays `false` for every plan.
> **Step 7 `POST /api/billing/verify` confirms NOTHING to entitlements:** it records one `billing_verified_transactions` row per verified checkout reference after exact reconciliation, and returns a structured `BillingPaymentVerificationResult` (`verified: true` with evidence, or `verified: false` with a typed failure reason). Evidence is a *prerequisite* for an activation, never a substitute for one: Step 7 does not move `paymentConfirmed` (that field is now derived from the Step 8 fact), `grantsExecution` stays `false`, and the provider→FREE gate is unchanged until an operator authorizes the activation.
> **Step 9 (this change) adds the SANDBOX CHECKOUT SURFACE** — the first
> `apps/web` billing change, and the last missing piece of the sandbox purchase
> path. `/settings` now offers **exactly four choices** (Pro monthly, Pro annual,
> Elite monthly, Elite annual — Starter is not sellable and is never offered;
> Billing Step 10a records that decision, so Starter stays a catalogue concept
> only and is shown as "Not available yet" — see *Starter disposition*),
> provisions/uses the caller's own billing customer where checkout requires one
> (`POST /api/billing/customer`, idempotent), initializes the sandbox checkout
> with **`{ cataloguePlan, interval }` and nothing else**, displays the
> **server-provided** price and FX disclosure (commercial USD price, exact GHS
> amount, rate, rate version and rate time), renders the returned
> **`authorizationUrl` VERBATIM** as the payment link, and offers an **explicit
> "Verify payment" action** (`POST /api/billing/verify`, empty `{}` body).
> **There is no polling of any kind**: no timer, no interval, no effect, no
> automatic re-check — the provider is read only when the user clicks. The
> surface keeps the five states visibly distinct (**free** / **awaiting
> verification** / **evidence awaiting operator activation** / **activated** /
> **unavailable**), and checkout is **suppressed** once evidence is recorded in
> the current UI state and once the server confirms an activation
> (`paymentConfirmed`). Step 9 changes **no authority**: activation stays the
> out-of-band Step 8 CLI, `paymentConfirmed` stays derived from the activation
> fact, the webhook stays receipt-only, entitlements stay server-resolved, and
> `grantsExecution` / `canAccessAutomation` stay `false` for every plan.
> **Billing Portal v1 (this change) adds the READ-ONLY BILLING OVERVIEW** —
> `GET /api/billing/portal` and the overview card on `/settings`. One strict,
> minimal `BillingPortalSummaryDto` for the **authenticated session user**
> (no `userId`, `customerId`, `subscriptionId` or provider identity is accepted
> from the browser; no request body or query string is read), in one of six
> states: **free**, **awaiting_verification**, **evidence_awaiting_activation**,
> **activated**, **unknown**, **unavailable**. It publishes the commercial plan
> and interval, the **trusted persisted** period end and the authoritative
> cancellation state — and `null` for each of them when the server cannot state
> it: **no renewal date is ever calculated from the billing interval**.
> `activated` is read from the durable Step 8 activation fact; a stored
> `status = 'active'`, a provider state and verified evidence cannot produce it.
> A read failure fails closed (`unavailable`, nothing claimed, no reason
> published) and changes nothing. Nothing self-service was added: **no
> cancellation endpoint or control, no invoices, no payment-method management,
> no plan mutation, no provider operation** — and no migration. The authority is
> untouched: `canAccessAutomation` and `grantsExecution` stay `false`, and
> automation, live execution and broker execution stay OFF.
> **Billing Step 10a (this change) records the STARTER DECISION.** Starter stays
> **unsold and unpurchasable**: it keeps its catalogue entry as a documented
> future concept, the plan comparison marks it **"Not available yet"** and
> explains that it is a catalogue concept only with **no enforced entitlement
> tier**, and nothing else changes — no internal plan value, no entitlement
> definition, no provider plan, no widened checkout / pricing / provisioning /
> activation / portal / entitlement gate and no Paystack change. The UI derives
> sellability from `BILLING_CHECKOUT_SELLABLE_PLANS` (Pro + Elite) and the
> twelve enforcement gates that would all have to be widened before Starter
> could be sold are inventoried under *Starter disposition* below. Step 10a is
> documentation and display copy only: **no route, no service, no migration, no
> schema change, no provider operation and no authority.**
> **Batch B delivers customer-facing non-immediate cancellation.** The C-1
> deferral is superseded: `POST /api/billing/cancel` (session-authenticated,
> empty `{}` body, rate-limited, no provider detail in the answer) stops
> FUTURE RENEWALS with the provider and preserves the paid period already
> purchased. The paid-through end is **derived** from the server-verified
> `paid_at` plus the purchased calendar-month interval at activation time,
> persisted once (`IS NULL` guard), and is labelled derived everywhere; a
> lapsed paid period reads as `expired` at read time with no scheduler or
> worker. **There is no immediate cancellation anywhere in this build.**
> See *Cancellation and the derived paid-through period (Batch B)* below. No
> provider-hosted cancellation portal exists or is claimed.
> R-1's bounded, read-only Settings view labelled **Verified Payment Records**
> is implemented at `GET /api/billing/verified-payment-records`, using only
> `billing_verified_transactions`. This implementation was explicitly
> authorized for the current task. The query is authenticated-user and
> server-configured provider-mode scoped; its strict DTO exposes only stored
> GHS minor-unit amounts and persisted paid/verified instants, capped at the 25
> newest records. The view discloses that it includes only transactions
> verified through VeltrixEye, not complete invoice, renewal, failure, or refund
> history. It creates no provider invoices/receipts, makes no Paystack calls,
> recalculates no FX, and changes no cancellation or entitlement behavior.
> Payment-method management and plan changes remain outside 9b; refunds /
> proration / dunning / production go-live remain out. Subscription lookup and
> non-immediate cancellation are adapter capabilities, not customer-facing
> authorization. This implementation performs no provisioning or provider
> calls. There is still no saved payment method, provider invoice history,
> refund/proration/dunning execution, live payment, production credential,
> production activation, or Starter selling (Step 10a records that as a
> decision, not as a pending gap). In-app non-immediate cancellation now
> exists — see the Batch B section; everything else in this list stands.
> **Receipt is still not confirmation**: the webhook receiver records deliveries; `POST /api/billing/sync` applies the canonical status mapping without confirming payment; `POST /api/billing/verify` records verified-transaction evidence after reconciliation — none of them changes subscription plan or grants execution. The only payment-confirmation authority is the out-of-band activation fact, written by a named operator with a stated reason.
> A payment receipt notification is sent ONLY after server-side verification
> records `billing_verified_transactions` (`POST /api/billing/verify`, fresh
> evidence only — never on replay), deduplicated as
> `payment_receipt:{evidence_hash}`. A notification failure never reverses or
> blocks the verified payment: the evidence row and its audit are committed
> first and the notification is best-effort out-of-band.
>
> **A non-commercial operator grant exists, and it is deliberately NOT a payment.** `npm run billing:grant` (`scripts/billing/grant-entitlements.ts` → `BillingEntitlementGrantService`, migration `0036_billing_entitlement_grants.sql`) records one immutable, append-only **non-commercial grant** for a named account — a standing operator authorization of a commercial entitlement tier for an account that made no purchase. It exists because the payment path is *correctly* closed to any account that has not paid: `BillingActivationService` refuses without verified payment evidence, and that evidence is only ever produced by a **real** provider read. The grant is therefore a **separate authority beside the payment path, not a shortcut through it**: it calls no provider, reads no key, consults no `PAYSTACK_MODE`, writes no subscription/evidence/activation/epoch/FX row, and has **no HTTP surface** (no route, no admin role, no token — `DATABASE_URL` is the whole trust boundary). `paymentConfirmed` remains derived from the 0034 activation fact alone and stays **`false`** for a granted account; `canAccessAutomation` stays `false` and automation/live/broker execution stay OFF. `GET /api/billing/me` discloses it read-only as `entitlementGrant: { plan }` (the tier, nothing else — no operator, no reason, no id, no payment field). See *Non-commercial operator grant*.
>
> **Account capabilities are only partially verified.** Whether this account
> can transact in **GHS** (AC1) or run **GHS recurring** subscriptions (AC2) is
> unverified, and no recurring end-to-end run has happened (AC7). The account's
> **GHS test-plan capability** has since been verified from operator-reported
> Dashboard evidence (a GHS 2.00 monthly test plan — capability evidence only,
> never an epoch), but none of the four production-shaped Pro/Elite ×
> monthly/annual sandbox plans exist yet, so AC5 is not fully cleared and no
> plan has been registered locally. See
> [paystack-provider-contract.md](./paystack-provider-contract.md) §7 and §7.1.
>
> **Pricing-lock lifecycle (Model C — "checkout-created commercial
> subscription"):** registration no longer creates a `subscriptions` row. A user
> with no row IS the free state (`free` / `active` / `paymentConfirmed: false`,
> free entitlements, no automation); the first commercial checkout is the ONE
> path that derives the active provider-plan epoch and its pinned FX price and
> writes the pricing snapshot, the sold subscription and the immutable pricing
> lock **together, in one database transaction** (one client, one `COMMIT`),
> still arbitrated by `UNIQUE (user_id)`. Nothing of a failed attempt survives
> — a refusal after the snapshot is written rolls the snapshot back with the
> subscription and the lock — and a checkout that loses the concurrent
> `UNIQUE (user_id)` race discards its candidate snapshot instead of leaving it
> unlinked. The lock stays a pricing
> fact: not payment confirmation, not entitlement activation, not execution
> authorization. Pre-existing rows with a NULL lock remain fail-closed
> (`pricing_lock_required`) with no remediation path in this change. The
> activation authority is a separate, now-implemented step (Billing Step 8): it
> reads the lock, never writes it, and it is reachable only out of band.
> See *The pricing-lock lifecycle — Model C*.
>
> PR1 (merged, `ab27948`) established the authoritative commercial catalogue;
> PR2 (merged) added the canonical billing contracts, the provider seam and
> migration `0031_provider_billing.sql`; PR3 (merged) added USD→GHS pricing, FX authority, provider-plan epochs and the sandbox Paystack adapter. **Step 7 adds payment evidence only, and Step 8 adds the out-of-band activation authority that reads it: neither changes a price or grants execution — `canAccessAutomation` stays `false` for every plan, and `grantsExecution`/`planChanged`/`entitlementsChanged` stay `false` in both.**

## Decisions (operator-confirmed)

| Decision | Value |
| --- | --- |
| Payment provider | **Paystack** |
| Currency | **USD** (single commercial currency) |
| Development credentials | **Sandbox / test keys only** — never committed, never in source control |
| Production credentials | Not present; a later billing PR |
| Render plan | **Free** — unchanged by billing work |
| Billing webhook / signature security | Later billing PRs (not PR2) |
| Migration 0031 | **Created in PR2** — `0031_provider_billing.sql`; migrations 0001–0030 stay byte-identical (now pinned by SHA-256 in the PR3 suite too) |
| Payment currency | **GHS.** The customer pays the GHS equivalent of the USD catalogue price; the catalogue stays USD |
| FX authority | **Server-controlled and versioned** (`billing_fx_rate_versions`). Never browser-supplied, never a market feed, never Paystack |
| FX freshness | **≤ 15 minutes** at pricing time (`pr3-usd-ghs-v1` policy). Older ⇒ refuse to start a new payment |
| Rounding | **One half-up step**, integer/BigInt only, on the final conversion. No floats anywhere in the billing path |
| Recurring GHS amount | **Locked at subscription creation** (`subscriptions.locked_pricing_snapshot_id`, immutable by trigger). A rate or catalogue change never reprices an existing subscriber |
| Refunds | Use the amount **actually charged**. A refund never re-rates |
| Disclosure | USD price (prominent) + exact GHS amount + rate, version and time. GHS is shown before payment |
| Migration 0032 | **Created in PR3** — `0032_billing_fx_and_pricing.sql`; migrations 0001–0031 are byte-identical |
| Migration 0033 | **Created in Step 7** — `0033_billing_payment_evidence.sql`; migrations 0001–0032 stay byte-identical — append-only `billing_verified_transactions` (durable payment evidence, Paystack sandbox only, integer minor units GHS exponent 2, unique provider ref + idempotency key, `evidence_hash`, no card/secrets, preserve redaction) |
| Paystack API integration | **Seven of eight seam operations** (`findCustomer`, `createCustomer`, `initializeCheckout`, `findSubscription` (`GET /subscription/:id_or_code`), `cancelSubscription` (non-immediate only), `verifySubscription` (`GET /transaction/verify/:reference`) — provider calls — plus `normalizeEvent`, a pure local normalization of delivered events). `POST /api/billing/checkout` initializes sandbox checkouts through `initializeCheckout` (PR-C); the Step 5.2 receiver (`POST /api/billing/webhook`) verifies deliveries and records them in `billing_provider_events` — it confirms nothing; **Step 7 `POST /api/billing/verify` verifies the caller's own checkout reference through `verifySubscription` and reconciles it against the immutable pricing snapshot before recording durable evidence in `billing_verified_transactions` — it likewise confirms no payment to entitlements**. Aggregate `implemented` stays `false`; only adapter-level `synchronizeSubscription` is unimplemented (core owns synchronization). Adapter capability is not self-service authorization |
| Provider plan mutation | **Never.** `PUT /plan` is never called; a price change is a NEW epoch + a NEW provider plan, and the previous epoch is retired locally |
| Entitlements / execution | **Unchanged.** `canAccessAutomation` stays `false` for every plan |
| Billing Step 9b — C-1 (cancellation) | **Superseded by Batch B — customer-facing non-immediate cancellation is DELIVERED.** `POST /api/billing/cancel` stops future renewals and preserves the paid period (derived paid-through end). There is still no immediate cancellation, no refund, no plan-change/payment-method verb and no provider-hosted portal is asserted to exist. |
| Billing Step 9b — R-1 (payment history) | **Delivered:** read-only **Verified Payment Records** view from existing `billing_verified_transactions` only. The authenticated-user and server-mode scoped `GET /api/billing/verified-payment-records` returns at most 25 newest records in a strict DTO with stored GHS minor amounts and persisted paid/verified times. It discloses that coverage is limited to transactions verified through VeltrixEye—not complete invoice, renewal, failure, or refund history. No provider invoice/receipt creation, Paystack call, FX recalculation, cancellation, or entitlement behavior. |

## Pricing decisions (D-1 … D-9)

The pricing rules the billing path obeys, numbered so that other documents,
migrations and code comments can cite one rule instead of restating it. Each
entry names a **refusal** as often as it names a computation.

| # | Decision |
| --- | --- |
| **D-1** | A subscription's price is **locked at creation** and is never recomputed from a later FX version, a later catalogue change or a later provider-plan change |
| **D-2** | Pricing uses **exactly one half-up rounding step**, in integer/BigInt arithmetic. No float, and no second rounding anywhere in the path |
| **D-3** | A **new** price may only use an FX version captured no more than **15 minutes** before the pricing instant (`BILLING_FX_POLICY.maxAgeSeconds = 900`). Older ⇒ refuse. A stale rate is never priced from |
| **D-4** | A **pending** checkout keeps the amount already quoted to the customer. FX freshness does not reprice it |
| **D-5** | The **USD catalogue is the only source of catalogue prices**. No price literal is restated in the pricing path and none is derived at runtime |
| **D-6** | A **refund never re-rates** the original purchase; it uses the amount actually charged |
| **D-7** | Local pricing and idempotency decisions are **deterministic** — the same inputs collapse onto the same snapshot row and the same `idempotency_key` |
| **D-8** | Locked-subscription verification **never re-rates**. An FX version ageing out does not change a locked amount |
| **D-9** | **Provider-plan epoch pricing** — an epoch freezes its GHS amount at registration. See below |

**D-3 is a freshness rule for pricing *instants* only**: creating a new one-off
price, or registering a new provider-plan epoch. It is not a rule that keeps
re-validating an amount a customer has already been shown (D-4), an amount a
provider plan is already registered at (D-9), or an amount already locked to a
subscription (D-1, D-8).

### D-9 — Provider-plan epoch pricing

A Paystack provider-plan epoch (`billing_provider_plans`) **freezes its GHS
amount when the epoch is registered**:

- The amount is fixed **at registration**, from an FX version that is **fresh at
  registration time** — no more than 900 seconds old (D-3).
- `amount = half_up(catalogue USD minor amount × epoch FX rate)` — one half-up
  step, integer arithmetic (D-2, D-5).
- The epoch amount is **immutable after registration**. The schema refuses the
  edit, and nothing in the billing path recomputes it.
- **A later FX version does not invalidate or reprice an existing active
  epoch.** A new rate is a reason to *consider* a new epoch, never a reason to
  change an old one.
- **Plan-bound checkout derives its pricing snapshot from the active
  provider-plan epoch** — the epoch's amount, the epoch's FX version and the
  epoch's FX facts.
- **The epoch's FX facts are the disclosed FX facts** for that plan-bound
  checkout: the rate, version and time the epoch was registered at — not a live
  rate.
- A **new provider plan plus a new epoch** is required only when an operator
  **deliberately** changes the price: retire the epoch (`active → retired`,
  one-way) and register a new one bound to a new provider plan.
- **Existing locked subscriptions are never repriced** (D-1, D-8) — not by a
  later FX version, not by a new epoch, and not by retiring the epoch they were
  sold under.

**The governing recurring-plan invariant:**

> The GHS amount a Paystack plan charges is fixed at the moment the epoch is
> registered, equals `half_up(catalogueUsdMinor × epochRate)` computed under a
> then-fresh FX version, and is thereafter the only amount that may be quoted,
> initialized, locked or verified for that epoch. It changes only by retiring
> the epoch and registering a new one bound to a new provider plan; it is never
> recomputed from a later FX version.

#### Implementation boundary — what D-9 does not ship yet

- The **epoch-derived pricing entry point is `priceFromProviderPlanEpoch`**
  (`packages/core/src/billing/pricing.ts`). D-9 is the decision; that function
  is the implementation: it derives a plan-bound snapshot from an active epoch
  without re-rating it.
- Plan-bound checkout **fails closed** rather than silently repricing an old
  epoch: no active epoch ⇒ `plan_not_registered`; an
  epoch that does not authorize the requested amount exactly ⇒ `plan_mismatch`
  (`assertProviderPlanMatches`). A refusal is the intended behaviour here, not a
  gap to be worked around.
- The **15-minute freshness rule applies to NEW one-off pricing and to NEW
  provider-plan epoch registration** — never to an already-registered epoch at
  checkout time. An epoch whose FX version is now hours old is still valid; what
  is invalid is *deriving a new amount* from it.
- The existing **GHS 2.00 test plan `PLN_u0l4961hhipl6ek` is capability evidence
  only and must NEVER be registered as a `billing_provider_plans` epoch**
  ([paystack-provider-contract.md](./paystack-provider-contract.md) §7.1). Its
  amount is not FX-derived, no FX version exists to pin it to, and its
  single-invoice shape contradicts a recurring epoch.

## Authoritative commercial catalogue

The catalogue is defined exactly once, deeply frozen and validated at module
load:

- `packages/contracts/src/billing-catalogue.ts` — the single catalogue object,
  its Zod schemas and the compatibility mapping to the internal plan values.
- `packages/core/src/billing/catalogue.ts` — the **server-side authority**: it
  validates the catalogue when the module is imported (a malformed catalogue is
  a boot failure, never a silent fallback) and exposes the server accessors.

| Plan | Monthly (USD) | Annual (USD) | Active strategies | Markets | Trade frequency |
| --- | --- | --- | --- | --- | --- |
| **Starter** *(catalogue concept — not sold)* | $15 | $150 | 1 | 1 market category | Delayed / limited |
| **Pro** | $39 | $390 | 5 | Forex + crypto + stocks | Real-time |
| **Elite** | $99 | $990 | Unlimited | Forex + crypto + stocks | Real-time + priority execution |

Notes:

- **Starter is a catalogue concept only (Billing Step 10a).** Its prices and
  descriptors document a possible future tier: the plan is **not sold, not
  purchasable and has no enforced entitlement tier**, and the plan comparison
  shows it as "Not available yet". Pro and Elite are what is sold. See
  *Starter disposition*.
- Prices are **operator-defined** and stored as integer minor units (USD cents)
  alongside a display string. They are not derived or recalculated anywhere.
- Annual pricing is exactly as defined above (each annual amount equals ten
  monthly amounts). It is not reinterpreted by code.
- "Active strategies", "markets" and "trade frequency" are **commercial
  descriptors** of what each tier is sold as. They are not the enforced
  entitlement numbers (see below).

The old placeholder plan table in the web UI (a hand-written `Free $0 /
Starter $29 / Pro $99` list with invented limits) is **gone**: the plan
comparison now renders from this catalogue, so there is one source of truth.

## Three layers, deliberately separate

1. **Commercial catalogue** — what is *sold*: Starter/Pro/Elite, USD prices,
   and the advertised active-strategy / market / trade-frequency descriptors.
   Display and pricing only; it grants nothing.
2. **Entitlement enforcement** — what the server *enforces today*:
   `packages/core/src/billing/entitlements.ts` (`getEntitlements`) plus the
   atomic limit checks in the routes. **Unchanged by PR1 and by PR2.** Limits
   are still resolved from the internal plan value and subscription status.
3. **Future execution capabilities** — automation, live execution and broker
   execution. **Still OFF for every plan.** They are gated by
   `canAccessAutomation` (currently `false` for all plans), the execution
   gate stack and Gate 9 — none of which the catalogue touches.

### "Priority execution" (Elite) is not an execution capability

Elite's *Real-time + priority execution* row is a **commercial entitlement
definition only**. It does **not**:

- enable live execution or broker execution;
- wire B1 composition or the B2 submit boundary;
- bypass Gate 9 (or any other execution gate);
- change `canAccessAutomation`;
- add MT5/Exness support, broker credentials, or an order-placement route.

This is enforced by the type system as well as by documentation: every entry
carries `capabilityGrants` typed as
`{ liveExecution: false; brokerExecution: false; automation: false }` and
`tradeFrequency.grantsExecution: false`, so the catalogue cannot express a
capability grant.

## Compatibility boundary — commercial catalogue ⇄ stored plan values

The database stores **internal** plan values `free` / `pro` / `premium`
(CHECK-constrained in migration `0001` `users.plan` and migration `0014`
`subscriptions.plan`). The commercial catalogue is `starter` / `pro` /
`elite`. PR1 renamed nothing and migrated no user, and **PR2 does not either**:
migration 0031 leaves both CHECKs exactly as they are and adds the commercial
vocabulary in a separate column instead.

The two vocabularies coexist through an explicit, documented mapping that is
**display/commercial only** — entitlement enforcement never consults it. Since
PR2 the mapping is also enforced by the database
(`subscriptions_catalogue_plan_mapping_check`):

| Internal value (stored) | Commercial plan | Mapped today? |
| --- | --- | --- |
| `free` | — (default, not sold) | n/a — `catalogue_plan` must be `NULL` |
| `pro` | **Pro** ($39 / $390) | ✅ 1:1, same name |
| `premium` | **Elite** ($99 / $990) | ✅ highest internal tier |
| — | **Starter** ($15 / $150) | ❌ no internal value yet → needs a **later** migration + an entitlement decision. **Billing Step 10a keeps it that way on purpose: Starter is not sold in this build — see *Starter disposition*** |

Consequences:

- An existing `pro` user keeps exactly the limits they have today; we simply
  also call their tier "Pro" commercially.
- An existing `premium` user keeps exactly the limits they have today; they are
  shown the **Elite** catalogue row (same `canAccessAutomation: false`, same
  numbers — the name changes, the enforcement does not).
- A `free` user keeps the free entitlement set; free is not a sold tier and has
  no catalogue row. Since Model C a free user typically has **no
  `subscriptions` row at all** (`UserService.create` provisions none), and the
  missing row is what resolves to free — see *The pricing-lock lifecycle —
  Model C*.
- **Starter still cannot be sold.** Migration 0031 persists the *catalogue*
  identity of a provider-backed subscription, but it deliberately does **not**
  add an internal plan value for Starter: doing so would create a plan whose
  entitlements are undefined (it would fall through `getEntitlements()` to the
  free set) and would therefore be an entitlement change, which is outside
  PR2's scope. `unmappedCommercialPlans()` still returns `['starter']`, and the
  database enforces the same fact (see below). Billing Step 10a confirms the
  boundary rather than crossing it: Starter is not sold, and the twelve gates
  that would all have to widen first are inventoried under *Starter
  disposition*.

If a later change would require altering the stored enum or migrating existing
users, that is the point to stop and widen scope deliberately — it was not part
of PR1 and it is not part of PR2.

## Billing persistence model (PR2 — migration `0031_provider_billing.sql`)

Migration 0031 is the next migration after 0030, is **additive and
forward-only**, and changes no historical migration (0001–0030 are
byte-identical; the suite `packages/core/test/billing-pr2-migrations.test.ts`
pins recorded SHA-256 checksums for 0001, 0014 and 0030). It contains no
`UPDATE`, no `INSERT`, no `DELETE`, no `DROP`, no `RENAME` and no redefinition
of an object created earlier — every existing row survives untouched.

It persists provider-backed billing state in **three places**, none of which is
a second entitlement system:

### 1. `subscriptions` — the one authoritative row, extended

`subscriptions` (0014) stays the single subscription row per user
(`UNIQUE (user_id)`) and the **only** source entitlements are resolved from:
`getEntitlements(plan, status)`. 0031 adds columns; it renames nothing, drops
no constraint and does not weaken the 0014 `plan`/`status` CHECKs.

| Group | Columns (all new) | Purpose |
| --- | --- | --- |
| Commercial identity | `catalogue_plan`, `billing_interval`, `currency`, `catalogue_version` | Which catalogue plan/interval a subscription was sold as. `currency` is pinned to `USD`; `catalogue_version` records `BILLING_CATALOGUE_VERSION`. **No price is stored** — the catalogue stays the only price source. |
| Provider identity | `billing_customer_id` → `billing_customers`, `provider_plan_id`, `provider_subscription_code`, `provider_reference`, `provider_state` | Reference identifiers only. `provider_state` is the **canonical** provider-reported lifecycle (`unprovisioned`, `pending`, `active`, `trialing`, `past_due`, `cancelled`, `unsubscribed`, `expired`, `unknown`) — a provider-specific status word is normalized behind the seam before it can be stored. |
| Period / cancellation | `cancel_at`, `cancelled_at`, `cancellation_reason` (with 0014's `current_period_start/end`, `cancel_at_period_end`) | Period coherence (`start < end`) and cancellation coherence are CHECK-enforced. |
| Synchronization | `sync_state`, `last_sync_source`, `last_synced_at`, `sync_required`, `last_event_idempotency_key`, `state_version` | Bookkeeping, written since Later-billing-PR #7 by `BillingSubscriptionSyncService` only. Defaults are inert (`never_synced` / `none` / `false` / `1`); `state_version` cannot decrease (trigger), so a stale writer loses. |

Invariants the database enforces:

- `plan` remains exactly `free | pro | premium` — **no value was added,
  renamed or removed**, on `users.plan` (0001) or `subscriptions.plan` (0014).
- `catalogue_plan` is bound to the canonical compatibility mapping
  (`pro` → `pro`, `premium` → `elite`, `free` → none) by
  `subscriptions_catalogue_plan_mapping_check`. `catalogue_plan = 'starter'`
  is therefore **rejected for every internal plan value**: the database encodes
  the same fact as `unmappedCommercialPlans()`.
- `billing_interval` requires a `catalogue_plan`; provider columns require a
  `provider`; `provider` is pinned to `paystack`.
- A provider subscription identifier belongs to exactly one row
  (`UNIQUE (provider, provider_subscription_id)` and the same for
  `provider_subscription_code`). A pre-flight refuses the migration outright —
  without modifying data — if existing rows would violate it.

### 2. `billing_customers` — provider customer identity

One row per `(provider, user)`, holding the provider's customer id/code, the
normalized lowercase account email, a lifecycle status
(`unprovisioned | provisioned | suspended | unavailable`) and `provisioned_at`.
A provisioned customer must carry a provider identifier, and neither
`provider_customer_id` nor `provider_customer_code` can be shared by two users.
Reference identifiers only: no credential, card or bank detail is storable.
Deleting a customer clears `subscriptions.billing_customer_id`
(`ON DELETE SET NULL`) instead of cascading away the authoritative row.

### 3. `billing_provider_events` — append-only idempotency ledger

The durable record a provider event needs so a replayed or duplicated delivery
collapses onto one row:

- `idempotency_key` — `sha256(provider | provider_event_id | event_type |
  occurred_at | payload_hash)`, **UNIQUE**;
- `(provider, provider_event_id)` — **UNIQUE** where present;
- `event_type` — the **canonical** vocabulary only
  (`customer.*`, `payment.*`, `subscription.*`, `invoice.*`, `unrecognized`);
  a provider-specific name such as `charge.success` is rejected, so
  normalization must happen behind the seam;
- `payload_hash` — sha256 of the received payload. **The payload itself is
  never stored** (same redaction posture as the Gate 9 receipt ledger, 0029),
  and credential-shaped text is rejected in `failure_reason`;
- `(subscription_id, user_id)` — a composite FK to `subscriptions (id,
  user_id)`, so an event can never be bound to another user's subscription
  (the 0025 tenant-integrity pattern); both are set or both are `NULL`;
- identity columns are immutable (trigger) and an **unprocessed event cannot be
  deleted** (trigger) — a crash or a cleanup job cannot erase evidence of an
  unapplied provider event.

In PR2 nothing read or wrote these tables. Since **Step 5.2**,
`billing_provider_events` rows are appended by exactly ONE writer — the secure
webhook receiver (`POST /api/billing/webhook`), which appends `received` rows
and never processes them onwards. Since **Later-billing-PR #7**, the ONLY
processing transitions (`received → processed | ignored | failed`) and the
ONLY writes of the subscription synchronization columns come from
`BillingSubscriptionSyncService` (`POST /api/billing/sync`); no worker or
scheduler applies events. `billing_customers` still has no route-wired
writer. `subscriptions_sync_required_idx` exists so a later scheduled
synchronization does not need another migration — PR #7 needed none.

## Pricing in GHS (PR3 — migration `0032_billing_fx_and_pricing.sql`)

The catalogue is USD and stays USD. What a customer **pays** is the GHS
equivalent of the USD price, computed on the server from an FX version an
operator published. Four pieces make that safe.

### 1. The FX authority — `billing_fx_rate_versions`

Append-only and immutable: one row per published rate version, expressed as an
exact scaled integer (`rate = fx_rate_scaled / 10^fx_rate_scale`; 12.5 GHS/USD is
`12500000 @ 6`). There is no float column anywhere in the pricing path.

- `UNIQUE (base, quote, effective_from)` — one rate per pair per instant. Two
  versions effective at the same moment are a **contradiction**, not a choice:
  the resolver refuses to guess.
- `captured_at <= effective_from` — a version can never be **back-dated**, so a
  past payment can never be repriced by a later insertion.
- A published version is **never edited and never deleted** (trigger, SQLSTATE
  `27000`). A correction is a new version with a later `effective_from`.
- Provenance is canonical (`db | ops | import | config`) and credential-shaped
  labels are refused outright.

`packages/core/src/billing/fx-rate-versions.ts` resolves the newest version
effective at or before the requested instant, refuses a version older than
`BILLING_FX_POLICY.maxAgeSeconds` (900 s), refuses an ambiguous set, and never
touches the network. The clock is injected.

### 2. The pricing boundary — `pricing.ts`

One implementation, integer-only:

```
payable = (2·usdMinor·rateScaled + 10^scale) / (2·10^scale)     // half-up, one step
```

- The USD amount comes from the **catalogue** (`cataloguePriceMinor`) and from
  nowhere else: no price literal is restated in the pricing module, and a source
  assertion proves it.
- An unsellable plan (Starter) and a below-minimum amount (documented GHS
  minimum ₵0.10 = 10 pesewas) are refused — never rounded up into a charge.
- A stale, future-dated, foreign or malformed FX snapshot refuses to price.
- `verifyPricingSnapshot()` validates an **existing** snapshot **without**
  re-rating it: ageing a rate never invalidates an amount a customer already
  authorized (D-1/D-4/D-8), and a provider-reported amount that differs from the
  authorized one — in either direction — is an incident.
- `pricingIdempotencyKey()` derives a deterministic 64-hex local key, so the
  same decision always collapses onto the same row (`UNIQUE idempotency_key`).

### 3. Provider-plan epochs — `billing_provider_plans`

An epoch maps a commercial (plan, interval) to the exact GHS plan a provider
charges in, pinned to the FX version and pricing/catalogue versions it came from.

- ONE **active** epoch per (provider, mode, plan, interval, currency) — a second
  active epoch is a database conflict, never "newest wins".
- Sandbox only (`mode = 'test'`), GHS only, **Pro/Elite only** (Starter is not
  sellable), amount ≥ ₵0.10.
- Everything that defines *what is charged* is **immutable**; the only permitted
  change is `active → retired`, it is one-way, and epochs are never deleted.
- `assertProviderPlanMatches` (core) compares an epoch against an authorized
  snapshot on provider, mode, plan, interval, currency + exponent, exact amount,
  provider plan identifier, FX version, pricing policy and active status — and
  the Paystack adapter calls exactly that function, so there is one
  implementation of the rule.
- **The amount an epoch freezes at registration — and why a later FX version
  never changes it — is D-9.** An epoch's FX facts are the FX facts disclosed on
  a plan-bound checkout, and plan-bound checkout derives its snapshot from the
  active epoch rather than re-rating it. See *Pricing decisions (D-1 … D-9)*.

### 4. The lock — `subscriptions.locked_pricing_snapshot_id`

`billing_pricing_snapshots` records ONE pricing decision (USD amount, GHS
amount, FX facts, rounding mode, policy/catalogue versions, local idempotency
key) and is append-only: it is evidence of what was quoted and charged. A
snapshot's FX facts must be **exactly** those of the version it references
(BEFORE INSERT trigger), and it can never be updated or deleted.

A sold, provider-backed subscription carries that snapshot in
`subscriptions.locked_pricing_snapshot_id`, written **at creation** and
**immutable afterwards** — not to a newer snapshot, not to another amount, not
to `NULL`. The database refuses a late lock too: the price is written when the
subscription is created, or the subscription has no price.

`subscriptions.currency` and `CHECK (currency = 'USD')` are untouched: the
**commercial** currency stays USD, and the lock's scope guard only *reads* it.

### 5. The pricing-lock lifecycle — Model C ("checkout-created commercial subscription")

**The subscription row is a commercial artefact, so it is created by the
commercial event — the first checkout — and by nothing else.**

```text
registration (UserService.create)     → user row + session/audit only. NO subscriptions row.
user with no subscriptions row        → free fallback: plan 'free', status 'active',
                                        paymentConfirmed false, FREE entitlements,
                                        canAccessAutomation false, no provider
first commercial checkout             → active provider-plan epoch + pinned FX price
                                        → ONE transaction (one client, one COMMIT):
                                            pricing snapshot + sold subscription +
                                            immutable pricing lock
                                        → failed attempt: none of the three is committed
                                        → lost UNIQUE (user_id) race: the candidate
                                          snapshot is discarded; the winner's lock wins
existing NULL-lock row                → pricing_lock_required (fail closed, unchanged)
```

**Atomicity is a property of one transaction, not of application ordering.**
The pricing *decision* is derived before the transaction opens (epoch + FX
**reads** only). The pricing *snapshot row* is then INSERTed inside
`obtainLock()` — on that transaction's own `PoolClient`, immediately before the
subscription row that locks it — so the snapshot INSERT and the subscription
INSERT/lock are the same unit of work for the database. No snapshot of this
sale is written on the pool, and none is written before `BEGIN`.

| Rule | Where it lives |
| --- | --- |
| Registration creates the user exactly as before — same single INSERT, same transaction, same unique-email conflict mapping, same `users.plan` default — and **no billing state** (no `subscriptions` row, no `billing_customers` row, no pricing snapshot, no provider call) | `packages/core/src/auth/users.ts`. There is no billing, FX or provider import in that module |
| A **missing** `subscriptions` row IS the supported free state: `plan: 'free'`, `status: 'active'`, `paymentConfirmed: false`, `FREE_ENTITLEMENTS`, `canAccessAutomation: false`, `providerStatus = { provider: null, providerState: null, paymentConfirmed: false }`, and `subscription.id = ''` (nothing was ever sold, so there is no commercial identity to report) | `getBillingState` (`packages/core/src/billing/subscriptions.ts`) and every entitlement reader — `resolveEntitlements('free', 'active', null)`. No row is invented to represent free access |
| The **only** commercial creation path is the first `BillingCheckoutService.checkout()` for a row-less user: it derives the active provider-plan epoch, pins the epoch's FX version/amount into a pricing decision, then — inside ONE transaction — INSERTs that decision's pricing snapshot and the sold subscription (`provider = 'paystack'`, `provider_state = 'pending'`, `locked_pricing_snapshot_id = <snapshot>`), and COMMITs. Snapshot, subscription and lock commit together or not at all | `packages/core/src/billing/checkout.ts` (`obtainLock`, `ON CONFLICT (user_id) DO NOTHING`). Pricing authority stays in `pricing.ts`/`provider-plans.ts`; nothing is recomputed here |
| **The snapshot INSERT rides the subscription/lock transaction.** The decision is computed before `BEGIN` (epoch + FX reads only); `obtainLock()` then writes it with `new BillingPricingSnapshotStore(client).create(...)` on the transaction's own client, wrapped in a `SAVEPOINT`. Any failure after that INSERT — subscription refusal, a NULL-lock winner, a pricing-verification refusal, a rollback — `ROLLBACK`s the snapshot with everything else, so no unlinked append-only pricing decision is left behind | `packages/core/src/billing/checkout.ts` (`obtainLock`); covered by the rollback and concurrency tests in `packages/core/test/billing-checkout.test.ts` |
| **Concurrency arbitration is the database's**, not the service's: `UNIQUE (user_id)` (`subscriptions_user_id_idx`, 0014) decides which racing first checkout creates the row; the loser re-reads the committed winner and uses ITS lock. `FOR UPDATE` cannot lock an absent row, so the INSERT is the arbiter. Because the snapshot is written inside that same transaction, the loser also `ROLLBACK TO SAVEPOINT`s its own candidate snapshot: concurrent first checkouts leave exactly one subscription, one snapshot and one lock, whether they priced the same plan or different ones | as before — unchanged by Model C; the losing candidate is now discarded with its attempt |
| The **client supplies the catalogue plan and interval only**. It cannot supply a snapshot, an amount, an FX rate, a provider plan id, a user id or a callback/return authority: the request body is `.strict()` on `{ cataloguePlan ∈ {pro, elite}, interval ∈ {monthly, annual} }`, and the provider call is built entirely from the locked snapshot | `billingCheckoutInputSchema` + `billingCheckoutRequestSchema` |
| **The pricing lock is a pricing/quote fact — and nothing else.** It is written when the commercial subscription is created, and it is **not** payment confirmation, **not** entitlement activation and **not** execution authorization: the checkout response buys nothing, `paymentConfirmed` stays `false`, and the provider-backed row resolves to `FREE_ENTITLEMENTS` | migration 0032 + `resolveEntitlements` |
| **The lock is immutable.** Migration 0032's `subscriptions_locked_pricing_immutable` trigger refuses repointing, re-rating AND clearing: `NULL` → non-NULL can never be written after creation. A price change applies to NEW subscriptions only | migration 0032 (**unchanged by Model C; 0001–0033 are byte-identical**) |

**Why registration used to create a free row, and why it no longer does.** The
0014-era free row had `provider IS NULL` and `locked_pricing_snapshot_id` did
not exist yet (it arrives additively in 0032), so the row could not carry a
price. Once 0032 made the lock immutable at creation, an eager
`free`/`active` row could never become a commercial one — the only thing it
could do is make the first checkout fail closed with `pricing_lock_required`.
Model C removes the premature row instead of weakening the invariant: the
free state is represented by the ABSENCE of a commercial record, which is also
what "nothing has been sold yet" means.

**Legacy NULL-lock rows remain fail closed — deliberately.** Any subscription
row that already exists with `locked_pricing_snapshot_id IS NULL` (created by
the previous registration behaviour, by the 0014 backfill, or by an operator)
continues to be refused at checkout with `pricing_lock_required`, and the
0032 trigger refuses to attach a lock to it later. This milestone adds **no
remediation path, no migration, no backfill and no repair job** for those rows;
they are handled by operators out of band. Do not "fix" one by editing the
trigger.

**The out-of-band handling for those rows is now an operator CLI:** the
`npm run billing:remediate:legacy-free-row` command deletes
ONE legacy free placeholder row — `free`/`active`, provider-less, no catalogue
plan, no pricing lock, no period/cancellation/sync fact and no evidence — after
re-asserting that whole predicate in the DELETE's own `WHERE` clause, and it
writes one `billing.legacy_free_row_removed` audit event in the SAME
transaction (dry run by default; `--apply` commits). It never UPDATEs a
subscription (the lock and the 0032 trigger are untouched), never deletes a
sold or evidenced row and never runs automatically. This is a *row-specific
repair*, not a migration/backfill/repair job as those terms are used above:
nothing deploys it, and it does nothing until a named operator runs it against
one named account. See *Legacy free placeholder remediation* below.

**Adjacent steps stay separate and unimplemented here.**

- **Step 4 operator provisioning remains a prerequisite:** no provider-plan
  epoch and no FX version are published by this change, so a row-less checkout
  still fails closed with `plan_not_registered` until an operator runs the
  Step 4 runbook (dashboard plans + FX publication + one registration call).
  Provisioning registers pricing authority for future sales; it never repairs
  an existing row.
- **The activation/confirmation authority is a SEPARATE step, now delivered by
  Billing Step 8.** Payment evidence, entitlement activation, webhooks,
  synchronization and execution are separate concerns from the pricing lock,
  and the lock grants none of them. Nothing in Model C may be used as a
  substitute for that authority: the lock is a pricing fact, and only the
  out-of-band activation fact authorizes a paid entitlement.
- **Epoch-retirement race — FIXED in its own change.** An active epoch could
  previously be *retired* between the active-epoch lookup and the
  pricing-lock creation, because the epoch read was not taken under
  `FOR SHARE` and no active re-check was performed inside the lock
  transaction (the outcome was fail-closed rather than unsafe — the lock was
  created from what was active at lookup time, and the Paystack adapter
  independently refuses a retired/mismatched epoch, so no charge was
  initialized — but the stale lock persisted). `BillingCheckoutService` now
  re-validates the candidate epoch **by id, on the lock transaction's own
  client, under `FOR SHARE`**, before the snapshot INSERT: the row is parsed
  through the canonical epoch contract in the configured provider domain,
  must still be `active`, and must match the candidate snapshot exactly
  (`assertProviderPlanMatches` — the adapter's own comparison). `FOR SHARE`
  serializes against the retirement `UPDATE`: a retirement that committed
  first is seen and refused (`retired`); one that arrives second waits for
  the lock to commit, so the sale was authorized by an epoch active at its
  lock instant. A refusal rolls the whole transaction back — no snapshot, no
  subscription, no lock, no provider call — and never selects or reprices
  onto a replacement epoch. Existing locked rows never enter this path:
  retirement after a sale neither rewrites nor re-validates that sale's lock.
  Pinned by the deterministic interleaving tests in
  `packages/core/test/billing-checkout.test.ts` (retirement and full rotation
  injected between the active lookup and the lock).

### 6. The sandbox adapter and its composition

`packages/providers/paystack` implements three documented provider operations
(`findCustomer`, `createCustomer`, `initializeCheckout`) against
`https://api.paystack.co`, accepts **`sk_test_` keys only**, performs exactly one
HTTP attempt (no retry, no idempotency header — Paystack documents neither for
outbound calls), prices nothing and converts nothing. It also implements
`normalizeEvent` (Step 5.1) as a **pure** function over the four event payloads
Paystack publishes — no transport, no clock, no database. Since Step 5.2 the
**receiver that delivers to it exists outside the adapter**
(`apps/api/src/billing-webhook.ts` + `packages/core/src/billing/webhook.ts`),
so the package itself remains receiver-free by a pinned test. Everything else
rejects with `PaystackNotImplementedError`, and `implemented` stays **`false`**.

`apps/api/src/billing-composition.ts` registers the adapter **only** when a
sandbox key is configured; with no key the registry stays empty, so a caller
that reaches for billing gets a loud failure rather than a half-configured
provider. Registration depends on stable prerequisites only — a rate ageing out
after 15 minutes must not unregister the provider; data-dependent decisions are
made per call and fail closed there.

Details, including the exact documented facts and the two documented 404s, are
in [paystack-provider-contract.md](./paystack-provider-contract.md).

### What PR3 deliberately leaves undone

| Item | Why |
| --- | --- |
| Provisioning Pro/Elite sandbox plans | **AC5** partially verified — GHS test-plan **capability** is confirmed (contract §7.1), and the Step 4 provisioning **workflow** now exists (`provisioning.ts`), but the four production-shaped plan IDs do not exist yet, so nothing may be sold. The GHS 2.00 test plan is capability evidence only and is never registered |
| GHS recurring end-to-end | **AC7** unverified |
| Checkout UI | Out of scope — the checkout **route** now exists (PR-C: `POST /api/billing/checkout`, reaching `initializeCheckout` for sandbox sessions only); no web surface drives it |
| ~~Webhook receiver + signature processing~~ | **Delivered by Step 5.2** (`POST /api/billing/webhook`): `x-paystack-signature` verification (HMAC-SHA512 over the RAW body, constant-time), a documented source-IP allow-list, per-IP rate limiting, local subject resolution, and exactly one `billing_provider_events` row per verified delivery (replays collapse; refused deliveries are kept as `unrecognized` evidence). **Receipt only** — no confirmation, no synchronization, no entitlement effect (step 6b below) |
| ~~Subscription read/verify/sync~~ | **Delivered by Later-billing-PR #7** (`POST /api/billing/sync`): verification through the documented `GET /transaction/verify/:reference` read, synchronization through `SUBSCRIPTION_STATUS_FOR_PROVIDER_STATE`. Sync now prefers `findSubscription` for a bound subscription code/id; otherwise it uses transaction verification, whose lifecycle state is `unknown` → manual review. Subscription reads can supply lifecycle state through the canonical mapping; neither read grants paid entitlements |
| Cancellation | The documented disable operation needs the subscription code **and** its `email_token`, which this build does not persist |
| Refunds, proration, dunning | Out of scope |

## Provider seam (PR2 — boundary only)

| Layer | File | Role |
| --- | --- | --- |
| Canonical contracts | `packages/contracts/src/billing-provider.ts` | Zod-validated, `.strict()`, provider-neutral representations: provider identity, customer identity, plan/interval identity, subscription state, provider-reported subscription state, provider event identity, normalized billing events, synchronization results. |
| Server-side seam | `packages/core/src/billing/provider.ts` | The `BillingProvider` interface, the seam's request/result schemas, an empty `BillingProviderRegistry`, a fail-closed placeholder, and pure hashing helpers. |
| Catalogue authority | `packages/core/src/billing/catalogue.ts` (PR1, unchanged) | The only source of plans, prices and limits. The seam resolves plan identity and amounts **through** it. |
| Entitlement enforcement | `packages/core/src/billing/entitlements.ts` (unchanged) | Resolves limits from the internal `plan` + `status`. It neither imports nor consults the seam or the catalogue. |

The seam declares exactly the operations a later Paystack PR must implement —
`findCustomer`, `createCustomer`, `initializeCheckout`, `findSubscription`,
`verifySubscription`, `synchronizeSubscription`, `cancelSubscription`,
`normalizeEvent` — and **implements none of them**:

- `createBillingProviderRegistry()` starts **empty**; nothing anywhere
  registers a Paystack provider.
- `createUnimplementedBillingProvider()` is the fail-closed placeholder: every
  operation rejects with `BillingProviderNotImplementedError` (`code:
  'billing_provider_not_implemented'`), so a caller that reaches for the seam
  today gets a loud, honest error instead of a silent no-op or an accidental
  network call.
- `provider.ts` imports `node:crypto`, `zod`, `@veltrixeye/contracts` and
  `./catalogue.js` — nothing else. It contains no HTTP client, no endpoint, no
  credential handling and no `process.env` read, and it restates no price
  (asserted by `packages/core/test/billing-provider.test.ts`).
- `live` is pinned to `false` by the type **and** guarded at registration:
  billing is not an execution transport and can never be wired as one.

Provider-specific detail stays behind the boundary. A future Paystack adapter
normalizes what the provider says into these contracts; because every schema is
`.strict()`, a provider-shaped extra field is a validation failure rather than
a pass-through.

### One path from provider state to authoritative status

`SUBSCRIPTION_STATUS_FOR_PROVIDER_STATE` (contracts) is the only mapping from a
canonical provider state onto the authoritative 0014 status vocabulary:

| Provider state | `subscriptions.status` | Note |
| --- | --- | --- |
| `active` | `active` | |
| `trialing` | `trialing` | |
| `past_due` | `past_due` | still entitled today, per `getEntitlements` |
| `cancelled`, `unsubscribed` | `canceled` | 0014 spells it `canceled` |
| `expired` | `expired` | |
| `unprovisioned`, `pending`, `unknown` | `null` — **no change** | never applied silently; flagged for manual review |

`null` means "this provider state does not authorize a status change": the
authoritative status stays exactly as it is and the sync result must carry
`requiresManualReview: true`. An ambiguous or unmodelled provider state can
therefore never widen an entitlement — the fail-safe direction. The
synchronization result additionally pins `planChanged`, `entitlementsChanged`
and `grantsExecution` to `false` at the type level: synchronization moves
status, period and cancellation state, never the plan value and never an
execution capability.

## Read-side entitlement hardening — provider-backed rows fail closed

Checkout initialization (`BillingCheckoutService`, `POST /api/billing/checkout`)
INSERTs the subscription row **before any money moves**. Since Model C this is
the FIRST commercial checkout of a user with no subscription row (registration
no longer creates one — see *The pricing-lock lifecycle — Model C*):

```sql
INSERT INTO subscriptions (…, status, provider, provider_state, locked_pricing_snapshot_id)
VALUES (…, 'active', 'paystack', 'pending', <snapshot>)
```

`status = 'active'` is the authoritative 0014 lifecycle value and `plan` is the
internal value the requested commercial plan maps onto (`pro` / `premium`). Read
through `getEntitlements(plan, status)` alone, that row therefore looked exactly
like a paid subscription — while nothing had been charged. An initialized
checkout is not a payment, and no `provider_state` value can make it one: the
Step 5.2 webhook receiver only *records* deliveries (with
`x-paystack-signature` verification), Step 7 records verified-transaction
**evidence**, and neither is authority. Since Billing Step 8 the only
payment-confirmation authority is the immutable **activation fact** an operator
writes out of band (see *Activation authority (Billing Step 8)* below).

### The rule

| Subscription row | Activation fact | Entitlements |
| --- | --- | --- |
| **no row at all** (every user who has never checked out — the Model C free state) | — | `FREE_ENTITLEMENTS` via `resolveEntitlements('free', 'active', null, false, null)` — reported as free/active/unconfirmed |
| `provider IS NULL` (every historical row) | none (the database refuses one for such a row) | `getEntitlements(plan, status)` — **unchanged** |
| `provider IS NULL` | one exists | `FREE_ENTITLEMENTS` — incoherent, fail closed |
| `provider IS NOT NULL` (any checkout row) | none — no evidence, no verification, no sync and no `provider_state` value substitutes | `FREE_ENTITLEMENTS` — regardless of `status` or `provider_state` |
| `provider IS NOT NULL` | one exists (Billing Step 8) | `getEntitlements(plan, status)` — the paid tier the operator authorized |
| **any row, or no row at all** | — (a **non-commercial operator grant** exists, Billing Step 0036) | `getEntitlements(grant, status)` — the granted tier, still gated by the authoritative lifecycle, and `paymentConfirmed` stays `false` |

### The implementation

- **`packages/core/src/billing/entitlement-resolution.ts`** — one function,
  `resolveEntitlements(plan, status, provider, activated, grantedPlan)`. It is
  the only place the `provider` column or a grant may influence an entitlement.
  `provider` is a required third argument compared with `!== null` and
  `activated` is a required fourth argument compared with `=== true`, so a
  reader that forgets to SELECT the column — or to ask whether an activation
  fact exists — resolves to free, never to paid. A paid entitlement for a
  provider-backed row is reachable ONLY by explicitly passing the durable
  activation state; there is no other path. `grantedPlan` is a required fifth
  argument carrying the non-commercial grant's **own tier** (see *Non-commercial
  operator grant*); a reader that forgets to ask passes `undefined`, which is
  not a plan, and therefore takes the ordinary free path. The grant branch is
  checked first because it is an ACCOUNT-level authority, not a statement about
  one subscription row; it still defers to `getEntitlements(grantPlan, status)`,
  so the authoritative lifecycle status and `canAccessAutomation: false` are
  unchanged.
- **`packages/core/src/billing/entitlements.ts`** — unchanged and still
  provider-agnostic. It only gained `export` on the existing
  `FREE_ENTITLEMENTS`, so the resolver returns *that* object instead of
  restating a second matrix. `getEntitlements(plan, status)` keeps its exact
  signature.
- **Every production entitlement reader** now selects `provider` and calls the
  resolver: `getBillingState`, `StrategyService.createStrategy`,
  `SetupService.insertOrGetSetup`, `AlertService.generateAlert`,
  `BacktestService.createBacktest`, `ScannerService.getEligibleStrategies`, the
  three scanner route gates (`health` / `runs` / `trigger`) and
  `AutomationService.readState`. Since migration 0036 each of them also selects
  the non-commercial grant; the locking readers keep their
  `SELECT … FROM subscriptions … FOR UPDATE` row lock untouched and read the
  grant as a separate unique-index lookup against the account id, so no
  reader's transactional shape changed and a row-less account still resolves.
- **`GET /api/billing/me`** additionally publishes `providerStatus`:
  `{ provider, providerState, paymentConfirmed }`. The first two are the stored
  columns as **display information**; `paymentConfirmed` is a **derived
  boolean** — `EXISTS (SELECT 1 FROM billing_subscription_activations WHERE
  subscription_id = …)` — so `true` is representable exactly when an operator
  authorized an activation, and it is never a column, never client input and
  never derived from `provider_state`. The subscription's authoritative `plan`
  and `status` are still reported exactly as stored — the response does not lie
  about the row, it stops implying that the row is paid.
- **`apps/web` `SubscriptionPanel`** renders that state: a provider-backed row
  is badged with its provider state plus "unconfirmed" and carries an explicit
  "Payment not confirmed" notice. No button, link, portal or checkout surface
  was added.

### What this deliberately does not do

No migration (the schema already carries everything needed), no Paystack
change, no confirmation, no pricing or pricing-lock change, no change to the
checkout INSERT shape, no change to `PUBLIC_APPLICATION_ORIGIN` or any
production configuration, no change to `users.plan`, and no change to any
execution safety gate. (The Step 5.2 webhook receiver, which landed later,
only *records* deliveries — it never applies one.) `canAccessAutomation`
remains `false` for every plan, every status and every provider.

The gate is lifted by exactly one thing: the out-of-band activation authority of
Billing Step 8 below — not by a display layer, not by a provider state, and not
by verified evidence on its own.

## What is still NOT implemented (PR2 scope, updated through PR-C and Step 4)

Explicitly absent — each is a later PR, and none of them may enable execution.
PR3 added the **sandbox** Paystack client (three documented operations, test
keys only, one attempt per call) and migration 0032's pricing state; PR-C wired
sandbox checkout initialization; Step 4 added the plan-provisioning workflow;
Step 5.1 added the verified webhook event contract and normalizer; **Step 5.2
added the secure webhook receiver** (`POST /api/billing/webhook`: signature
verification, source-IP allow-list, rate limiting, subject resolution and the
ledger write — receipt only) — while everything below remains true at the
**product** level:

- **No *self-serve* payment confirmation**: `POST
  /api/billing/checkout` initializes sandbox checkouts (PR-C), the Step 5.2
  receiver **records** provider deliveries, Step 7 records verified-transaction
  evidence and Step 8 records the operator-authorized activation fact — and
  NONE of them is reachable as a confirmation a client can request. The only
  payment-confirmation authority is the out-of-band CLI
  (`npm run billing:activate`), which requires a named operator and a stated
  reason and writes nothing else; there is no activation route, no admin role,
  no operator endpoint and no activation token. The one database-role authority
  added by PR #150 remediation (migration `0040`) is FX source approval: it is
  bound to DBA-granted database logins (`veltrixeye_fx_approver` /
  `veltrixeye_fx_publisher`), not to an application role, and it does not confirm
  any payment. Those logins are recorded as principals; they are not verified
  people. A provider-backed subscription
  without an activation fact stays execution-inert (`paymentConfirmed: false`,
  free entitlements — the hardening sweep pins the same).
  **Since Step 9 there IS a checkout UI** (`/settings`, sandbox only) — and it is
  not a confirmation path either: it sends `{ cataloguePlan, interval }`, reads
  the DISCLOSED session, renders the provider's `authorizationUrl` verbatim and
  offers an explicit verification click. It cannot confirm a payment, cannot
  activate a plan and never polls. Redirect handling is still only the callback
  configuration (`PUBLIC_APPLICATION_ORIGIN` → `/settings`, a return location
  and not a confirmation handler).
  `billing_customers` now has exactly one writer — the Billing Step 6 customer
  provisioning flow (`POST /api/billing/customer`, see below) — which records
  provider customer identity only and grants nothing.
- **No customer-facing billing management beyond checkout, verification,
  cancellation, and the two read-only views.** There is no provider invoice
  endpoint, payment-method management, plan mutation or refund action.
  **Batch B exposes the one approved write** — `POST /api/billing/cancel`
  (non-immediate, stops future renewals, preserves the paid period). **Billing Portal v1 provides the READ-ONLY
  overview** (`GET /api/billing/portal` plus the `/settings` card), while
  **Billing Step 9b-R1 provides the bounded Verified Payment Records view**
  (`GET /api/billing/verified-payment-records` plus its `/settings` card),
  sourced solely from existing verified evidence. Together with Step 9 checkout
  and explicit verification, these are the current customer-facing billing
  surfaces. C-1 remains deferred; R-1 is delivered. No provider-hosted
  cancellation portal or invoice history is claimed. See *Self-serve billing
  management scope (Billing Step 9b)*.
- **No webhook-driven state change.** The receiver writes
  `billing_provider_events` rows (`received`) and never touches
  `subscriptions`, entitlements or any execution gate. A recorded
  `payment.succeeded` row is a provider-reported receipt awaiting a
  synchronization step, not an applied payment.
- **Synchronization is on-demand and verified only** (Later-billing-PR #7) —
  no worker, scheduler or background queue. The caller's own
  `POST /api/billing/sync` is the only trigger; it settles that
  subscription's `received` ledger rows and writes the PR2 bookkeeping
  columns. `billing_provider_events` rows are appended ONLY by the Step 5.2
  receiver;
  `billing_fx_rate_versions` / `billing_provider_plans` /
  `billing_pricing_snapshots` are written through core modules only (FX
  publication and Step 4 epoch registration are operator-driven local actions,
  checkout snapshot/lock writes ride the checkout request) — never by a
  client, a market feed or the provider.
- **Epoch-derived pricing now has one caller — and four unprovisioned plans.**
  `priceFromProviderPlanEpoch` (`packages/core/src/billing/pricing.ts`) derives
  a plan-bound pricing snapshot from an active `billing_provider_plans` epoch
  (D-9), and `BillingCheckoutService` calls exactly that entry point per
  checkout; the Step 4 provisioning workflow
  (`packages/core/src/billing/provisioning.ts`) validates and registers those
  epochs, but **no epoch has been registered yet** — the four sandbox plans and
  the authoritative FX version remain operator inputs — so the route fails
  closed (`plan_not_registered`) until they exist. A plan-bound checkout
  **fails closed** (`plan_not_registered` / `plan_mismatch`) rather than
  silently repricing an old epoch, and the 15-minute freshness rule (D-3) is a
  rule about *new* pricing instants (registration and rate publication), not
  about an epoch already registered.
- **No billing UI and no pricing UI change** (`apps/web` is untouched; the plan
  comparison still renders the PR1 catalogue).
- **No notification change** (M9.1/M9.2 untouched).
- **No production credential, no live key, no `render.yaml` or Vercel change.**
  Two sandbox-only environment variables exist (`PAYSTACK_SECRET_KEY`,
  `PAYSTACK_TIMEOUT_MS`); a live key is refused at boot.
- **No execution change**: B1, B2, Gate 9, the M10 transport, paper execution,
  MT5/Exness and broker integration are untouched; no new execution permission
  exists; `canAccessAutomation` remains `false` for `free`, `pro` and
  `premium`; Elite's "priority execution" remains a commercial descriptor only.
- **No new internal plan value.** Starter is still not sellable (see above), and
  Billing Step 10a records that it stays that way in this build — see *Starter
  disposition*.

### Prerequisite discovered, deliberately not started

Making **Starter** sellable needs at least three changes that are all outside
PR2's scope: an internal plan value in the 0001/0014 CHECKs, an entitlement
definition for it in `entitlements.ts` (an entitlement change), and a widening
of `subscriptions_catalogue_plan_mapping_check`. PR2 stopped at the boundary
and recorded the gap instead of expanding into entitlement work. **Billing Step
10a keeps that boundary and supersedes this three-change sketch with the full
twelve-gate inventory under *Starter disposition*** — the three above are the
minimum subset, not the whole set. No gate was widened.

## Operational notes

- **Render stays on the Free plan.** Billing work does not change the Render
  Blueprint (`render.yaml`), instance type or service topology. Free-instance
  caveats (spin-down, per-instance rate limits) are unchanged — see
  [deployment.md](./deployment.md).
- **Secrets:** Paystack keys are environment configuration only. Development
  uses **sandbox/test keys**; no key value is ever committed. `.env.example`
  documents local development values; production secrets are set in the
  platform (Render/Vercel) and never in Git. See
  [environment.md](./environment.md) and [security.md](./security.md).
- **No provider-backed billing row has ever been written in production.**
  Migration 0014 added `subscriptions.provider`, `provider_customer_id` and
  `provider_subscription_id`; migration 0031 added the rest of the
  provider-backed model (interval, catalogue identity, canonical provider state,
  cancellation and synchronization bookkeeping) plus `billing_customers` and
  `billing_provider_events`; migration 0032 adds the FX/plan/snapshot state and
  the immutable subscription price lock. Every one of those columns is `NULL` or
  at its inert default on every existing row: the provider-backed subscription
  the checkout route writes is provider-unconfirmed by construction
  (`paymentConfirmed` is not a column an operator can set — it is derived from
  an activation fact that only the Step 8 CLI writes), and no plan
  has been provisioned (AC5 capability verified, four plan IDs pending — the
  Step 4 runbook below).
- **FX publishing is an operator action, not a feature.** `billing_fx_rate_versions`
  is append-only and written through `BillingFxRateVersionStore.publish()` —
  called out-of-band by an operator (the Step 4 runbook includes the call), by
  direct operator approval only; PR3 shipped the authority, the resolution
  rules and the tests, not a rate feed and not an admin endpoint.

## Later billing PRs

Roughly in order; each is its own PR and may be re-scoped.

1. ~~**Migration 0031**~~ — **delivered by PR2**
   (`0031_provider_billing.sql`).
2. ~~**Paystack adapter**~~ — **partially delivered by PR3**: the sandbox
   adapter implements the three documented operations it can (customer create /
   fetch, transaction initialize), normalizes delivered events locally
   (Step 5.1) and fails closed on the rest. The customer
   provisioning flow (persisting `billing_customers`) still lands with a later PR
   because it needs a route/worker, and every remaining operation needs either a
   verified read operation or the out-of-scope webhook/sync work.
3. ~~**USD→GHS pricing + FX authority**~~ — **delivered by PR3** (migration
   `0032`, `fx-rate-versions.ts`, `pricing.ts`, `provider-plans.ts`).
4. **Plan provisioning** — Pro/Elite × monthly/annual sandbox plans, registered
   as local epochs. **Partially delivered by Step 4 (this PR):** the local
   provisioning workflow now exists —
   `packages/core/src/billing/provisioning.ts` validates the whole four-plan
   batch against the operator-selected FX version and registers the four
   immutable epochs atomically, completely outside the adapter. **GHS plan
   capability is verified** (contract §7.1), so the only thing between here and
   a provisioned state is the separately-authorized operator run below
   (dashboard plan creation + FX publication + one registration call). Its
   prerequisites, **all** of them before any of the four plans is created:
   - **(a) An authoritative FX version must exist first** — a published
     `billing_fx_rate_versions` row. Every plan amount is derived from the
     catalogue USD price through that version: no FX version, no plan amount
     (D-3, D-9).
   - **(b) One FX version for all four plans.** The four production-shaped plans
     must use amounts derived from the **same** FX version used for epoch
     registration, so the four epoch amounts are mutually consistent and every
     epoch pins the **same FX version ID**.
   - **(c) The four plans are exactly:** **Pro Monthly**, **Pro Annual**,
     **Elite Monthly**, **Elite Annual** — **GHS**, **test mode**, intervals
     `monthly` / `annually`.
   - **(d) No invoice / payment-count cap** on the production-shaped plans. The
     GHS 2.00 evidence plan is `max payments = 1`; a recurring epoch is
     open-ended, and a capped plan cannot be registered as one.
   - **(e) Each registered epoch references that same FX version ID and the
     plan's real `PLN_` code** — the code Paystack actually issued, never a
     placeholder and never the throwaway plan's.
   - **(f) A provisioning path that keeps `PUT`/`POST /plan` out of
     `packages/providers/paystack`.** The adapter **must not** gain `/plan`
     mutation capability (the source assertion forbids plan mutation there);
     provisioning happens outside the adapter, and the adapter only ever reads
     against a locally registered epoch. **Delivered now** (Step 4 module;
     source-pinned).
   - **(g) The throwaway GHS 2.00 plan remains excluded** — capability evidence
     only, **never** registered as an epoch. The Step 4 workflow refuses it
     (`excluded_provider_plan`), independently of checkout's own refusal.

   The separately-authorized operator run is documented as a runbook in
   *Sandbox plan provisioning (Step 4)* below.
5. ~~**Checkout / payment initialization route**~~ — **delivered by PR-C**:
   `POST /api/billing/checkout` (server-side initialization behind
   `initializeCheckout`, session-authenticated, epoch- and lock-bound). The
   checkout **UI** is delivered by **Billing Step 9** (see *Sandbox checkout
   surface (Billing Step 9)* below); AC1/AC2/AC5/AC7 remain open because they
   are operator/account facts, not code.
6. **Webhook events** — split in two, because the provider-contract half could
   be built on published evidence while the network half cannot be built safely
   without it:
   - **(a) Verified event contract + normalizer — DELIVERED (Step 5.1).**
     `packages/providers/paystack/src/events.ts` pins the supported vocabulary
     (`charge.success`, `subscription.create`, `invoice.update`,
     `invoice.payment_failed`), the canonical mapping, the documented
     occurrence instants, the status→lifecycle-state table and the
     failure-detail sanitizer; `normalizeEvent` implements the seam operation as
     a **pure** function (no transport, no clock, no directory, no database, no
     mutation). Repository-pinned delivery fixtures with per-field provenance
     live in `packages/providers/paystack/test/fixtures/webhook/`. Events whose
     payload shapes Paystack does **not** publish (`subscription.disable`,
     `subscription.not_renew`, `subscription.enable`, `charge.failed`), and
     `invoice.create` and `subscription.expiring_cards` (verified payloads with
     no faithful canonical mapping), are recorded as **unsupported** and
     normalize to `unrecognized` rather than being guessed. See
     [paystack-provider-contract.md](./paystack-provider-contract.md) §2.1.
     **Receipt is still not confirmation, and normalization still grants
     nothing.**
   - **(b) Webhook receiver + security — DELIVERED (Step 5.2).**
     `POST /api/billing/webhook` (registered ONLY when a sandbox key is
     configured — with no key the endpoint does not exist). In request order:
     per-IP rate limit (`PAYSTACK_WEBHOOK_RATE_LIMIT_MAX`, default 30/min);
     the documented provider source-IP allow-list
     (`PAYSTACK_WEBHOOK_ALLOWED_IPS`, defaulting to the three addresses the
     provider documents, `/0` refused); raw-body capture scoped to the route;
     `x-paystack-signature` verification (HMAC-SHA512 of the **raw** body
     keyed by the sandbox secret key, constant-time compare) BEFORE any
     parsing; seam normalization (Step 5.1); local subject resolution against
     `billing_customers` / `subscriptions` / the checkout-reference
     derivation — a disagreement binds NOTHING; and exactly one
     `billing_provider_events` row per delivery, replays collapsing via the
     0031 UNIQUE `idempotency_key`. A verified delivery the receiver must
     refuse (unparseable body, or a payload the seam refuses) is kept as an
     `unrecognized` row with a sanitized `failure_reason` and answered 400,
     so the provider's documented retry schedule surfaces it. **What it still
     is not:** not a payment confirmation, not a transaction verification,
     not a synchronization — `subscriptions` is never written, no entitlement
     changes, no activation fact is written, and nothing here can
     grant execution. Payloads are never stored or logged (hash only). The
     receiver lives in `apps/api/src/billing-webhook.ts` (transport) and
     `packages/core/src/billing/webhook.ts` (security pipeline + ledger); the
     Step 5.1 package test still pins `packages/providers/paystack` free of
     any receiver.
7. ~~**Verification + subscription synchronization**~~ — **delivered by
   Later-billing-PR #7 (sandbox only)**; see *Verification + synchronization
   (Later-billing-PR #7)* below.
7b. ~~**Activation authority**~~ — **delivered by Billing Step 8 (sandbox
   only)**; see *Activation authority (Billing Step 8)* below. It is the only
   payment-confirmation authority in the build, it is invoked out of band by
   the `billing:activate` CLI, and it deliberately has no HTTP surface. Verification uses the documented
   transaction-verify read; there is still no subscription read, and the
   verify response publishes no subscription status, so every
   Paystack-verified state is `unknown` → manual review. Applying a real
   subscription lifecycle state still requires a documented source for one.
8. **Customer provisioning flow and billing portal** — persisting
   `billing_customers` and a self-serve portal.
   - **8a. Customer provisioning — delivered by Billing Step 6 (sandbox
     only)**; see *Customer provisioning (Billing Step 6)* below.
   - 8b. ~~**Billing portal — read-only v1**~~ — **delivered by Billing Portal
     v1** (the overview only; see *Read-only billing overview (Billing Portal
     v1)* below). Customer-facing cancellation is **delivered by Batch B**
     (see *Cancellation and the derived paid-through period (Batch B)*);
     the separate Verified Payment Records view is delivered under Step 9b-R1.
     No provider-hosted cancellation portal is asserted to exist.
9. **Web UI** — checkout and portal surfaces in `apps/web`.
   - **9a. Sandbox checkout surface — delivered by Billing Step 9 (sandbox
     only)**; see *Sandbox checkout surface (Billing Step 9)* below. Four
     choices, server-provided price + FX disclosure, the provider's
     authorization URL used verbatim, an explicit verification action, no
     polling, and a disclosed response projection that carries no checkout
     reference, provider identifier, idempotency key or pricing snapshot.
   - 9b. Billing portal and self-serve management — **cancellation delivered by
     Batch B** (see *Cancellation and the derived paid-through period (Batch
     B)*); the remainder stays out of scope. The READ-ONLY overview card
     shipped with Billing Portal v1. R-1's read-only **Verified Payment Records** view is delivered at
     `GET /api/billing/verified-payment-records`, sourced only from
     `billing_verified_transactions`. It is authenticated-user and
     server-mode scoped, uses a strict minimal DTO, returns the 25 newest
     records in descending paid-time order, preserves stored integer GHS minor
     amounts and persisted timestamps, and discloses that the list is limited
     to transactions verified through VeltrixEye rather than complete invoice,
     renewal, failure, or refund history. Payment-method management and plan
     changes remain out; refunds / proration / dunning / go-live remain out.
     See *Self-serve billing management scope (Billing Step 9b)*. The view adds
     no migration, provider call, invoice/receipt creation, or authority change.
10. **Starter sellability decision — decided: NOT sold in this build (Billing
    Step 10a).** Starter keeps its catalogue entry as a documented future
    concept and the plan comparison marks it "Not available yet". M8.8 aligns
    the existing free fallback to Starter's one-strategy ceiling, but does not
    create a dedicated `starter` internal plan, provider plan, or checkout path.
    Making Starter sellable remains a future decision that would require **all
    twelve** gates listed under *Starter disposition* to be widened together.
11. **Refunds / proration / dunning execution** — each its own PR, each using
    the amount actually charged (never a re-rate).
12. **Production credentials + go-live** only after all of the above, and only
    on the existing Render Free deployment unless the plan decision changes.

None of these steps may enable execution. Automation, live execution and broker
execution stay OFF regardless of billing state.

## Customer provisioning (Billing Step 6)

**Status: delivered, sandbox only. It grants nothing.** No migration: it writes
the existing 0031 `billing_customers` table.

| Layer | File | Role |
| --- | --- | --- |
| Contract | `packages/contracts/src/billing-customer.ts` | `BillingCustomerProvisioningResult`: outcome (`created` / `linked` / `already_provisioned`), `status: 'provisioned'`, email, `provisionedAt`, `checkoutReady: true`; `entitlementsChanged` and `grantsExecution` pinned `z.literal(false)`. No provider identifier, row id or user id is returned. |
| Service | `packages/core/src/billing/customers.ts` | `BillingCustomerService.ensureCustomer(userId)`: reads the account email from `users`; an existing `provisioned` row with a code is returned with no provider call; `suspended` / `unavailable`, a code-less `provisioned` row or a placeholder whose email disagrees are refused (operator review); otherwise `findCustomer` → (only if none) `createCustomer` through the seam, strict identity validation (same user, same email, `provisioned`, carries a customer code, no key-shaped identifier), then ONE conditional `INSERT … ON CONFLICT (provider, user_id) DO UPDATE … WHERE status = 'unprovisioned'`. In-process single-flight per user; the 0031 unique indexes arbitrate across instances (first writer wins, the loser returns the winner). Every refusal writes nothing. |
| Composition | `apps/api/src/billing-composition.ts` | `composeBillingCustomers(db, registry)`. The row it writes is what checkout's existing `requireExistingCustomer` reads. |
| Route | `apps/api/src/routes/billing.ts` | `POST /api/billing/customer` — session-authenticated, no body (the subject and email are always the session user's), per-IP limit `BILLING_CUSTOMER_RATE_LIMIT_MAX = 10`/min. Refusals: `409 conflict` for local-state reasons (`customer_not_provisionable`, `customer_identity_incomplete`, `customer_identity_conflict`, `account_unavailable`), `502 provider_unavailable` otherwise (`provider_not_registered`, `provider_unavailable`, `provider_response_unusable`). |

What it deliberately does not do: it never touches `subscriptions`, `users`,
entitlements, pricing, the webhook ledger or any execution gate; the
provider→FREE gate and `paymentConfirmed` are unchanged; this step adds no
billing portal and no email-change synchronization (the checkout UI arrived
later, in Billing Step 9, and calls this route before initializing a checkout;
the read-only overview arrived in Billing Portal v1).

## Payment evidence + transaction reconciliation (Billing Step 7)

**Status: delivered, sandbox (Paystack) only. It records evidence, it grants nothing.** No entitlements are activated and no execution is granted. `paymentConfirmed` on `GET /api/billing/me` is not moved by this step (since Billing Step 8 it is derived from the activation fact, which this step never writes), and the verification result pins `grantsExecution` / `planChanged` / `entitlementsChanged` to `false`. The verification is confirmation-authority for evidence only — `charge.success` remains a receipt/event signal and is never treated as a payment activation.

| Layer | File | Role |
| --- | --- | --- |
| Schema | `packages/core/src/db/migrations/0033_billing_payment_evidence.sql` | Append-only `billing_verified_transactions` (durable payment evidence). Paystack sandbox only (`provider = 'paystack'`, `provider_domain = 'test'`, CHECK-pinned), integer minor units GHS/2 (`payment_amount_minor` BIGINT > 0, `payment_amount_exponent = 2`, `payment_currency = 'GHS'`, CHECK-pinned), unique provider reference (`provider_reference` UNIQUE) + deterministic idempotency key (`idempotency_key` UNIQUE — 64-hex SHA-256 of the canonical evidence identity `billing-verified-transaction/v1 | provider | provider_reference | pricing_snapshot_id`, derived server-side, never a client value), `evidence_hash` (64-hex SHA-256 over the canonical verified facts — the raw provider payload is never stored), `provider_transaction_id` (`text`, nullable), `provider_status` (`text`), `paid_at` (`timestamptz`, NOT NULL), `verified_at` (`timestamptz`), `pricing_snapshot_id` FK, `subscription_id` FK, `user_id` FK, `provider_customer_id` / `provider_customer_code` (`text`, nullable), no card/secrets columns, credential-shaped text refused by CHECK, redaction preserved (no PAN/expiry/CVV). Immutable by table design — an append-only trigger refuses UPDATE and DELETE, and a conflicting observation is a hard failure, never an overwrite. Prior migrations 0001–0032 stay byte-identical. |
| Reconciliation | `packages/core/src/billing/payment-reconciliation.ts` | Pure deterministic reconciliation of a verified Paystack transaction against its immutable pricing snapshot: `reconcileBillingPaymentEvidence({ verified, expectedReference, snapshot, localCustomer? })` returns a `BillingPaymentReconciliationOutcome` (`{ ok: true }` or `{ ok: false; reason, message }`) — it does not throw for reconciliation mismatches (a throwing variant, `assertBillingPaymentEvidenceReconciled` → `BillingPaymentReconciliationError`, exists for fail-closed callers). Reuses the strict snapshot validator (`verifyPricingSnapshot`) and the per-currency exponent table (`BILLING_PAYMENT_AMOUNT_EXPONENT`) already used by checkout. Checks, in order: snapshot verifiable and internally coherent (else `invalid_snapshot`); provider reference equals the expected checkout reference (`reference_mismatch`); provider is `paystack` (`provider_mismatch`); domain is `test` (`domain_mismatch`); **provider status is exactly `success` — `failed`, `abandoned` or any other status is never acceptable payment evidence** (`invalid_status`); currency exactly matches the snapshot (`currency_mismatch`); exponent matches the currency table and the snapshot (GHS: 2; `exponent_mismatch`); amount is an integer > 0 minor units and **exactly equals** the locked snapshot's `payment_amount_minor` (`amount_mismatch` — exact equality, no tolerance, no currency conversion, no re-rating); `paid_at` is present and a valid ISO-8601 datetime (missing or malformed ⇒ `missing_paid_at`); the snapshot is not bound to a different checkout reference (`snapshot_mismatch`); and, when the local billing customer is known, the provider customer identity is coherent (disagreeing id/code, or no customer identity on a transaction for a provisioned customer, ⇒ `customer_mismatch`). The complete typed reason set is `reference_mismatch`, `amount_mismatch`, `currency_mismatch`, `exponent_mismatch`, `invalid_status`, `missing_paid_at`, `provider_mismatch`, `domain_mismatch`, `customer_mismatch`, `snapshot_mismatch`, `invalid_snapshot` (`BillingPaymentReconciliationFailureReason`). |
| Verified transactions store | `packages/core/src/billing/verified-transactions.ts` | Durable evidence store. `BillingVerifiedTransactionStore.record({ userId, subscriptionId, pricingSnapshotId, verified, verifiedAt? })` re-checks the paystack/`test`/GHS/exp-2 invariants at the boundary, computes `idempotencyKey = sha256('billing-verified-transaction/v1|' + provider + '|' + providerReference + '|' + pricingSnapshotId)` (`billingVerifiedTransactionIdempotencyKey`) and `evidenceHash = sha256(JSON array ['billing-verified-transaction-evidence/v1', provider, providerReference, providerTransactionId, providerStatus, providerDomain, paymentCurrency, paymentAmountMinor, paymentAmountExponent, providerCustomerId, providerCustomerCode, paidAt, verifiedAt])` (`billingVerifiedTransactionEvidenceHash`), then `INSERT … ON CONFLICT (idempotency_key) DO NOTHING`; a unique violation on `provider_reference` or the idempotency key re-reads the existing row — a replayed observation with the same facts returns the winner's row, and a conflicting observation fails closed with `BillingVerifiedTransactionError` (reason `conflict`, never an overwrite). Readers `findByProviderReference` / `findByIdempotencyKey` / `findById` return `BillingPaymentEvidence | null`; every read re-validates the row against `billingPaymentEvidenceSchema` and re-derives its idempotency key. |
| Transaction verify parser | `packages/providers/paystack/src/provider.ts` (+ `client.ts`) | Extends `verifySubscription` (built on `GET /transaction/verify/:reference`) to capture `paidAt` (the provider's `paid_at` — REQUIRED, a valid ISO-8601 datetime; missing or malformed is a typed `PaystackAdapterError` refusal, never a null downstream) and `providerTransactionId` (`data.id`, normalized to a string, nullable), and publishes `providerTransactionStatus` (`data.status`, verbatim and uninterpreted — the client interprets no status vocabulary). The client strictly validates the documented fields only (including `customer.id` / `customer.customer_code` where present; the `authorization` object is never read), and the seam enforces **sandbox/test domain** (`data.domain !== 'test'` ⇒ `PaystackAdapterError` `response_conflict`) and **reference equality** (else `reference_conflict`), and the reported payment must parse as this build's shape (`GHS`, integer minor amount, exponent 2 via `billingPaymentAmountSchema`). Lifecycle remains `unknown` (`PAYSTACK_VERIFIED_TRANSACTION_LIFECYCLE_STATE`). No `charge.success` promotion, no plan publish. |
| Confirmation service | `packages/core/src/billing/confirmation.ts` | `BillingPaymentConfirmationService` (constructed with `{ db, providers, now? }`) exposes `confirm(userId)` — narrow, evidence-only: (1) auth via the session `userId` the route supplies (the caller's OWN transaction only), (2) locate the user's provider-backed `subscriptions` row and its `locked_pricing_snapshot_id` (missing ⇒ structured `verified: false` / `snapshot_mismatch`, never a throw), (3) derive the deterministic checkout reference server-side from the user + locked-snapshot identity (`billingCheckoutReference(userId, snapshot.idempotencyKey)` ⇒ `ve-chk-` + SHA-256 hex, never client-supplied), (4) verify through the provider seam (`provider.verifySubscription(request)` with a server-built request), (5) build the normalized `BillingVerifiedTransaction` facts from the observed state, (6) reconcile purely against the snapshot (`reconcileBillingPaymentEvidence`), (7) persist idempotently in `billing_verified_transactions` (an idempotent replay returns the existing `BillingPaymentEvidence` row with `replayed: true`; conflicting existing evidence is refused as a typed `BillingPaymentConfirmationError`), (8) return `BillingPaymentVerificationResult` (`verified: true` with `evidence`, or `verified: false` with a typed `failureReason` + fixed credential-free `failureMessage`). **Does NOT activate entitlements/plan/lifecycle/execution** — it writes only the evidence table and returns evidence; `paymentConfirmed`/`grantsExecution`/`planChanged`/`entitlementsChanged` are pinned `false` by contract. Provider-not-registered and verification-unavailable (including conflicting-evidence refusals) are thrown as typed `BillingPaymentConfirmationError` (reason union `provider_not_registered` | `subscription_not_found` | `pricing_snapshot_not_found` | `verification_unavailable`) for the route to map to `502`. |
| Composition | `apps/api/src/billing-composition.ts` | `composeBillingVerify(db, registry): BillingPaymentConfirmationService` — constructs the service with `{ db, providers }` (seam-provided `verifySubscription`, evidence-only, no provider DB access in the adapter). Always composed — no feature flag. |
| Route | `apps/api/src/routes/billing.ts` | `POST /api/billing/verify` — session-authenticated, `requireAuth`, `isEmptyBody` (any payload ⇒ `400 invalidInput`; never client-supplied `reference` or secret), `userId` from session only, per-IP limit `BILLING_VERIFY_RATE_LIMIT_MAX = 10`/min, server-derived reference. Outcome: `200` with `billingPaymentVerificationResultSchema` (`verified: boolean`, `evidence: BillingPaymentEvidence | null`, `failureReason: BillingPaymentReconciliationFailureReason | null`, `failureMessage ≤ 200 chars | null`, `providerReference`, `providerStatus | null`, `replayed`, `verifiedAt`, and `grantsExecution: false`, `planChanged: false`, `entitlementsChanged: false` pinned at the type level). Subscription/snapshot missing or any reconciliation mismatch ⇒ `200 verified:false` with the typed `failureReason` (`snapshot_mismatch`, `reference_mismatch`, …) — never a throw. Provider-not-registered, verification-unavailable and conflicting-evidence refusals ⇒ `502 provider_unavailable` via `isBillingPaymentConfirmationError` → `Errors.providerUnavailable` — this endpoint returns no `409`. |
| Contracts | `packages/contracts/src/billing-provider.ts` (+ `billing-payment-evidence.ts`) | `providerSubscriptionStateSchema` now also carries optional `paidAt: string | null`, `providerTransactionId: string | null` and `providerTransactionStatus: string | null` (verbatim provider transaction status) alongside the canonical lifecycle `state` (which stays `unknown` for Paystack verification). `packages/contracts/src/billing-payment-evidence.ts` (new) defines the canonical Step 7 vocabulary: the typed failure-reason set `BILLING_PAYMENT_RECONCILIATION_FAILURE_REASONS` + `billingPaymentReconciliationFailureReasonSchema` (`BillingPaymentReconciliationFailureReason`); `billingVerifiedTransactionSchema` (normalized provider-reported facts — `provider: 'paystack'`, `providerReference`, `providerTransactionId | null`, `providerStatus`, `providerDomain`, `paymentCurrency`, `paymentAmountMinor`, `paymentAmountExponent`, customer id/code, `paidAt | null`, `verifiedAt`); `billingPaymentEvidenceSchema` (the durable evidence row — `idempotencyKey`/`evidenceHash` as 64-hex SHA-256, `providerDomain: literal('test')`, `paymentCurrency: 'GHS'`, exponent pinned 2, NOT NULL `paidAt`); the pure idempotency derivation `billingPaymentEvidenceIdempotencyCanonicalString`; and `billingPaymentVerificationResultSchema` (`verified`, `evidence`, `failureReason`, `failureMessage`, `providerReference`, `providerStatus`, `replayed`, `verifiedAt`, `grantsExecution/planChanged/entitlementsChanged: literal(false)`) — the existing billing-state DTO's `paymentConfirmed` is never set by this flow — Step 7 writes no confirmation of any kind (Billing Step 8 later widened that field to a derived `z.boolean()` fed by the activation fact). |

What Step 7 deliberately does not do:

- Never uses `charge.success` as payment confirmation — the webhook event is receipt only; only `GET /transaction/verify/:reference` after strict validation and exact reconciliation counts as evidence authority.
- Never promotes the provider's transaction status to a subscription lifecycle — only `success` is an acceptable evidence status; every other status (`failed`, `abandoned`, `reversed`, …) is a typed `invalid_status` reconciliation failure. The provider still reports `state: unknown` and lifecycle stays `unknown`; no `subscriptions.status` or `provider_state` is written.
- Never writes `subscriptions`, `users`, entitlements, automation gates or execution — the evidence table is the only writer; the provider→FREE gate (`resolveEntitlements`) is unchanged and no activation fact is written, so `paymentConfirmed` cannot move through this step.
- Never converts currency, never re-rates and never applies tolerance — amount is integer minor-unit GHS/2 exact equality between the verified `data.amount` and the locked snapshot's `payment_amount_minor` (`payment.paymentAmountMinor`); any mismatch is `amount_mismatch` (`verified:false`).
- Never accepts a client-supplied reference, amount, currency, customer_code or secret — the reference is derived from the locked snapshot and every field is validated server-side against `test` domain / `GHS` / `paystack`.
- Never touches production: no live key, no production credential, no plan mutation (`PUT /plan` is still never called), no FX publication and no `apps/web` change. The four sandbox epochs (when Step 4 is run) remain the only provider plans.

Idempotency + concurrency: `idempotency_key` is the deterministic SHA-256 hex of the canonical evidence identity — `sha256('billing-verified-transaction/v1|paystack|<providerReference>|<pricingSnapshotId>')`, derived server-side from fields no client can supply — and `evidence_hash` is the SHA-256 of the canonical verified facts. Together they make verification idempotent per (reference, snapshot): a second `POST /api/billing/verify` for the same verified observation returns the same `evidence` row with `replayed: true`; concurrent writers race on the `provider_reference` / `idempotency_key` UNIQUE constraints and the loser returns the winner's row (no duplicate evidence); a conflicting observation for the same reference is refused closed (`conflict` ⇒ `502 provider_unavailable`), never a silent overwrite.

## Activation authority (Billing Step 8)

**Status: delivered, sandbox only. It is the ONLY payment-confirmation authority in this build — and it grants no execution.** One migration (`0034_billing_activation.sql`), one service, one operator CLI. No HTTP route, no `apps/web` change, no provider call, no new secret.

The architecture, end to end:

```text
verified payment evidence   (0033, billing_verified_transactions — EVIDENCE, never authority)
  → explicit out-of-band operator authorization   (BillingActivationService, via the CLI)
  → immutable activation fact                     (0034, billing_subscription_activations)
  → read-side paid entitlement                    (resolveEntitlements(plan, status, provider, activated, grantedPlan))
```

**Evidence is never authority.** A verified transaction proves money moved and nothing more. The step from evidence to entitlement is a *human decision*, recorded with a name and a reason — which is why the only writer is a DB-connected CLI an operator runs, and why there is no HTTP surface at all.

| Layer | File | Role |
| --- | --- | --- |
| Schema | `packages/core/src/db/migrations/0034_billing_activation.sql` | Append-only `billing_subscription_activations` — the immutable activation FACT. One row per subscription (`subscription_id` UNIQUE), bound to its verified evidence (`evidence_id` NOT NULL UNIQUE FK to `billing_verified_transactions`), its user, its commercial subscription and its immutable pricing snapshot (FKs, so an orphan row is impossible). Self-describing: the commercial identity, the provider, the exact payment (integer minor units, GHS, exponent 2) and the SHA-256 `evidence_hash` are copied in, never re-derived. `operator_id` and `activation_reason` are NOT NULL (an activation without a named operator and a stated reason is unrepresentable) and credential-shaped text is refused by CHECK. `idempotency_key` is the deterministic SHA-256 of the canonical activation identity, so a replay collapses onto the existing fact. **No payload, no secret, no card material, and no `payment_confirmed` column.** A pre-flight `DO` block refuses to apply (rather than half-apply) when 0031/0032/0033 are missing; migrations 0001–0033 stay byte-identical and the 0001 `set_updated_at()` helper is reused, never redeclared. |
| Immutability | same migration | Two triggers. `billing_subscription_activations_append_only` (BEFORE UPDATE OR DELETE) refuses every UPDATE ("append-only … a correction is a manual review, never a silent overwrite") and every DELETE ("never deleted: they are the audit trail of operator-authorized activations"). |
| Coherence | same migration | `billing_subscription_activations_coherent` (BEFORE INSERT) re-derives, from the live rows, that the fact agrees with its subscription, its locked snapshot and its verified evidence on **user, subscription, snapshot, catalogue plan, interval, provider, provider plan, reference, currency, amount, exponent and evidence hash** — and that the evidence is a **successful sandbox (`test`)** transaction. It also refuses Starter (not sellable) and the excluded capability-evidence provider plan (`PLN_…` GHS 2.00 test plan — capability evidence only, never an epoch). The database is the last line of defence behind the service. |
| Service | `packages/core/src/billing/activation.ts` | `BillingActivationService.activate({ user, operatorId, reason, evidenceId?, activatedAt? })` — the 18 numbered guarantees, in order: (1) explicit operator identity AND reason, (2) locate the commercial subscription by the user's email or uuid, (3) refuse a legacy NULL-lock row (`pricing_lock_required`), (4) validate the locked pricing snapshot through the existing strict validator, (5) refuse Starter (`forbidden_plan`) and the excluded provider plan (`excluded_provider_plan`), (6) locate matching verified evidence, (7) require a successful sandbox transaction, (8) **re-run the exact pure payment reconciliation from the stored evidence** — a wrong amount, currency, exponent, reference or customer is refused exactly as verification would refuse it, (9) one client and one transaction, (10) `SELECT … FOR UPDATE` on the subscription row, (11) insert exactly one fact, (12) insert the transactional `billing.subscription_activated` audit event on the same transaction, (13) commit both together, (14) roll everything back on any failure, (15) return an idempotent replay (`outcome: 'already_activated'`) for an already-activated subscription, (16) never write the subscription's `plan` / `status` / `provider_state`, (17) never write `users.plan`, (18) never call Paystack — the service holds no provider at all. Every refusal is a typed `BillingActivationError` with a reason from `BILLING_ACTIVATION_ERROR_REASONS`, and **nothing is written** when one is thrown. |
| Store | same file | `BillingActivationStore` — thin read access (`findById`, `findBySubscriptionId`, `isActivated`). Never writes. |
| Read side | `packages/core/src/billing/entitlement-resolution.ts` + `subscriptions.ts` | `resolveEntitlements(plan, status, provider, activated, grantedPlan)` gains the required fourth argument, and `getBillingState` derives `activated` (and therefore `paymentConfirmed`) with `EXISTS (SELECT 1 FROM billing_subscription_activations WHERE subscription_id = …)`. |
| Contracts | `packages/contracts/src/billing.ts` | `paymentConfirmed` becomes `z.boolean()` — a real boolean that is **DERIVED**, never accepted as input and never stored as a second mutable authority. `grantsExecution` / `planChanged` / `entitlementsChanged` are pinned `false` in the activation result. |
| CLI | `scripts/billing/activate.ts` + `npm run billing:activate` | The ONLY writer. `--user <email|uuid> --by <operator-id> --reason <text> [--evidence <uuid>]`; it parses arguments, connects to the database, calls the service and prints the outcome as JSON. Exit codes: 0 recorded or replayed, 1 typed refusal (nothing written), 2 usage error. The only configuration is `DATABASE_URL`, exactly like `npm run db:migrate`. |
| Route | — | **None.** There is no activation route, no admin role, no operator endpoint, no activation token and no new production secret: the database connection is the whole trust boundary. `POST /api/billing/verify` (Step 7) records evidence and does NOT activate. |

### Operator runbook

```bash
# 1. the user's payment evidence must already exist and be reconciled
#    (Step 7: POST /api/billing/verify, session-authenticated, records the
#     evidence row; the operator may also pin it with --evidence <uuid>)

# 2. the operator authorizes the activation, out of band, with a reason
npm run billing:activate -- \
  --user <email|uuid> --by <operator-id> --reason "sandbox charge verified, receipt filed"

# 3. a replay is safe and returns the existing fact
npm run billing:activate -- --user <email|uuid> --by <operator-id> --reason "…"
```

A refusal prints its typed reason and writes nothing. There is no un-activate, no
edit and no delete: a correction is a manual review, never a silent overwrite.

### What Step 8 deliberately does not do

- **Never treats evidence as authority.** Verified evidence is a prerequisite; only the recorded operator authorization lifts the provider→FREE gate.
- **Never accepts a confirmation from a client.** No route, no admin role, no operator endpoint, no activation token, no payload — `paymentConfirmed` is derived, and no HTTP request can set it.
- **Never writes subscription state.** `plan`, `status`, `provider_state`, the pricing lock and `users.plan` are untouched, so an activation can never change a plan, a lifecycle status or a provider state, and the sync/`state_version` bookkeeping is not involved.
- **Never calls a provider.** The service holds no provider; reconciliation is re-run purely over the stored evidence. Sandbox/test only: a non-`test` domain is refused by the evidence CHECK and by the coherence trigger.
- **Never grants execution.** `canAccessAutomation` stays `false` for every plan; automation, live execution and broker execution stay OFF regardless of activation state.
- **Never rewrites history.** Migrations 0001–0033 are byte-identical, 0034 is the only new migration and is additive/forward-only (no DROP, RENAME, TRUNCATE or data rewrite), and the fact table refuses UPDATE and DELETE.
- **Never touches production.** No live key, no production credential, no `render.yaml`/Vercel change, no deployment, no notification, no refund/proration/dunning execution, and no Starter selling (Billing Step 10a records that Starter is not sold — see *Starter disposition*). No activation has been performed in any deployed environment.

## Non-commercial operator grant (`npm run billing:grant`)

**Status: delivered. It is a SEPARATE authority from the payment one — not a
shortcut through it, and not a payment.** One migration (`0036`), one service,
one operator CLI, one read-side argument. No provider call, no secret, no
`PAYSTACK_MODE`, no HTTP surface, no execution grant.

### The gap it closes, stated exactly

The payment-confirmation authority is deliberately unreachable for an account
that has not paid, and that is the correct design:

- `BillingActivationService.activate()` refuses with
  `payment_evidence_not_found` unless a row exists in
  `billing_verified_transactions` (0033);
- the ONLY writer of that table is `BillingPaymentConfirmationService.confirm()`
  (Billing Step 7), which performs a **real** provider read
  (`GET /transaction/verify/:reference`) and requires a successful transaction
  that reconciles exactly against a locked pricing snapshot;
- the subscription row and its immutable pricing lock are themselves created only
  by `BillingCheckoutService`, against a registered provider-plan epoch.

So there is no payment-free route to a paid entitlement through the payment path,
by design. The **designated owner / super-admin account**, which is to receive
the commercial benefit *without* a purchase, therefore needs its own authority.
Reaching it through Step 8 would mean inserting a fabricated
`billing_verified_transactions` row — fake payment evidence, and never done.

This step is that separate authority. It sits beside the payment path; it does
not weaken it, and no payment rule changed.

### The architecture

```text
checkout + real provider read + reconciled evidence + operator activation
  → billing_subscription_activations (0034)  → PAID, and paymentConfirmed: true

named operator, stated reason, out of band
  → billing_entitlement_grants (0036)       → PAID TIER, and paymentConfirmed: false
```

Both converge on the one resolver,
`resolveEntitlements(plan, status, provider, activated, grantedPlan)`, which
remains the only place a subscription or grant fact can influence an
entitlement, and which can only ever narrow a matrix it does not own.

### What a grant is — and what it is structurally not

| It IS | It is NOT |
| --- | --- |
| An explicit, out-of-band **operator decision** by a named human with a stated reason | **Payment evidence.** The table has no `evidence_id`, `pricing_snapshot_id`, `provider`, `provider_reference`, `provider_plan_id`, currency, amount, exponent or transaction id — it is structurally incapable of representing a payment fact |
| A **standing, account-level** concession for one named account | **A payment confirmation.** `paymentConfirmed` is derived from `billing_subscription_activations` alone and stays `false` for a granted account, permanently and correctly |
| Recorded as ONE immutable, append-only fact plus its transactional `billing.entitlement_granted` audit event | **A subscription.** It writes no `subscriptions` row, no `subscriptions.plan` and no `users.plan`, and references no subscription at all |
| Account-scoped, because a granted account characteristically has **no** subscription row (since Model C that absence IS the free state) | **An activation.** `billing_subscription_activations` stays the only payment-confirmation authority, and the activation service is unchanged |
| Consulted only through the one resolver, so a reader that forgets to ask for it resolves to the ordinary free path | **An execution grant.** `canAccessAutomation` stays `false`; automation, live execution and broker execution stay OFF |
| Disclosed read-only to the account as `entitlementGrant: { plan }` — the tier, and nothing else | **Reachable from HTTP.** No grant route, no admin role, no operator endpoint, no grant token. `DATABASE_URL` is the whole trust boundary |
| Append-only with no revoke: a re-grant, a tier change or a mistake is a **manual review**, exactly like a mistaken activation fact | **A shortcut.** The payment rules are unchanged, evidence is still never authority, and an unpaid checkout still buys nothing on its own |

### The entry point

```bash
# dry run by default: the whole operation is validated and NOTHING is written
npm run billing:grant -- \
  --user <email|uuid> --plan pro|premium --by <operator-id> --reason "<text>" --dry-run

# a real run writes exactly one grant fact and its audit event, in one transaction
npm run billing:grant -- \
  --user owner@example.com --plan premium --by ops-owner-01 \
  --reason "designated owner account: commercial benefit without a purchase"

# a replay is safe and returns the existing fact
npm run billing:grant -- --user owner@example.com --plan premium --by ops-owner-01 --reason "replay"
```

Exit codes: **0** dry run / recorded / replayed, **1** typed refusal (nothing
written), **2** usage error. The only configuration is `DATABASE_URL`; the CLI
reads no key and does not consult `PAYSTACK_MODE`, because a non-commercial
grant belongs to no provider domain.

Refusal reasons: `invalid_operator_input`, `invalid_input`, `user_not_found`,
`forbidden_plan`, `grant_exists`, `would_narrow_paid_tier`, `grant_refused`.

### The rules it encodes

- **ONE GRANT PER ACCOUNT.** `user_id` is UNIQUE, so the read side never has to
  rank competing grants and a re-grant is a replay, not a second row. A grant at
  a **different** tier is refused (`grant_exists`) rather than silently handing
  back the old tier.
- **A GRANT MAY ONLY ADD, NEVER NARROW.** A grant confers its tier in
  `resolveEntitlements` ahead of every paid rule, so a lower-tier grant on an
  account that already holds a higher one would silently take an entitlement
  away — irreversibly, since a grant is append-only. `grant()` therefore
  refuses `would_narrow_paid_tier` when the account's **provisioned** tier
  outranks the requested one, and writes nothing. The comparison runs through
  the same `resolvePaidTier` the read path uses, so the guard can never
  disagree with what a reader will see, and it is taken inside the transaction
  after the account row is locked (and in the dry run too, so a dry run never
  promises what a real run would refuse). An account with **no** subscription
  row — the owner use case, and the normal state since Model C — resolves to
  the free tier and is therefore never refused; nor is an unconfirmed
  provider-backed checkout, which is a checkout rather than a purchase. A grant
  that does not narrow is still refused by the append-only fact when the
  account already holds a different grant (`grant_exists`), which is checked
  first.
- **OPERATOR IDENTITY AND REASON ARE RECORDED, NEVER INFERRED.** `operator_id`
  and `grant_reason` are NOT NULL; a grant without a named operator and a stated
  reason is unrepresentable, and credential-shaped text is refused by CHECK.
- **SELLABLE COMMERCIAL TIERS ONLY.** `plan` is CHECK-constrained to `pro` and
  `premium`. `starter` is refused for the same reason it is refused by checkout,
  pricing, provisioning, activation and the portal: it has no enforced
  entitlement tier, so granting it would hand out the free limits under a paid
  name.
- **IMMUTABLE + APPEND-ONLY.** Every UPDATE and every DELETE is refused by
  trigger; a correction is a manual review, never a silent overwrite.
- **DETERMINISTIC IDEMPOTENCY.** `idempotency_key` is the SHA-256 of a canonical
  identity no client can supply (`grant kind | account | tier`) and is UNIQUE.
- **STILL GATED BY THE LIFECYCLE.** A grant resolves through the existing
  `getEntitlements(grantPlan, status)`, so an account whose authoritative status
  does not carry a paid period still resolves to the free tier. A grant is not a
  lifecycle.

### Read side and disclosure

`resolveEntitlements` takes the grant's OWN tier as a required fifth argument
(`grantedPlan`), so a reader that forgets to ask passes `undefined`, which is not
a plan, and therefore takes the ordinary free path. Every production reader
selects it alongside `provider` and `activated`: `getBillingState`,
`StrategyService`, `SetupService`, `AlertService`, `BacktestService`,
 `ScannerService.getEligibleStrategies`, the three scanner route gates and
`AutomationService.readState`.

The paid half of that decision is `resolvePaidTier(plan, provider, activated)`,
and `resolveEntitlements` is exactly `getEntitlements` of whichever tier it names
(or of `grantedPlan`, when a grant exists). Splitting it out means the write
path asks the read path's own question — "what does this account hold without a
grant?" — instead of restating the provider/activation policy a second time.
The grantable-tier vocabulary is likewise stated once, in
`grantableEntitlementPlan` (`GRANTABLE_ENTITLEMENT_PLANS`): the read path
narrows a stored tier with that helper, so a value the resolver would honour can
never be silently undeclared and leave a granted account undisclosed.

The locking readers keep their `SELECT … FROM subscriptions … FOR UPDATE` row
lock untouched; the grant is a second, unique-index lookup against the account
id, so no reader's transactional shape changed and an account with no
subscription row still resolves its grant.

`GET /api/billing/me` publishes `entitlementGrant: { plan } | null` — always
present, so a client never has to tell "no grant" from "this build does not know
about grants". The projection is `.strict()` and carries **no** operator
identity, reason, id, idempotency key, kind, instant or payment field, and
`SubscriptionPanel` renders one read-only notice stating the tier, that **no
payment was made**, and that automation/live/broker execution stay off. It
contains no button, link or action.

The read-only billing overview (`GET /api/billing/portal`) is deliberately
**unchanged**: a grant is not a subscription, so the overview keeps stating that
nothing is owed and publishes `plan: null` for a granted account.

### Boundaries this change did not cross

- **No Paystack call of any kind, and no live plan registration.** No epoch, no
  pricing snapshot, no FX version, no checkout, no evidence and no activation is
  written. `billing:provision:live`, `billing:activate`, the webhook receiver,
  the sync mapping, the pricing lock and the entitlement matrix are untouched.
- **No change to `paymentConfirmed` derivation, `canAccessAutomation`, Gate 9,
  B1, B2, the M10 transport, paper execution, MT5/Exness or any broker work.**
- **Migrations 0001–0035 are byte-identical**; 0036 is additive and
  forward-only (one table, its indexes, triggers and comments) and refuses to
  apply (42704) without its foundations.
- **No `render.yaml`/Vercel change, no deployment, no production credential, no
  notification, no refund/proration/dunning, and no Starter selling.**

## Sandbox checkout surface (Billing Step 9)

**Status: delivered, sandbox (Paystack) only. It displays and initiates — it confirms nothing, activates nothing and grants nothing.** No migration, no new environment variable, no new provider operation and no change to any authority: activation stays the out-of-band Step 8 CLI, `paymentConfirmed` stays **derived** from the activation fact, the webhook receiver stays receipt-only, entitlements stay resolved server-side, the pricing lock stays immutable, and `grantsExecution` / `canAccessAutomation` stay `false` for every plan. Step 9 is the first `apps/web` billing change.

The surface, end to end:

```text
/settings   four choices — Pro|Elite × monthly|annual, rendered from the frozen catalogue (Starter never offered)
   |
   |--> POST /api/billing/customer   {}                             provision/USE the caller's own customer (Step 6, idempotent)
   |--> POST /api/billing/checkout   { cataloguePlan, interval }    epoch + pinned FX + immutable lock (PR-C, unchanged)
   |<-- BillingCheckoutSessionDto    status, authorizationUrl (VERBATIM), price, payment, paymentDisplay, fx, pins = false
   |
   |    the user pays on the provider's SANDBOX page (browser -> provider; this app is not in that path)
   |
   |--> POST /api/billing/verify     {}                             EXPLICIT click; verified evidence only (Step 7)
   |<-- BillingPaymentVerificationResult   verified => "evidence recorded, awaiting operator activation"
   |
   |    npm run billing:activate -- --user … --by … --reason …       out of band, operator-named (Step 8)
   |
   |--> GET /api/billing/me          providerStatus.paymentConfirmed: true  => "activated", checkout suppressed
```

| Layer | File | Role |
| --- | --- | --- |
| Contract | `packages/contracts/src/billing-checkout.ts` (new) | The Step 9 vocabulary: `billingCheckoutRequestDtoSchema` (the only body a browser may send — `{ cataloguePlan, interval }`, `.strict()`, Starter refused); `BILLING_CHECKOUT_CHOICES` (exactly four, derived from the frozen catalogue, never restated); `billingCheckoutSessionDtoSchema` (the strict DISCLOSED session — status, verbatim https-only `authorizationUrl`, commercial price, exact payment amount + display, FX disclosure, `initializedAt`, with `paymentConfirmed` / `planChanged` / `entitlementsChanged` / `grantsExecution` / `canAccessAutomation` pinned `z.literal(false)`); `billingCheckoutAuthorizationUrlSchema` (absolute **https**, no credentials — Zod's `.url()` alone accepts `javascript:`/`data:`, and this string is rendered verbatim as an `href`); the integer-only display helpers (`billingUsdAmountDisplay`, `billingPaymentAmountDisplay`, `billingFxRateDisplay` — BigInt arithmetic, no float touches money); and the five-state vocabulary `BILLING_CHECKOUT_STATES` + the pure `resolveBillingCheckoutState`. |
| Projection | same file | `projectBillingCheckoutSession(session)` — the ONE implementation of the response projection, and fail-closed: an `initialized` session with no pricing snapshot is refused (no price ⇒ no disclosure), a session that disagrees with its own snapshot on the commercial or payment amount is refused, an unsellable plan is refused, and a refusal raises `BillingCheckoutProjectionError` rather than forwarding anything. Its input type does not even NAME `reference`, `providerReference`, `provider` or `idempotencyKey`, so the omission is a property of the code, not a convention at a call site. |
| Route | `apps/api/src/routes/billing.ts` | `POST /api/billing/checkout` now sends `projectBillingCheckoutSession(session)`. Every existing behaviour is untouched: session auth, the strict body, epoch/FX derivation, the atomic snapshot+subscription+lock transaction, the `pricing_lock_required` 409 and the `502 provider_unavailable` refusals. A projection refusal is answered `502` `Checkout refused: session_not_disclosable.` — never the raw session. `POST /api/billing/customer`, `POST /api/billing/verify`, `POST /api/billing/sync`, `POST /api/billing/webhook` and `GET /api/billing/me` are unchanged. |
| Client | `apps/web/lib/api.ts` | `ensureBillingCustomer()` and `verifyBillingPayment()` send the EMPTY body `EMPTY_JSON_BODY = '{}'` (the subject is always the session user); `checkoutBilling(input)` validates the input through `billingCheckoutRequestDtoSchema` **before** sending, and parses the answer through `billingCheckoutSessionDtoSchema`, so a response carrying a reference, a provider identifier, an idempotency key or a pricing snapshot fails in the browser instead of being rendered. |
| Component | `apps/web/components/billing-checkout.tsx` (new) | `BillingCheckoutPanel` — the four choices, the two explicit actions, the server-provided disclosure, the verbatim payment link and the structured verification result. Sub-components (`BillingCheckoutChoices`, `BillingCheckoutSessionDisclosure`, `BillingVerificationNotice`) are presentational; `toVerificationSummary` reduces `BillingPaymentVerificationResult` to `{ verified, failureReason, failureMessage, replayed, verifiedAt }`, dropping the evidence row (provider references, transaction id, customer code, hashes) before it can reach the markup. `BILLING_CHECKOUT_STATE_COPY` and `BILLING_VERIFICATION_FAILURE_COPY` give every state and every typed failure reason its own words. |
| Panel | `apps/web/components/subscription-panel.tsx` | Now derives its badge and warnings from the SAME `resolveBillingCheckoutState`, so the two panels cannot disagree: `awaiting verification`, `evidence · awaiting operator activation`, `activated`, `billing unavailable` (including a failed read, which is no longer presented as "loading"). Still display-only — no button, no link, no affordance. `PlanComparison` copy updated: a sandbox checkout surface and a read-only overview card exist; saved payment methods, self-serve cancellation and live payment still do not. |
| Page | `apps/web/app/settings/page.tsx` | Renders `BillingCheckoutPanel` next to `SubscriptionPanel`, owns the billing read (and its failure flag) and lifts the UI-local evidence fact so both panels state the same thing. A successful checkout re-reads `GET /api/billing/me`, because the first checkout writes the subscription row and its lock. (Since Billing Portal v1 the same transition — and a recorded evidence — also re-reads `GET /api/billing/portal`, so the two server-derived surfaces cannot contradict each other: see the Portal v1 *Page* row.) |
| Tests | `packages/contracts/test/billing-checkout.test.ts`, `apps/web/test/billing-checkout.test.ts`, `apps/web/test/subscription-panel.test.ts`, `apps/api/test/billing-checkout.test.ts`, `apps/api/test/billing-customer.test.ts`, `apps/api/test/entitlement-hardening.test.ts` | The four choices and the refusal of Starter; the projection's disclosure and its omissions (asserted on the RAW wire body); the DTO's pins; the https-only verbatim URL; the five states and checkout suppression; the absence of any timer/effect/poll in the component source; the `{}` bodies and the exact checkout body on a fake transport; the fail-closed client parse; and the unchanged pricing/lock/entitlement regressions, now pinned against the durable snapshot instead of a forwarded one. |

### What the browser is sent — and what it is never sent

| Disclosed (`BillingCheckoutSessionDto`) | Removed by the projection |
| --- | --- |
| `status` (`initialized` / `unavailable` / `failed`) | `provider` (the provider identifier) |
| `authorizationUrl` — **verbatim**, https-only, `null` unless initialized | `reference` (our `ve-chk-…` checkout reference — the input to the verification read) |
| `price` — `{ cataloguePlan, interval, currency: USD, amountMinor, display }` | `providerReference` (the provider's own reference) |
| `payment` + `paymentDisplay` — the exact GHS amount in integer minor units | `idempotencyKey` |
| `fx` — rate integers, `rateDisplay`, `fxRateVersionId`, `fxRateEffectiveFrom`, `fxRateCapturedAt`, `fxRateSource`, `roundingMode` | `pricing` — the whole immutable snapshot, including `providerPlanId`, `catalogueVersion`, `pricingPolicyVersion` and `computedAt` |
| `initializedAt` | anything the DTO does not declare (`.strict()`, in both directions) |
| `paymentConfirmed` / `planChanged` / `entitlementsChanged` / `grantsExecution` / `canAccessAutomation` — all `false` by type | |

The disclosure is exactly what the pricing decisions require — "USD price (prominent) + exact GHS amount + rate, version and time. GHS is shown before payment" — and nothing more. `POST /api/billing/verify` keeps its existing Step 7 result shape (unchanged by this step); the browser reduces it to the five display facts above before rendering.

### The five states

| State | Server facts | What the surface does |
| --- | --- | --- |
| `free` | no provider-backed row (or a historical `provider IS NULL` row) | offers the four choices and the checkout action |
| `awaiting_verification` | `providerStatus.provider != null`, `paymentConfirmed: false` | still offers checkout (a retry returns the same locked price) and explains that the plan and price are locked server-side |
| `evidence_recorded` | as above, PLUS this UI session was told `verified: true` | **suppresses checkout** — no choice, no button, no link; states that evidence is a receipt and names the only activation path (`npm run billing:activate`) |
| `activated` | `providerStatus.paymentConfirmed: true` (derived from the Step 8 fact) | **suppresses checkout**; the paid limits shown are the server's |
| `unavailable` | billing state unreadable, or the surface is refusing | offers nothing and claims nothing; a failed read is never presented as the free state |

Precedence is fixed and server-first: `activated` > `evidence_recorded` > `awaiting_verification` > `unavailable` > `free`. The evidence flag is UI-local by design — a page reload legitimately loses it and the surface returns to `awaiting_verification`, because the server has not confirmed anything.

### What Step 9 deliberately does not do

- **No polling and no automatic verification.** No timer, interval, effect, socket, retry loop or "check again shortly": the provider is read only when the user clicks **Verify payment**. Returning from the provider's page changes nothing by itself.
- **No payment confirmation and no activation.** A checkout session is an offer to pay and verified evidence is a receipt; the DTO pins `paymentConfirmed: false` and only the Step 8 operator CLI can move the derived field. The UI says so in every state.
- **No entitlement or execution change.** `resolveEntitlements`, `getBillingState`, `grantsExecution` and `canAccessAutomation` are untouched; the provider→FREE gate still applies to an unactivated row, and the scanner/limits/automation gates behave exactly as before.
- **No change to the webhook, sync, verify, customer or activation authorities.** The receiver stays receipt-only, `sync` still applies only `SUBSCRIPTION_STATUS_FOR_PROVIDER_STATE`, `verify` still records evidence after exact reconciliation, `customer` stays the only writer of `billing_customers`, and activation stays out of band with no HTTP surface.
- **No price, rate or plan decision in the browser.** The four choices carry the frozen catalogue's own price objects; the chargeable amount, the rate and the plan actually priced come from the server, and an existing immutable lock outranks the selection (the surface says so when they differ).
- **No provider detail, credential or secret in the client.** No key, no provider endpoint, no provider field name, no reference, no idempotency key and no evidence hash reaches the bundle; the projection strips them server-side and the client's strict parse refuses them if they ever appear.
- **No live payment and no production change.** Sandbox/test only (`sk_test_`), no new environment variable, no `render.yaml`/Vercel change, no deployment, no notification, no refund/proration/dunning execution, no self-serve portal (the read-only overview arrived later, in Billing Portal v1) and no Starter selling (Step 10a shows Starter as "Not available yet"; it is never offered). `PUBLIC_APPLICATION_ORIGIN` still decides the callback (`<origin>/settings`) and an empty value still disables checkout entirely.

## Read-only billing overview (Billing Portal v1)

**Status: delivered. It is READ-ONLY: it displays server facts, claims nothing
it cannot state, offers no action and grants nothing.** No migration, no new
environment variable, no provider call, no new provider operation and no change
to any authority: activation stays the out-of-band Step 8 CLI, the webhook
receiver stays receipt-only, entitlements stay resolved server-side,
`canAccessAutomation` / `grantsExecution` stay `false` for every plan, and
automation, live execution and broker execution stay OFF.

```text
GET /api/billing/portal   (session-authenticated; no body, query or header is read)
      |
      |--> readBillingPortalFacts(pool, user.id)      the SESSION user's own rows only
      |      subscriptions                            plan, status, provider, catalogue plan,
      |                                               interval, current_period_end,
      |                                               cancel_at_period_end, sync flags
      |      billing_subscription_activations EXISTS  activated        (the only payment authority)
      |      billing_verified_transactions    EXISTS  evidenceRecorded (a receipt)
      |
      |--> projectBillingPortalSummary(facts)          the strict BillingPortalSummaryDto
      v
   { state, plan, periodEnd, cancelAtPeriodEnd, canAccessAutomation: false, grantsExecution: false }
```

| State | Server facts | What the portal states |
| --- | --- | --- |
| `free` | no `subscriptions` row (Model C), or a non-commercial (`provider IS NULL`, `plan = 'free'`) row | nothing is owed: no plan, no renewal and no cancellation state |
| `awaiting_verification` | provider-backed row, no activation fact, no evidence | the checkout exists and no payment is confirmed; the plan and interval are stated as the checkout's plan, with the trusted stored period end if one exists |
| `evidence_awaiting_activation` | provider-backed row, verified evidence exists, no activation fact | a receipt exists and is not an activation; the entitlement is still the free tier |
| `activated` | an immutable activation fact exists AND the row's authoritative lifecycle still carries a paid period (`active` / `trialing` / `past_due`) | the plan, the interval, the stored period end and the authoritative cancellation state |
| `unknown` | a row the server cannot classify honestly — no coherent commercial identity, `sync_state = 'conflict'` / `sync_required`, a lifecycle that no longer carries a paid period, or a non-commercial row whose internal plan is paid | nothing is claimed: plan, period end and cancellation state are all `null` |
| `unavailable` | the read or the projection failed | `UNAVAILABLE_BILLING_PORTAL_SUMMARY`: every optional field `null`, no reason and no provider error |

| Layer | File | Role |
| --- | --- | --- |
| Contract | `packages/contracts/src/billing-portal.ts` (new) | `BILLING_PORTAL_STATES` (the six states), `billingPortalSummaryDtoSchema` (the strict, minimal summary — `state`, `plan: { cataloguePlan, interval } | null`, `periodEnd | null`, `cancelAtPeriodEnd | null`, with `canAccessAutomation` / `grantsExecution` pinned `z.literal(false)` and a `superRefine` that forbids a plan, period end or cancellation state in the three states that state no subscription), `UNAVAILABLE_BILLING_PORTAL_SUMMARY` (the frozen fail-closed answer), and the pure `resolveBillingPortalState(facts)` / `projectBillingPortalSummary(facts)`. The facts interface names no user, customer, subscription or provider identity, no reference, no hash, no idempotency key and no pricing field: the omission is a property of the code, not a convention at a call site. |
| Read | `packages/core/src/billing/portal.ts` (new) | `readBillingPortalFacts(db, userId)`: one parameterized `SELECT` over an explicit column list (never `SELECT *`, never a provider code, reference, hash or pricing-lock column) plus two `EXISTS` checks (the activation fact and the evidence). An unparseable row raises instead of degrading into a permissive default. It writes nothing, calls no provider and resolves no entitlement; `BILLING_PORTAL_LIVE_LIFECYCLE_STATUSES` is a DISPLAY-only list pinned against `getEntitlements()` by `packages/core/test/billing-portal.test.ts`, so the display rule and the enforcement matrix cannot drift apart. |
| Route | `apps/api/src/routes/billing.ts` | `GET /api/billing/portal` — session-authenticated, the subject is always `user.id`, and no request input is read at all: a `userId` / `customerId` / `subscriptionId` query parameter or body changes nothing. The answer is the projection; any failure is answered `UNAVAILABLE_BILLING_PORTAL_SUMMARY` after a server-side log, so no reason, provider error or partially read row reaches the browser. |
| Client | `apps/web/lib/api.ts` | `getBillingPortalSummary()` — a body-less `GET` whose answer is parsed through `billingPortalSummaryDtoSchema`, so a response carrying an identity, provider, reference or pricing field fails in the browser instead of being rendered. |
| Component | `apps/web/components/billing-portal.tsx` (new) | `BillingPortalPanel` — `BILLING_PORTAL_STATE_COPY` gives each of the six states its own label, tone and explanation; the plan and interval render only when the server stated them, renewal only from a persisted period end (otherwise "Unavailable" copy that says no date is inferred), and the panel contains no button, link, form, input, effect, timer or API call. |
| Page | `apps/web/app/settings/page.tsx` | Renders `BillingPortalPanel` above `SubscriptionPanel`, with its own read and its own failure flag, so a failed overview read cannot be mistaken for the free state. The page also keeps the two SERVER-DERIVED surfaces from contradicting each other at the two transitions it orchestrates itself: a checkout attempt re-reads BOTH `GET /api/billing/me` and `GET /api/billing/portal` (`reloadBillingSurfaces` — the first checkout writes the subscription row and its lock, moving the overview off `free`), and a verified evidence recording lifts the UI-local fact AND re-reads the overview (`handleEvidenceRecorded` — the evidence row moves the overview to `evidence_awaiting_activation`), so the overview is never left stating a server state this page itself moved. Both handlers are plain re-reads of the session user's own state; they confirm nothing and write nothing (`apps/web/test/settings-billing-coordination.test.ts`). |
| Tests | `packages/contracts/test/billing-portal.test.ts`, `packages/core/test/billing-portal.test.ts`, `apps/api/test/billing-portal.test.ts`, `apps/web/test/billing-portal.test.ts`, `apps/web/test/settings-billing-coordination.test.ts` | The six states and the strict DTO; the absence of interval arithmetic; the classification table; the live-status pin against the entitlement matrix; the authorization and billing-truth matrix against a real database (own-subject only, injected identity ignored, `status = 'active'` ≠ activated, evidence ≠ activation, activation = activated, a missing renewal date stays unavailable, `canAccessAutomation` false); the sensitive-field boundary asserted on the RAW response body; the fail-closed read (a fault-injected `subscriptions` read answers `unavailable`, leaks nothing and writes nothing); the read-only UI (no control of any kind, unavailable renewal copy, no provider/internal identifier in the markup); and the page-level coordination — BOTH server-derived surfaces re-read together at the two transitions the settings page orchestrates (a checkout attempt, a recorded evidence), so the overview never keeps stating a server state the page itself moved. |

### What Billing Portal v1 deliberately does not do

- **No self-service management beyond cancellation.** The overview adds no invoice endpoint/model/view, no payment-method management, no plan mutation and no refund action. Batch B adds exactly one self-service verb — `POST /api/billing/cancel` (see *Cancellation and the derived paid-through period*) — which stops future renewals and never ends paid access early.
- **No renewal arithmetic.** `periodEnd` is published only when `subscriptions.current_period_end` already holds one. Nothing is derived from `monthly`/`annual`, from the activation instant or from any clock — the contract module contains no date construction at all.
- **No new authority and no entitlement change.** `activated` is a READ of the Step 8 activation fact; `resolveEntitlements`, `getBillingState`, the webhook receiver, the sync mapping, checkout, pricing and the pricing lock are untouched, and `canAccessAutomation` / `grantsExecution` stay `false`.
- **No migration.** The overview reads the existing 0014 / 0031 / 0033 / 0034 columns and tables; no schema change was required or made.
- **No sensitive field.** The response carries no user, customer, subscription, pricing-snapshot, evidence or activation id; no provider name, customer/subscription/plan code or reference; no transaction or checkout reference; no evidence hash; no idempotency key; no card or bank data; no raw provider payload or error; no email verification token; no authorization code; and no operator activation detail.

## Starter disposition (Billing Step 10a)

**Decision (Billing Step 10a): Starter is NOT sold in this build.** It stays in
the commercial catalogue as a documented future concept, and that is all it is.
No internal plan value, no entitlement definition, no provider plan and no
sellable epoch exist for it, and nothing in the checkout, pricing, provisioning,
activation, portal, entitlement, automation, execution or Paystack path was
widened to make it sellable. The UI states it plainly: the plan comparison marks
the Starter card **"Not available yet"** and explains that Starter is a
*catalogue concept only* — not offered, not purchasable, and with **no enforced
entitlement tier**.

This section is the single place that records the decision. Step 10a is
documentation and display copy only: it adds **no route, no service, no
migration, no schema change, no provider operation and no authority**.

| Layer | File | What Step 10a does |
| --- | --- | --- |
| Catalogue cards | `apps/web/components/subscription-panel.tsx` (`PlanComparison`) | Derives sellability from `BILLING_CHECKOUT_SELLABLE_PLANS` (imported, never restated), marks every catalogue entry that is not a sellable plan **"Not available yet"** (today: Starter only) and states that Starter is a catalogue concept only with no enforced entitlement tier. Pro/Elite rendering and the current-plan badge are unchanged, and no card offers any action. |
| Tests | `apps/web/test/subscription-panel.test.ts` | Every catalogue entry renders; exactly the non-sellable entry is marked unavailable; Starter is described as a concept; no card — Starter included — offers an action; the current-plan badge is unchanged (Starter can never be current); sellability is pinned to `BILLING_CHECKOUT_SELLABLE_PLANS` behaviourally and in the component source (no restated sellable-plan literal). |
| README | `README.md` | States that Pro/Elite are what is sold and that Starter is a catalogue concept only — not sold, not purchasable, no enforced entitlement tier, shown as "Not available yet". |
| This document | `docs/billing.md` | Records the decision, the twelve gates and the two unresolved product decisions; the existing Starter statements point here. |

### What "not sold" means here, precisely

- **No internal plan value.** `USER_PLANS` is `free` / `pro` / `premium`
  (`packages/contracts/src/users.ts`), and migrations `0001` / `0014`
  CHECK-constrain `users.plan` / `subscriptions.plan` to exactly those values.
  `INTERNAL_PLAN_FOR_COMMERCIAL_PLAN.starter` stays `null`.
- **No entitlement definition.** `getEntitlements()` has no `starter` branch; a
  hypothetical internal value would fall through `default` to the free set,
  which is why adding one is an **entitlement change** and not a naming change.
- **No provider plan and no pricing.** `billing_provider_plans` and
  `billing_pricing_snapshots` CHECK `catalogue_plan IN ('pro','elite')`, the
  Step 4 provisioning workflow provisions only the four sandbox combinations
  (Pro Monthly, Pro Annual, Elite Monthly, Elite Annual — the two sellable
  catalogue tiers, each in both billing periods), and both pricing entry points
  refuse a plan returned by `unmappedCommercialPlans()`.
- **No checkout and no activation.** The server's checkout input schema is
  `z.enum(['pro','elite'])`, and the activation authority — plus the migration
  `0034` CHECK and its coherence trigger — refuses `starter` explicitly.
- **No portal identity.** The read-only overview resolves a commercial identity
  only for a sellable plan, so a rogue Starter row would state nothing.
- **Paystack is not asked to do anything new.** No API call, no plan
  registration, no endpoint, header, credential or payload change: Step 10a
  contains no provider code and changes no provider behaviour.

### The twelve gates that would all have to be widened

Selling Starter is **not** a copy change. Every one of the following twelve
enforcement points refuses Starter today; all twelve would have to be widened
together, deliberately, in a reviewed change. The first three are the minimum
set PR2 recorded; this is the full inventory:

| # | Gate | Anchor | What would have to widen |
| --- | --- | --- | --- |
| 1 | Internal plan vocabulary + stored CHECKs | `packages/contracts/src/users.ts`; migrations `0001`, `0014` (`plan IN ('free','pro','premium')`) | a new internal plan value and a migration widening both CHECKs |
| 2 | Compatibility mapping | `packages/contracts/src/billing-catalogue.ts` (`INTERNAL_PLAN_FOR_COMMERCIAL_PLAN.starter = null`) | the mapping that says no internal value exists yet |
| 3 | Entitlement definition | `packages/core/src/billing/entitlements.ts` (no `starter` branch; `default` → free) | an explicit entitlement tier and its matrix tests (**an entitlement change**) |
| 4 | Compatibility constraint in the database | `packages/core/src/db/migrations/0031_provider_billing.sql` → `subscriptions_catalogue_plan_mapping_check` | the CHECK that makes `catalogue_plan = 'starter'` unpersistable |
| 5 | Server checkout input | `packages/core/src/billing/checkout.ts` → `billingCheckoutInputSchema` (`z.enum(['pro','elite'])`) | the request refusal, which happens before any pricing or provider work |
| 6 | Pricing derivation | `packages/core/src/billing/pricing.ts` (both entry points refuse `unmappedCommercialPlans()`) | both refusals and their tests |
| 7 | Provider-plan epochs | `packages/core/src/billing/provider-plans.ts` (`forbidden_plan`) + `0032` → `billing_provider_plans_catalogue_plan_check` | epoch registration and the CHECK |
| 8 | Pricing-snapshot persistence | `0032` → `billing_pricing_snapshots_catalogue_plan_check` | the CHECK the immutable pricing lock depends on |
| 9 | Step 4 sandbox provisioning | `packages/core/src/billing/provisioning.ts` (exactly the four Pro/Elite × monthly/annual sandbox combinations) | the provisioning workflow — and a provider plan would have to exist first |
| 10 | Activation authority | `packages/core/src/billing/activation.ts` (`forbidden_plan`) + `0034` CHECK and coherence trigger | the service refusal, the CHECK and the trigger |
| 11 | Checkout contract + surface | `packages/contracts/src/billing-checkout.ts` (`BILLING_CHECKOUT_SELLABLE_PLANS`, `BILLING_CHECKOUT_CHOICES`) and `apps/web/components/billing-checkout.tsx` | the sellable set and the four offered choices |
| 12 | Portal identity + seam sellability | `packages/core/src/billing/portal.ts` and `packages/contracts/src/billing-provider.ts` (`isSellableBillingPlan`) | the commercial-identity resolution |

The split above counts **one gate per enforcement boundary**, and counts a
database constraint together with the service check it mirrors. **No gate was
widened by Step 10a**: this list is the checklist a future change must walk, and
it is deliberately the only place the enumeration is stated.

### M8.8 strategy-ceiling alignment; Starter sale remains deferred

M8.8 aligns the **strategy-creation ceiling** with the published catalogue:
`free` (the existing no-subscription fallback) is limited to 1 strategy,
internal `pro` to 5, and internal `premium` (commercial Elite) is unlimited.
The other free quotas and feature flags are unchanged. The server does not
rewrite subscription rows or delete/disable existing strategies; strategy
creation is refused at the ceiling. Operator grants still resolve through the
same internal tier matrix, and a pending provider checkout still receives only
the free fallback until the existing activation authority exists.

This is not a decision to sell Starter or to change pricing. Starter remains
non-sellable and has no dedicated internal `UserPlan`; whether a separate
commercial Starter subscription should exist, and whether free should remain a
distinct product, are still open product decisions. No prices, provider-plan
epochs, subscription/customer records, or migrations are changed by this code
change.

## Self-serve billing management scope (Billing Step 9b)

**Status: C-1 DELIVERED (by Batch B); R-1 DELIVERED (2026-10-17).** This
section records the Billing Step 9b scope as superseded by Batch B for
cancellation, and what remains outside it. R-1 is implemented as the bounded,
read-only **Verified Payment Records** API and Settings card, using existing
verified evidence. C-1 (customer-facing cancellation) is now implemented as
the non-immediate **`POST /api/billing/cancel`** — see *Cancellation and the
derived paid-through period (Batch B)* below. The implementation adds no
migration, schema change, provider operation beyond the documented disable,
credential, payment confirmation, entitlement, or execution authority.

9b is complete under *Later billing PRs* (#9): the read-only R-1 surface and
Batch B non-immediate cancellation are delivered; provider-issued invoices
are not approved. No other customer-facing billing management is included.

**C-1** and **R-1** are operator-approved and recorded in *Decisions
(operator-confirmed)* above. The detailed dispositions and implementation
boundaries follow.

### 1. The 9b boundary

| Capability | In 9b? | Disposition |
| --- | --- | --- |
| **Customer-facing cancellation** | **DELIVERED by Batch B — non-immediate only** | `POST /api/billing/cancel` stops future renewals; paid access runs to the derived paid-through end. No immediate cancellation, no refund, no plan/payment-method verbs. |
| **Verified payment records** | **DELIVERED — read-only R-1 scope** | Uses only existing `billing_verified_transactions` evidence. The authenticated-user and server-mode scoped route returns at most 25 newest records in a strict minimal DTO with stored integer GHS minor amounts and persisted paid/verified times. It discloses that records cover only transactions verified through VeltrixEye—not complete invoice, renewal, failure, or refund history. No provider invoices/receipts, Paystack calls, FX recalculation, cancellation, or entitlement behavior. |
| **Provider-issued invoices** | **Not approved / out of 9b** | Subscription lookup is not an invoice source. Local verified payment evidence must not be labelled as invoices or provider receipts. |
| **Payment-method management** | **OUT of 9b** | This build persists no card, authorization or bank detail and reads none. The provider's `authorizations[]` on a customer fetch is credential-shaped material the adapter never reads, and a management surface over it would have to display reusable payment credentials. That is a separate decision with its own security review, not a 9b capability. |
| **Plan changes** (upgrade / downgrade) | **OUT of 9b** | Provider plan-change semantics are documented as **unknown** (in-place change vs new subscription, re-authorization, timing — *paystack-provider-contract.md* §1), `PUT /plan` is forbidden by the provider-mutation decision, and a change would move the entitlement identity, which no billing surface may do (`planChanged` / `entitlementsChanged` are pinned `z.literal(false)`). A plan change is a NEW checkout against a NEW epoch (D-9) — a purchase path the Step 9 surface already provides — not a self-serve mutation of an existing subscription. |
| **Refunds** | OUT | Later billing work (#11), its own PR, and it must use the amount actually charged (D-6). |
| **Proration** | OUT | Later billing work (#11), its own PR. |
| **Dunning** | OUT | Later billing work (#11), its own PR. The provider documents that "subscriptions aren't retried", so a local dunning policy would be new product behaviour rather than a passthrough. |
| **Production go-live** | OUT | Later billing work (#12), gated on everything above. |

9b's approved customer-facing scope is now fully accounted for: the bounded
read-only **Verified Payment Records** view is implemented at
`GET /api/billing/verified-payment-records`, and Batch B delivers
non-immediate **in-app cancellation** at `POST /api/billing/cancel` (stops
future renewals; preserves paid access; no further provider surface).
Provider-issued invoices are not approved, and payment-method management,
plan changes, refunds, proration, dunning and go-live remain out. There is
no immediate cancellation anywhere in this build.

### 2. Decision C-1 — customer-facing in-app cancellation (DELIVERED by Batch B)

**Verified implementation.** `cancelSubscription` in
`packages/providers/paystack/src/provider.ts` implements non-immediate
cancellation. `immediate: true` is rejected with `invalid_request` **before
any provider call**: the adapter does not approximate mid-period termination
with the disable operation. A canonical request and an explicit provider
subscription id/code are required; a local user id alone is insufficient.

`PaystackClient.disableSubscription` first reads
`GET /subscription/:id_or_code`, checks the echoed identity and configured
mode/domain, and requires a usable `email_token`. It then makes one
form-encoded `POST /subscription/disable` with the provider's `code` and
`token`. The token is held transiently inside the client, used for that call,
and dropped; it is not returned across the seam, persisted, or logged.
Provider-authored disable error messages redact the token. There is no retry
or assumed provider idempotency. Missing credentials, conflicting identity,
wrong domain, ambiguous errors or a failed read prevent the disable call;
a failed disable is an error, not a cancelled-looking result.

After acknowledgement the adapter returns `unsubscribed` (the shared mapping
of `non-renewing`), `cancelAtPeriodEnd: true`, the subscription code and the
caller's canonical reason. It does **not** invent a period end or cancellation
instant: periods, `cancelAt` and `cancelledAt` remain `null`. This is an adapter
result, not a database write, entitlement change or durable customer-facing
cancellation record. `PAYSTACK_UNIMPLEMENTED_REASONS` contains only
`synchronizeSubscription`, not `cancelSubscription` or `findSubscription`.

**C-1 disposition (superseded).** The four preconditions are addressed by
Batch B, which is why the deferral no longer applies: (1) the paid-through
period is DERIVED from the server-verified `paid_at` plus the locked
calendar-month interval, persisted once at activation, labelled derived
everywhere and enforced at read time — access is preserved to its end;
(2) durable cancellation status is recorded (`cancel_at_period_end` /
`cancel_at` / `cancellation_reason`) by the cancellation service and by the
verified synchronization path (will-not-renew pair written once per row);
customer reporting is the read-only overview plus the explicit two-step
confirm surface, never a fabricated instant; (3) provider uncertainty is
handled fail-closed — scheduling is idempotent (`already_scheduled`
replays call nothing), one provider disable per fresh scheduling, a refused
provider call writes nothing locally, and a verified synchronization
reconciles drift; and (4) support/terms implications are documented here and
in the UI copy (non-immediate, paid access preserved, no refund implied).
The route never carries provider detail in its answer.
The `GET /api/billing/portal` and `/settings` overview remain read-only for
everything except the one cancellation surface; adapter availability alone
still does not authorize any other provider verb.

### 3. Decision R-1 — read-only Verified Payment Records (APPROVED; IMPLEMENTED)

The provider-read behavior below is unchanged context only; neither subscription
lookup nor synchronization is a source for this view. R-1 uses only
`billing_verified_transactions` evidence.

**Verified implementation.** `findSubscription` performs the documented single
subscription GET, requiring an explicit provider id/code, not just a local
user id. It checks the echoed identity and configured domain. Only a 404 that
clearly identifies a missing subscription returns `null`; ambiguous or
authorization-shaped 404s and malformed responses are errors. The read is one
attempt, with no retry, local writes or entitlement grant.

It returns normalized subscription/customer identifiers, the provider plan
code, a supported payment amount/currency when available, and lifecycle state
through the shared mapping: `active` → `active`, `non-renewing` →
`unsubscribed`, `completed` → `expired`, `cancelled` → `cancelled`; ambiguous
`attention` and undocumented statuses → `unknown`. It does not infer a
commercial plan, interval, period, cancellation instant or payment confirmation.
In particular, the read's `cancelAtPeriodEnd: false` is not affirmative evidence
that renewal is enabled; `non-renewing` is conveyed as lifecycle state, not an
invented cancellation flag. Credentials and raw provider payloads do not cross
the seam.

`verifySubscription` remains a **different read**:
`GET /transaction/verify/:reference`. It reports transaction evidence and
always reports subscription lifecycle `unknown`; a successful transaction is
not an active subscription. `describe().verification.subscriptionRead` still
literally reports `'none'` within the transaction-verification metadata; it
must not be used to conclude that `findSubscription` is unavailable. The
implemented-operation list and tested methods establish that capability.

Core's `BillingSubscriptionSyncService` (used by `POST /api/billing/sync`)
prefers a bound subscription code, then id, and otherwise falls back to
transaction verification. It validates identity and applies its canonical
mapping and guarded writes; a `null` subscription read is unusable, not proof
of cancellation. The adapter's own `synchronizeSubscription` still refuses
because core owns synchronization. Neither lookup nor sync grants payment
activation. The portal reads persisted local facts and activation authority;
it does not call the provider or calculate renewal dates from an interval.

**Verified implementation (2026-10-17).** The Settings surface reads
`GET /api/billing/verified-payment-records`, backed only by the existing
`billing_verified_transactions` evidence table. The route derives the subject
from the authenticated session and the provider domain from server
configuration; neither is request-selectable. The query returns at most the 25
newest records for that user and mode. The strict DTO contains only the stored
GHS amount in integer minor units, its currency/exponent, and persisted paid and
verified timestamps; row/user/subscription ids, provider references/status,
hashes, idempotency keys, pricing snapshots and raw payloads are not selected
or disclosed. Malformed data and read failures return the fixed unavailable
answer rather than a partial list.

The Settings card clearly limits coverage to transactions verified through
VeltrixEye and states that the view is not a complete invoice, renewal, failed-
payment, refund or provider-issued receipt history. It must not create provider
invoices or receipts, call Paystack, recalculate FX, or add cancellation or
entitlement behavior. Subscription lookup is not an invoice source; the
receipt-only `billing_provider_events` ledger is not verified payment evidence
or an invoice list. Normalizing `invoice.update` / `invoice.payment_failed`
does not implement invoice retrieval or customer invoice delivery. This change
adds no migration, provider operation or billing authority and was tested only
against local embedded PostgreSQL fixtures; it is not production verification.

Any future lifecycle/cancellation display must retain the authoritative,
guarded persistence boundary and state `null` / `unknown` where facts are not
known. It must not infer lifecycle from transaction success, unsupported event
names, deployment status, or a calculated period. Stub-transport adapter tests
are implementation evidence, not proof of a real sandbox management run or
production health.

### 4. Sandbox prerequisite — separate operator evidence required

The Step 4 provisioning workflow exists
(`packages/core/src/billing/provisioning.ts`). Code inspection and
stub-transport tests do not establish current deployed FX/plan records or a
real sandbox subscription. Without a registered plan epoch, checkout fails
closed with `plan_not_registered`. C-1 defers customer-facing cancellation;
the delivered R-1 view reads only existing verified evidence and requires no
provider management call or sandbox provisioning. Any separately authorized
sandbox management exercise still requires separately verified provisioning
and subscription evidence.

**This reconciliation does not perform that operator run or clear AC5.** It
publishes no FX rate, creates no provider plan, registers no epoch, and
provisions no sandbox data. The runbook remains under *Sandbox plan
provisioning (Step 4)*. No deployment or health-check status is a substitute
for this evidence.

### 5. Boundaries this section preserves (unchanged by 9b)

The following scope restrictions are not relaxed by this reconciliation:

- **No go-live authorization.** The adapter defaults to test mode and validates
  mode-matched keys/domain; explicit live configuration exists (see *Live mode
  is configuration, not a go-live procedure*). Capability is not operational
  approval. The execution flag `live` stays `false`.
- **No production credentials**, no production FX publication, no production
  provider-plan registration, no production activation, no `render.yaml` or
  Vercel change, and Render stays on the Free plan.
- **No provider mutation beyond the documented disable.** Batch B adds exactly
  one provider call (non-immediate `subscription/disable`, at most one per
  fresh scheduling). No plan mutation (`PUT /plan` is never called), no refund
  call, no payment-method write. A price change remains a NEW epoch plus a NEW
  provider plan, retired locally.
- **The webhook stays receipt-only** unless separately authorized: it records
  `billing_provider_events` rows and never touches `subscriptions`,
  entitlements or any execution gate.
- **Entitlements stay server-resolved** from the internal `plan` + `status`
  pair; `paymentConfirmed` stays derived from the Step 8 activation fact; no
  billing surface, read or write, can move either.
- **Automation and execution stay OFF.** `canAccessAutomation` and
  `grantsExecution` stay `false` for every plan; a self-serve billing action can
  never be an execution grant, and Elite's "priority execution" remains a
  commercial descriptor only.
- **No broker / MT5 / Exness work** — untouched.
- **No change to Gate 9, B1, B2**, the M10 transport or paper-execution
  behaviour.
- **No migration, no new column, no new environment variable, no new route.**

### What 9b is not

9b is not a licence to build the rest of the billing stream. It is not refunds,
proration or dunning execution (#11); it is not production credentials or
go-live (#12); it is not Starter sellability (Step 10a decided that Starter is
**not sold** in this build); and it does not authorize any provider verb
beyond the documented non-immediate disable. The customer-facing scope it
accounted for is delivered (Verified Payment Records and Batch B in-app
cancellation); payment-method management, plan changes, refunds, proration,
dunning, provider-issued invoices and go-live remain out.

## Cancellation and the derived paid-through period (Batch B)

**Status: DELIVERED.** This section records the owner-approved completion of
the billing purchase → confirmation → paid-access → cancellation lifecycle.
Batch A (#183, merged) landed the legal-consent and data-request groundwork.
Batch B (this
branch) delivers the remainder, sandbox-only, with no migration and no new
credential.

### 1. The derived paid-through period — what `current_period_end` now means

- `current_period_end` is the **derived paid-through end**: the server-verified
  Paystack `paid_at` plus the purchased calendar-month interval (`monthly` = 1
  month, `annual` = 12 months), UTC, clamped to the target month's last day
  (Jan 31 + 1 month → Feb 28/29). It is computed server-side
  (`packages/core/src/billing/period.ts`) and never read from, or invented by,
  the provider.
- It is **derived, and labelled derived everywhere**. Nothing guesses a date:
  an unknown interval or an unparseable `paid_at` refuses instead of
  approximating; a missing stored end is shown as `null` and never inferred.
- The derivation is **persisted exactly once**, at activation time: the
  activation transaction (`BillingActivationService`) writes
  `current_period_start = paid_at` and `current_period_end = derived end`
  guarded by `current_period_end IS NULL` (write-once), in the same transaction
  as the immutable activation fact and its audit event. Historical rows that
  never carry a period end stay `NULL` — dates are never backfilled or invented.
- Entitlement to the paid plan runs to that end. `getBillingState` derives the
  lapse **at read time**: a paid lifecycle (`active` / `trialing` /
  `past_due`) whose derived end is at-or-before now reads as `expired`
  (fail-open on missing data — an unknown end is never treated as lapsed). A
  best-effort guarded **write-back** persists the lapse idempotently
  (bumps `state_version` so a stale synchronization is rejected by its own
  concurrency guard, stamps `cancelled_at` once, keeps `cancellation_reason`
  `'user'` when the schedule was user-requested, else `'expired'`). No worker
  or scheduler exists; concurrent readers derive the same answer and at most
  one write lands.

### 2. Will-not-renew: what cancellation actually does

- `POST /api/billing/cancel` (session-authenticated, **empty `{}` body** — the
  subject is always the session user; no provider identity can be supplied;
  rate-limited to 10/min; strict `BillingCancellationResultDto` answer) asks
  the provider to **stop future renewals** — it never ends access early, and
  there is **no immediate cancellation verb anywhere in this build**.
- The service (`packages/core/src/billing/cancellation.ts`) locks the row
  `FOR UPDATE` and refuses typed and fail-closed: no provider registered →
  `provider_not_registered`; no provider-backed row → `subscription_not_found`;
  terminal row (`canceled`/`expired`) → `not_cancellable`; missing commercial
  identity or missing provider subscription identifier → `not_cancellable` /
  `subscription_identity_missing` (synchronize first). A provider refusal
  writes NOTHING locally.
- On provider acknowledgement the **schedule pair** is recorded once, guarded
  (`WHERE cancel_at_period_end IS NOT TRUE`), in the same transaction as the
  audit event: `cancel_at_period_end = true`,
  `cancel_at = COALESCE(cancel_at, current_period_end)` (stays `null` when
  there is no stored end), `cancellation_reason = COALESCE(..., 'user')`,
  `state_version` bumped. Status, plan, period bounds and `users.plan` are
  NEVER written; `cancelled_at` stays `NULL` (access continues).
- **Replay is a fixed point**: a second call observes the stored schedule and
  answers `already_scheduled` **without calling the provider** and writes
  nothing. A provider acknowledging but the local write failing reports
  exactly that — the next verified synchronization reconciles from the
  provider instead of this service guessing.
- The webhook receiver stays **receipt-only**; webhook delivery never cancels,
  reactivates or records a billing fact. Provider `cancelled` /
  `unsubscribed` ("non-renewing") are **scheduling signals**: the verified
  synchronization records the same will-not-renew pair once per row and
  **never moves `status`**; replays pass no scheduling intent and write
  nothing. Unscheduling (resume of renewals) is NOT implemented anywhere in
  this build.
- The **Settings surface** adds one card (`apps/web/components/billing-cancel.tsx`):
  it renders only when the server states a cancellation posture for this
  account, offers an explicit two-step "Stop renewals" confirm (no timer, no
  polling), and states plainly that access runs to paid-through end and never
  refunds unused time. The read-only overview remains read-only; the
  cancellation card is the single self-service billing action.

### 3. Payment receipt notification — after verified evidence, once

- A `payment_receipt` notification is sent ONLY after server-side verification
  records `billing_verified_transactions` (`POST /api/billing/verify`, fresh
  evidence only — never on an idempotent replay).
- The dedupe key is `payment_receipt:{evidence_hash}` — deterministic, so a
  re-sent verify cannot double-notify, and the out-of-band activation CLI no
  longer sends its own competing receipt (it kept the `subscription_activated`
  notification only).
- Notification failure NEVER reverses, delays or invalidates the verified
  payment: evidence and its audit are committed first; the notification is
  best-effort and out-of-band, and a failure is logged and dropped.

### 4. What Batch B deliberately does not do

No migration, no new environment variable, no live mode, no production
credentials, no production scheduler or worker, no refund/proration/dunning,
no plan-change or payment-method verb, no immediate cancellation, no
unsubscribe-vs-cancel distinction, no invoice issuance, no execution or
automation grant of any kind (`canAccessAutomation` / `grantsExecution` stay
`false` on every plan), and no change to the activation authority: payment
confirmation still requires the out-of-band operator action.

## Verification + synchronization (Later-billing-PR #7)

**Status: delivered, sandbox only. It grants nothing.** Contract detail:
[paystack-provider-contract.md](./paystack-provider-contract.md) §2.3.

| Layer | File | Role |
| --- | --- | --- |
| Transport | `packages/providers/paystack/src/client.ts` | `verifyTransaction(reference)` → documented `GET /transaction/verify/:reference`; documented fields only (`domain`, `status`, `reference`, `amount`, `currency`, `customer.id`, `customer.customer_code`), one attempt, typed fail-closed errors, nothing retained. |
| Adapter | `packages/providers/paystack/src/provider.ts` | `verifySubscription` remains the documented transaction-verify read and reports lifecycle state **`unknown`**. `findSubscription` uses the documented subscription GET and returns only normalized subscription facts; `synchronizeSubscription` remains a core-owned operation and refuses in the adapter. |
| Sync | `packages/core/src/billing/sync.ts` | `BillingSubscriptionSyncService`: when the local row has a bound `provider_subscription_code` (preferred) or `provider_subscription_id`, it reads that exact subscription once; otherwise it retains the checkout-reference transaction-verification fallback. Then ONE transaction claims the subscription's `received` ledger rows, applies status ONLY through `SUBSCRIPTION_STATUS_FOR_PROVIDER_STATE` guarded by `state_version`, binds a newly confirmed provider id subject to uniqueness/coherence, writes bookkeeping and settles the claimed rows. |
| Ledger | `packages/core/src/billing/webhook.ts` | `claimReceivedBillingProviderEvents` / `settleBillingProviderEvents` — the only processing transitions; the receiver never calls them. |
| Route | `apps/api/src/routes/billing.ts` | `POST /api/billing/sync` — session-authenticated, no body, per-IP limit `BILLING_SYNC_RATE_LIMIT_MAX = 10`/min, canonical `SubscriptionSyncResult` response. It uses an exact subscription read when a local provider id/code is available; missing read, provider refusal or unusable response returns `provider_unavailable` with nothing written. Rows without either identity retain transaction verification and its `unknown` lifecycle result. |

What it asserts, and what it deliberately does not:

- **(a) The documented subscription GET is the lifecycle read** when the
  local row has a previously bound provider subscription code or id. The
  adapter normalizes the published subscription status; no provider payload or
  credential crosses the seam.
- **(b) A subscription GET is never guessed.** Sync queries only the exact
  locally stored code (preferred) or id. If neither exists, the existing
  checkout-reference transaction-verification fallback remains in place.
- **(c) Undocumented statuses fail closed.** The subscription-read status is
  mapped through the canonical lifecycle vocabulary; an unmodelled value is
  `unknown` and requires manual review. The transaction-verify fallback still
  carries no subscription status, so its lifecycle result remains `unknown`;
  a transaction status (e.g. `success`) is never promoted to a subscription state.
- **(d) No cancellation is inferred** from unpublished shapes: no
  cancellation, period or plan fact is read or written.
- **(e) No paid grant.** `status` (via the canonical mapping, when one
  exists), `provider_state`, a previously-null identity-checked
  `provider_subscription_id` (when returned by the exact subscription read),
  and 0031 bookkeeping may move; `plan` is never written; the provider→FREE
  entitlement gate (`resolveEntitlements`) is unchanged, `paymentConfirmed` stays
  `false` (only a Billing Step 8 activation
  fact moves it), and the result pins
  `planChanged` / `entitlementsChanged` / `grantsExecution` to `false`.
- **(f) The Step 4 operator run is still pending** (below): no epoch is
  registered and no FX version is published in the deployed environment.

Outcome table (the mapping is the contracts' single source of truth):

| Verified state | Outcome | `status` | `sync_state` / `sync_required` | Bound `received` ledger rows |
| --- | --- | --- | --- | --- |
| `active`, `trialing`, `past_due`, `cancelled`, `unsubscribed`, `expired` (from exact subscription GET) | `updated` (or `unchanged` when already equal) | mapped value | `synced` / `false` | `processed` (`unrecognized` rows → `ignored`) |
| `unprovisioned` | `ignored` | unchanged | `pending` / `false` | `ignored` |
| `pending`, `unknown` (unmodelled subscription-read state or transaction-verify fallback) | `requires_manual_review` | unchanged | `conflict` / `true` | `ignored` |
| identity disagreement (customer, subscription id/code, or transaction-reference fallback) | `conflict` | unchanged (`provider_state` too) | `conflict` / `true` | `failed` |
| a concurrent writer moved `state_version` first | `conflict` | unchanged | unchanged | untouched (`received`) |
| verification failed / no provider | refused (`provider_unavailable`) | unchanged | unchanged | untouched (`received`) |

No migration: every column and CHECK used here is from 0031. The webhook
receiver is unchanged and stays receipt-only — it performs no verification and
moves no state.

## Sandbox plan provisioning (Step 4)

**Status: the workflow exists and is tested; the run has not happened.** No sandbox
plan is provisioned and no FX rate is published in the deployed environment. This
section is the runbook for a separately-authorized operator run that registers the
four sandbox epochs. Executing it is an explicit operational decision, never implied
by this repository.

Step 4 adds `packages/core/src/billing/provisioning.ts`, the outside-adapter workflow
that registers the four production-shaped sandbox plans (paystack-provider-contract.md
§7.2) as local `billing_provider_plans` epochs. It repairs
`BillingProviderPlanStore.register()` (migration 0032 declares
`catalogue_amount_minor` NOT NULL, so registration persists it).

### The four plan combinations

The workflow admits exactly four combinations. Starter and every other combination is
refused, and nothing is priced "new". Amounts come from the catalogue
(`packages/contracts/src/billing-catalogue.ts`) and are converted through ONE
operator-selected FX version.

| Slot | Catalogue plan | Billing interval | Catalogue price (USD) | Provider interval sent to Paystack |
| --- | --- | --- | --- | --- |
| `pro-monthly` | Pro | monthly | $39 (3900 minor) | `monthly` |
| `pro-annual` | Pro | annual | $390 (39000 minor) | `annually` |
| `elite-monthly` | Elite | monthly | $99 (9900 minor) | `monthly` |
| `elite-annual` | Elite | annual | $990 (99000 minor) | `annually` |

The GHS amount of each slot is **derived, never taken from evidence**:
`half_up(catalogue USD minor × FX rate)` via `computePaymentAmountMinor` /
`cataloguePriceMinor`. Evidence confirms the derivation and can never override it.

### What the workflow guarantees before anything is written

- Exactly **one operator-selected FX version** is used, read by id. It must be
  USD→GHS, `half_up`, already effective at the registration instant, and fresh
  (`registration_time − captured_at ≤ 900 s`, inclusive at 900; 901 s is refused).
  An id that does not exist is `missing`, never a promotion to "latest".
- Evidence must show **test mode**, **GHS**, minor-unit exponent 2, the explicit
  provider interval for the local period, an **uncapped** recurring plan (a
  payment-count cap is refused), and a genuine, non-placeholder `PLN_…` code, unique
  within the batch. Anything below Paystack's GHS minimum (10 pesewas) is refused.
- The GHS 2.00 capability-evidence plan (§7.1) is refused at batch admission
  (`excluded_provider_plan`) and can never become an epoch.
- The batch persists only after the **whole** batch validates. The four `register()`
  calls run in **one transaction** with the audit event; a write-time conflict rolls
  everything back. No partial batch can exist, and nothing is upserted or retired.
- **The database identity is verified on the write connection, inside that
  transaction, before the FX row is read or any INSERT is issued** (see the identity
  policy below).
- The module contains no transport, no credential and no environment read, never
  publishes FX and never retires an epoch (source-pinned in tests).

### Database identity policy — sandbox (remediation of PR #150 finding H1)

A loopback hostname proves nothing about which database answers it: a `localhost`
port-forward or SSH tunnel can reach a production cluster. A database **COMMENT is
never consulted and establishes no trust**: its owner sets it, so it cannot prove
what the database is. Identity is therefore decided by three facts, none of which is
taken from the connection string, from runtime input, or from a database comment:

1. **A reviewed allowlist file, committed outside the protected database:**
   `config/billing/database-identity-allowlist.json` (`schemaVersion` 1). Each entry
   binds an `id`, an `environment` (`sandbox` or `production`), the exact
   `databaseName` and the exact PostgreSQL `systemIdentifier`
   (`pg_control_system().system_identifier`, unsigned digits, at most 19). The
   parser refuses duplicate ids, duplicate identities, and any identity listed under
   both environments. The file's exact bytes are **pinned by SHA-256 in code**
   (`DATABASE_IDENTITY_ALLOWLIST_SHA256`), so an edited copy is refused
   (`allowlist_pin_mismatch`). Changing the allowlist therefore requires a reviewed
   code change that updates the pin.
2. **An operator SELECTION by id, never by name.** The run passes `--target <id>`.
   The id is a selector, not an authority: the database name and system identifier
   come only from the reviewed entry. A run cannot supply a name or identifier and
   thereby authorize a target. An unknown id, or an entry of the wrong environment,
   is refused before any connection (`target_not_approved`, `environment_mismatch`).
3. **The CONNECTED database's real identity, read on the write connection.** The
   verification reads `current_database()` and `pg_control_system().system_identifier`
   on the very connection the write uses, inside the transaction. Both must equal
   the entry exactly. A dry run performs the same check before any business read.
   An identity that cannot be read is never assumed to match (`identity_unverified`).

The refusal messages say WHICH fact differs (the name, or the cluster identifier)
and never echo its value.

**The committed allowlist currently has NO entries.** Every database is therefore
refused until an owner adds a reviewed entry and updates the pin in the same change.
This is the intended fail-closed state.

**A system identifier is an identity, not an environment assertion.** Every PostgreSQL
cluster is born with its own `system_identifier`, so a **physical clone of a production
cluster receives a different identifier** and does not inherit production's. The
identifier therefore never authenticates a database as "non-production": a physical
clone of production is still production data and must be reviewed and allowlisted on its
own, with the environment its owner asserts. The entry's `environment` is a reviewed
assertion, never derived from the identifier.

### Runbook (operator, separately authorized, sandbox only)

The run is driven by `npm run billing:provision:sandbox`, a thin wrapper over
`BillingPlanProvisioningService`. It is a **dry run by default** (validation only, zero
writes). Only an explicit `--apply` registers.

```bash
npm run billing:provision:sandbox -- --fx-rate-version <uuid> --by <operator-id> \
  --reason "<text>" --evidence '<json array of the four entries>' --target <sandbox-id> [--apply]
```

Refusals are checked in this order, and every one of them happens **before the first
connection**, except the identity check, which is the first thing the write connection
does:

1. Usage: all of `--fx-rate-version`, `--by`, `--reason`, `--evidence`, `--target` are
   required, once each, with no unknown flag. There is no flag that publishes, approves,
   sets a rate or sets a mode.
2. `--evidence` must be valid JSON (exit 2).
3. `DATABASE_URL` must be set, and `PAYSTACK_MODE` must be exactly `test`. Live or
   unreadable configuration is refused.
4. **Loopback gate, for dry runs AND `--apply`:** `DATABASE_URL` must resolve to
   `localhost`, `127.0.0.1` or `::1` with no query or fragment. This is necessary but
   not sufficient, because a tunnel can reach any database. It is also the only way the
   sandbox CLI can target a database at all, so a hosted sandbox database is not
   reachable from this CLI.
5. The allowlist loads and passes its pin, and `--target` selects a **sandbox** entry.
6. The connected identity matches the entry (name and cluster identifier), inside the
   write transaction.

Exit codes: **0** clean dry run or registered batch; **1** typed refusal (nothing
written); **2** usage or configuration error.

**Procedure**

1. **Agree the inputs.** The four plan amounts (derived from the catalogue through ONE
   published FX version, not a rate typed into a dashboard) and the four real provider
   codes the dashboard issued.
2. **Confirm the database is an approved entry.** Confirm a reviewed sandbox entry
   exists in the committed allowlist for the target database, and that the entry's
   name and system identifier match what the owner of that non-production database
   reports, e.g. `SELECT current_database(), (SELECT system_identifier FROM pg_control_system());`
   run by that database's owner. The run itself never reads a name from the operator.
3. **Publish the FX version first** (see *FX source approval* below). It must be
   published and fresh (≤900 s from `captured_at`) when the batch runs.
4. **Create the four plans in the Paystack Dashboard** (test environment, manual; the
   adapter never mutates plans): currency **GHS**, interval **monthly** or
   **annually**, **no invoice or payment-count limit**, amount exactly the derived GHS
   figure. Record each `PLN_…` code as issued.
5. **Verify the exclusion.** If any recorded code equals the §7.1 capability-evidence
   plan, STOP.
6. **Assemble evidence**: one entry per slot with `cataloguePlan`, `interval`,
   `providerInterval`, `providerPlanId` (real code), `paymentCurrency: 'GHS'`,
   `paymentAmountMinor` (the derived integer), `paymentAmountExponent: 2`,
   `mode: 'test'`, `paymentCountCap: 'uncapped'` and an `evidenceReference`
   provenance label (a ticket or dashboard reference, never a credential).
7. **Dry run, then apply.** Run without `--apply`, inspect the printed batch, then
   re-run with `--apply`. Success reports the four epochs in matrix order, all `active`,
   pinning the same `fx_rate_version_id`, with their audit event.
8. **On ANY refusal, stop.** Nothing was written. Fix the input and rerun the whole
   batch. Never retry the same input in a loop.
9. **On a conflict** (`billing_provider_plan_unusable`, reason `conflict`) stop
   likewise. Replacing an epoch is a **separate, explicitly approved** retirement, never
   part of provisioning.
10. **Verify the four rows** (`billing_provider_plans WHERE status = 'active'`): exactly
    the four combinations, one shared `fx_rate_version_id`, test mode, GHS, the derived
    amounts and the real `PLN_…` codes.

Registration does not notify anyone, synchronize anything or confirm any payment. It
only makes the four epochs *selectable* by checkout.

### FX source approval and separation of duties (remediation of PR #150 findings H2, H3, H4)

A publication is accepted only when a recorded approval authorizes that exact rate.
Migration `0040_billing_fx_source_approvals.sql` enforces this **in the database**, and
`BillingFxRateVersionStore.publish()` relies on it.

**Who may approve and publish: database logins, not verified people.** The authorization
is a database role. An approval is recorded by a login that is a member of
`veltrixeye_fx_approver`; a publication is made by a login that is a member of
`veltrixeye_fx_publisher`. The approver and publisher recorded are the authenticated
session login (`session_user`), never a caller-supplied name. **A database login proves
which principal acted. It does not prove which human acted**, and one human holding two
logins cannot be detected. Accountability is only as strong as having one login per
named human. This repository has no per-person identity, operator token or admin role
(`DATABASE_URL` is the whole trust boundary, as for `billing:activate` and
`billing:grant`).

**Provisioning (DBA only).** `scripts/billing/fx-approval-roles.sql` creates **three**
`NOLOGIN` roles — `veltrixeye_fx_approval_owner`, `veltrixeye_fx_approver` and
`veltrixeye_fx_publisher` — **transfers ownership of every protected approval object
(and of `billing_fx_rate_versions`) to the owner role**, grants the owner role the
privileges the SECURITY DEFINER writers need, grants EXECUTE on each writer to exactly
its own role, and finally runs `billing_assert_fx_approval_ownership()`, a fail-closed
assertion that raises if any protected object is not owned by the owner role. It
creates no login and no membership. The DBA grants membership one named login at a
time, e.g. `GRANT veltrixeye_fx_approver TO <named_login>;`. Migrations do **not** run
this script. Until it is run, every approval and publication is refused (the writers
call the ownership assertion first), which is the fail-closed default. **The shared
application `DATABASE_URL` login must not be a member of either role**, and the
approver and publisher must be different logins (the database refuses a publication
whose approver equals its publisher, by function and by a CHECK constraint).

**Ownership separation (H-B).** The application login that runs migrations creates the
objects, but the DBA script moves ownership to the dedicated, `NOLOGIN`
`veltrixeye_fx_approval_owner` role. From that point the application login **owns none
of the approval objects** and holds no privilege that would let it `ALTER TRIGGER`,
`DISABLE TRIGGER`, drop a function, insert an approval or consumption, or insert an FX
version directly (public `INSERT` on `billing_fx_rate_versions` is revoked; the owner
role holds `INSERT` and the function is the only writer). `billing_fx_rate_versions` is
readable by `PUBLIC` (`SELECT` only) so the application can resolve published rates.
The owner role is `NOLOGIN`, so no session can log in as it; it exists only to own the
objects and run the SECURITY DEFINER writers. **The unavoidable trust boundary:** the
object owner and any superuser can still disable the triggers or insert directly. The
guarantee that matters — that the *application login* cannot bypass the append-only
protections or forge approval evidence — holds because the application login is neither
the owner nor a superuser, and the fail-closed ownership assertion refuses any write
when ownership is not separated.

**What the database enforces**

- **Authorized writers only.** `billing_record_fx_source_approval()` and
  `billing_publish_fx_rate_version()` are SECURITY DEFINER, with a pinned
  `search_path`. Each refuses any session whose login is not a member of its role
  (SQLSTATE `42501`). PUBLIC holds no EXECUTE on either, and no ordinary role holds
  INSERT on the approval tables. The application login owns none of the approval
  objects, holds no write privilege on the approval tables, and holds **no `INSERT`
  on `billing_fx_rate_versions`** (public `INSERT` is revoked; it holds read-only
  `SELECT` so it can resolve published rates). Each writer also calls
  `billing_assert_fx_approval_ownership()` first and refuses if the protected objects
  are not owned by the dedicated owner role.
- **Append-only approval evidence.** Approval and consumption rows refuse UPDATE,
  DELETE and TRUNCATE by trigger for **every** role, including the table owner. A
  deletion or rewrite of an approval is refused, so the audit trail cannot be altered
  afterwards. The owner role (or a superuser) could still disable the trigger; see the
  limitations below. The application login cannot — it owns neither the table nor the
  trigger and holds no `ALTER`/`DROP` privilege.
- **Exact-rate binding.** Each approval stores a SHA-256 fingerprint over the source,
  source reference, currency pair, rate value, rate scale, rounding mode, effective
  instant and capture instant. A CHECK constraint keeps the fingerprint consistent with
  its own fields. Publication recomputes the fingerprint from its own inputs and
  refuses any difference. Changing **any** bound field after approval is a refusal
  (`source_not_approved`), never a silent re-authorization. A trailing-space change to
  the reference is also refused.
- **Single use.** `billing_fx_source_approval_consumptions` has the approval id as its
  primary key, so one approval can be consumed at most once, and `fx_rate_version_id`
  is UNIQUE. The consumption is written in the same transaction as the rate version and
  its `billing.fx_rate_published` audit event.
- **Expiry.** An approval expires exactly one hour after it is recorded
  (`expires_at = approved_at + interval '1 hour'`). Expiry is evaluated against
  **actual wall-clock time** (`clock_timestamp()`), **not** the transaction-start
  timestamp (`now()`): a transaction begun before the window closes cannot publish
  after it closes. `approved_at`, `expires_at`, `published_at` and `consumed_at` are
  all recorded with `clock_timestamp()`. An expired approval is refused
  (`approval_expired`), and the refusal leaves no version, consumption or success
  audit event committed (adversarially covered by the held-transaction regression
  test).
- **Refusal reasons** (typed `BillingFxError`, nothing written): `source_not_approved`
  (no such approval, or the approval does not authorize this exact rate),
  `approval_consumed` (single use), `approval_expired`, `separation_of_duties` (the
  publisher login recorded the approval), `source_not_permitted`, and
  `billing_fx_principal_unauthorized` (SQLSTATE `42501`) for a login with no role.
- **Transactional and race-safe.** Publication locks the approval `FOR UPDATE`, checks
  expiry, consumption, fingerprint and separation of duties, then inserts the version,
  the consumption and the audit event together. The audit metadata cites the approval
  id and its fingerprint, approver and publisher principals. Two simultaneous publications of one
  approval cannot both succeed. A failed publication rolls back its version,
  consumption and audit with it, and the approval stays unconsumed.
- **Permitted sources.** `ops` and `import` only (`FX_PUBLICATION_PERMITTED_SOURCES`).
  `db` (a copy of the platform's own rows) and `config` (an environment value) are
  refused outright. This list is a code decision proposed for review.

**Limitations, stated plainly**

- The object **owner** (`veltrixeye_fx_approval_owner`, a `NOLOGIN` role) can still run
  `ALTER TABLE … DISABLE TRIGGER`, drop a function, or a superuser session can bypass
  the append-only triggers. That is the unavoidable **DBA/superuser trust boundary**.
  The protection holds against every role that does not own these objects — in
  particular against the **application login**, which after the DBA script owns none of
  them. Object ownership separation is a deployment prerequisite the DBA script
  establishes; `billing_assert_fx_approval_ownership()` (run by the writers and by the
  script) makes the absence of that separation a hard, fail-closed refusal rather than a
  silent weakness.
- There is **no operator CLI** for recording an approval or publishing a rate. The
  store methods (`BillingFxSourceApprovalStore.recordApproval`,
  `BillingFxRateVersionStore.publish`) are the only entry points, and they run only in a
  session authenticated as the approver or publisher login. **Both also verify the
  connected database's identity** against a reviewed allowlist entry on the same
  connection and transaction before any write (M-A), and refuse with no approved target
  configured. Building that operator path, and the DBA procedure for granting logins,
  are prerequisites before any real publication.
- There is no revocation. An approval is valid for at most one hour and for one
  publication.

### What Step 4 deliberately does not do

- It does not publish FX, approve a rate, create a Paystack plan, call a provider or
  retire an epoch.
- It does not confirm a payment, activate a subscription or grant execution. A
  registered epoch makes the four combinations selectable by checkout, and nothing else
  (`grantsExecution` and `paymentConfirmed` stay `false`).
- It does not write to a hosted database through this CLI. Writing to a deployed
  database remains a separate, explicitly approved change to the write-path policy.


## Live mode is configuration, not a go-live procedure (`PAYSTACK_MODE`)

Setting `PAYSTACK_MODE=live` (with a matching `sk_live_` key) does **not**
make a deployment go-live. It only selects the provider domain this build is
configured for; every other precondition of a real-money deployment is an
**operator action performed outside this repository**, and none of them is
performed by flipping the variable.

**What the mode does** (all of it configuration/composition-level; no business
code reads the environment):

- `PAYSTACK_MODE` defaults to `test` — the sandbox remains the default and
  stays fail-closed exactly as before. An absent variable is a test-mode
  deployment. A prefix mismatch (`sk_test_` in live, `sk_live_` in test) or an
  unknown mode **fails startup**; an empty key stays fail-closed/disabled in
  either mode.
- The adapter derives its key prefix, its expected webhook/transaction domain,
  its `describe()`/name (`paystack-sandbox` vs `paystack-live`) and its
  configured-domain guards from the injected mode. `BillingProvider.live`
  stays **`false` in both modes** — the registry execution gate never flips.
- Provider-plan directory resolution, checkout, provisioning,
  reconciliation, confirmation, verified-transaction and activation paths all
  receive the configured mode by injection: a live deployment never selects a
  test epoch (and vice versa), evidence records its domain, and the
  out-of-band activation CLI (`npm run billing:activate`) accepts only
  evidence from the configured domain — with no silent cross-domain fallback
  in either direction.
- Web billing UI copy renders from the server-reported mode: a live build
  never displays "Sandbox Checkout" and never calls a live payment a test
  payment; an unreadable state claims neither domain.

**What `PAYSTACK_MODE=live` does NOT do** (each item remains an operator-only
production step):

1. It does **not** publish an FX rate. Live checkout still refuses with a
   missing/stale rate until an operator publishes one (D-9).
2. It does **not** create the four live Paystack plans in the provider
   dashboard, and it does **not** register the four live provider-plan epochs
   (`mode='live'`) with their real `PLN_…` codes — see *Sandbox plan
   provisioning (Step 4)* for the analogous test-mode runbook; live epochs
   require the live plans to exist first.
3. It does **not** configure the webhook. The endpoint URL is an operator-set
   entry in the Paystack dashboard. Each delivery arrives with
   `x-paystack-signature` = HMAC-SHA512 of the raw body keyed by the account
   **secret key** — the same `PAYSTACK_SECRET_KEY` this deployment already
   holds — so there is **no separate webhook signing secret to configure**;
   the receiver only exists when a key is configured, and its signature check
   is always the authority.
4. It does **not** provision, migrate or sanitize production data. A fresh
   production database is strongly recommended so test-domain evidence,
   subscriptions and activation history are never mixed with live-domain rows
   in one deployment.
5. It does **not** activate anything, confirm anything automatically or grant
   execution: activation stays the out-of-band CLI with a named operator and
   a reason, evidence stays a receipt, and `canAccessAutomation` stays
   `false` for every plan.

Refunds, proration, dunning, automatic payment confirmation and batch
reconciliation remain **out of scope** in live mode exactly as in test mode.

## Live plan registration (`npm run billing:provision:live`)

**Live mode made the schema capable of live epochs (0035 + `PAYSTACK_MODE`);
this step supplies the operator path that actually registers them.** The four
live provider plans are created by an operator in the Paystack dashboard —
outside this repository and outside the adapter, exactly as in the sandbox
Step 4 run — so their four `PLN_…` codes are **supplied at run time** and are
never committed, defaulted or invented here. Registering an epoch makes it
*selectable by live checkout*; it confirms no payment, activates no
subscription, grants no execution and publishes no FX rate.

**The entry point** (`scripts/billing/provision-live.ts`, composed by
`packages/core/src/billing/live-plan-registration.ts`):

```bash
PAYSTACK_MODE=live PAYSTACK_LIVE_PLAN_CODES='{"pro-monthly":"PLN_…","pro-annual":"PLN_…","elite-monthly":"PLN_…","elite-annual":"PLN_…"}' \
  npm run billing:provision:live -- --fx-rate-version <uuid> --by <operator-id> \
    --reason "…" --reference "<dashboard/ticket label>" \
    --target <production-id> --confirm-target <production-id> [--dry-run] [--amount <slot>=<minor>]
```

or all four codes as `--plan <slot>=<PLN_…>` flags (supplying some flags and
some environment values is refused, so no code's provenance is ambiguous).

The four slots are the same four combinations as the sandbox run: Pro Monthly,
Pro Annual, Elite Monthly and Elite Annual (see the table in *Sandbox plan
provisioning (Step 4)*). Starter is refused.

Exit codes: **0** registered (or a clean `--dry-run`), **1** typed refusal
(nothing written), **2** usage or configuration error. Exit 2 covers: an absent or
non-`live` `PAYSTACK_MODE`; a missing or malformed code set; a missing operator argument;
a missing `--target` or `--confirm-target`; a target id that is not an approved
**production** entry; and a confirmation that does not repeat the target id.

**Production target identity policy (remediation of PR #150 finding M1)**

A live write is never accepted on the strength of a supplied database name or system
identifier. The live CLI has no flag for either. The production target is decided by
the same reviewed allowlist (`config/billing/database-identity-allowlist.json`,
pin-verified in code) that governs the sandbox, with these rules:

- **Explicit selection and confirmation.** `--target <id>` selects ONE entry whose
  `environment` is `production`. `--confirm-target <id>` must repeat that id exactly.
  Both are required for every run, dry runs included. This is the operator's typed
  confirmation of the production target.
- **Environment is typed.** A `sandbox` entry can never authorize a live write
  (`environment_mismatch`), and a `production` entry can never authorize a sandbox
  write. The sandbox rules (the loopback gate on `DATABASE_URL`) do not apply to live
  provisioning, because a production host is expected here. Identity, not locality, is
  the control.
- **Resolved before the database is read.** The order is: usage; `PAYSTACK_MODE`
  exactly `live`; the plan codes; the allowlist (pin, selected id, confirmation); then
  `DATABASE_URL`. Every refusal before the connection is a plain exit 2 with nothing
  connected or written.
- **Verified on the connection that touches data.** The service reads the FX row
  only after `current_database()` and the cluster `system_identifier` match the
  production entry on that same connection. The write path verifies again inside its
  transaction, before any INSERT. An identity that cannot be read is refused.
- **Refusal reason.** A live identity refusal is the typed
  `database_identity_refused`, and its message names which fact differs without echoing
  any value.

**State of this change.** The committed allowlist contains **no production entry**.
The live CLI therefore refuses every run, with a fully valid live configuration, until
an operator-reviewed production entry and its pin are added in a separate reviewed
change. The live success path is not exercised by the subprocess CLI tests for that
reason. The registered-batch behaviour is covered at the service level, against a
production-environment fixture on the embedded test database, which is not a
production identity and is never written to the committed file.

**What it enforces, all of it inherited from the existing Step 4 workflow**

- **Fail-closed on mode.** A run without `PAYSTACK_MODE=live` is refused before
  the database is touched (`not_live_mode`), and the service registers live
  epochs only when it was explicitly constructed `mode: 'live'`. There is no
  fallback in either direction: a live batch never falls back to `test`, and a
  test-mode build can never write a live epoch.
- **The same four-plan batch.** Exactly Pro Monthly, Pro Annual, Elite Monthly,
  Elite Annual; **Starter is refused** (it is not sellable — Step 10a), an
  unknown/partial slot set is refused, one code cannot map to two
  combinations, and the excluded GHS 2.00 capability-evidence plan is still
  refused.
- **Amounts are derived, never taken from evidence.** `half_up(catalogue USD
  minor × FX)` via the two existing authorities, under ONE operator-selected,
  already-published, fresh (≤900 s) FX version the whole batch pins. Optional
  `--amount` observations are evidence: a disagreement with the derivation is
  refused (`amount_mismatch`) instead of being stored.
- **Genuine codes only.** Provider-issued `PLN_…` shape, no placeholder or
  fixture markers, no duplicates; credential-shaped operator text (id, reason,
  label) is refused by the shared credential pattern.
- **Atomic and auditable.** The four epochs and ONE
  `billing.provider_plans_registered` audit event — naming the operator, the
  reason, the shared FX version, the pricing/catalogue versions and all four
  epochs with their amounts — commit on the same transaction. Live
  registration **requires** the operator descriptor (`audit_required`
  otherwise), so an unaudited live epoch is unrepresentable; a conflict, a
  stale rate, a rejected code or a failing audit write rolls the whole batch
  back and leaves zero rows. Live epochs are immutable like every other epoch:
  a later FX version never reprices them and retirement stays a separate,
  explicitly approved action.
- **No provider call of any kind.** No transport, no fetch, no adapter import,
  no credential and no environment read in the workflow module (silent
  registration is SQL only). The CLI reads `PAYSTACK_MODE`, the supplied codes,
  the committed allowlist and `DATABASE_URL` at its own configuration boundary.
- **Sandbox behaviour unchanged.** A `test` batch still registers without an
  audit descriptor and writes no audit event; the two domains never see each
  other's epochs or keys.

**Verify after a live run:** exactly four `active` rows with `mode = 'live'`,
one shared `fx_rate_version_id`, GHS, exponent 2, the derived amounts and the
supplied `PLN_…` codes, plus one `billing.provider_plans_registered` audit
event naming the operator. `--dry-run` performs the whole validation and writes
nothing; on any refusal, fix the input and rerun the batch — never retry a
conflicting input, upsert or auto-retire.

## Legacy free placeholder remediation (`npm run billing:remediate:legacy-free-row`)

**The production symptom this closes.** A valid live checkout reaches
`POST /api/billing/checkout` and answers **409** `pricing_lock_required`. The
account has bought nothing — it carries a *placeholder* `subscriptions` row
(`plan = 'free'`, `status = 'active'`, `provider IS NULL`,
`locked_pricing_snapshot_id IS NULL`) written by migration 0014's backfill or by
the removed eager-registration behaviour, both of which predate Model C. 0032
makes the lock immutable at creation, so that row can never become commercial:
its only possible effect is to make the first checkout fail closed. Live mode
did not cause this — going live merely exposed it on accounts that already
existed (§ *Live mode is configuration, not a go-live procedure*).

**Why deletion is the fix, and why it is entitlement-neutral.** Since Model C
the free state IS the absence of a commercial record: `getBillingState` and
every entitlement reader resolve a missing row to the same free answer
(`plan: 'free'`, `status: 'active'`, `paymentConfirmed: false`,
`FREE_ENTITLEMENTS`, `canAccessAutomation: false`). A placeholder row resolves
to the same plan, status, period, cancellation and provider facts and the same
entitlements; the only reported difference after removal is the commercial
identity, which becomes the documented `subscription.id = ''` ("nothing was
ever sold"). Removing the placeholder therefore restores the supported free
state, and the next checkout takes the normal row-less path (active epoch →
pinned FX pricing decision → snapshot + sold subscription + immutable lock,
atomically).

**The entry point** (`scripts/billing/remediate-legacy-free-row.ts`, composed by
`packages/core/src/billing/legacy-free-row-remediation.ts`):

```bash
npm run billing:remediate:legacy-free-row -- --user <email|uuid> --by <operator-id> \
  --reason "<ticket/why>" [--apply]
```

Without `--apply` this is a **read-only dry run**: the whole operation is
validated and nothing is written (`--dry-run` is accepted as the explicit form).
Exit codes: **0** dry run validated, removal recorded, or the account already has
no row (`absent` — the supported free state); **1** typed refusal (nothing was
written); **2** usage/configuration error. `DATABASE_URL` is the only
configuration: a placeholder row carries no provider domain, so no
`PAYSTACK_MODE` (and no key) is consulted, and stdout is exactly one JSON
document.

**The eligibility predicate — full, positive-match, fail-closed.** The row is
removable only if ALL of the following hold, and the identical predicate is
re-asserted in the `DELETE`'s own `WHERE` clause (a row that changed after the
check is refused, not deleted on stale terms; the whole thing is one
transaction per account):

- `plan = 'free'`, `status = 'active'`, provider-less and with every provider
  identity NULL in the binding the database itself enforces when `provider IS
  NULL` (`provider_state`, `provider_customer_id`, `provider_subscription_id`,
  `provider_subscription_code`, `provider_reference`, `provider_plan_id`) and no
  `billing_customer_id`;
- no sale facts: `catalogue_plan`, `billing_interval`, `catalogue_version` NULL
  and `locked_pricing_snapshot_id IS NULL`;
- no period or cancellation facts: `current_period_start`, `current_period_end`,
  `cancel_at`, `cancelled_at`, `cancellation_reason` NULL and
  `cancel_at_period_end = false`;
- no sync facts beyond the creation defaults: `sync_state = 'never_synced'`,
  `last_sync_source = 'none'`, `last_synced_at IS NULL`, `sync_required = false`,
  `last_event_idempotency_key IS NULL`, `state_version = 1`;
- the owning account's enforcement column still says `users.plan = 'free'`;
- **zero rows in the three tables that reference `subscriptions` `ON DELETE
  CASCADE`** — `billing_provider_events`, `billing_verified_transactions`,
  `billing_subscription_activations`. A `DELETE` could otherwise cascade
  evidence away silently: this tool refuses on ANY provider event (including a
  `processed` one the database's own retention trigger would allow to cascade),
  on any verified transaction and on any activation.

Any single failure refuses the whole operation and **names the failed
predicates**, leaving the row, its evidence and the audit log untouched; a
refusal writes no audit event at all.

**What it never does.** It never weakens, bypasses, clears or writes the pricing
lock (the 0032 trigger is a `BEFORE UPDATE` guard and this tool never issues an
`UPDATE`); it never upgrades the row in place; it never touches `users.plan`,
epochs, FX, customers or entitlements; it never deletes a sold row or evidence;
it never runs automatically; and it has no HTTP surface, no admin role and no
job — the database connection is the whole trust boundary, exactly like
`billing:activate` and `billing:provision:live`.

**Audited, transactionally.** Each removal writes exactly one
`billing.legacy_free_row_removed` audit event naming the operator, the reason and
a snapshot of the removed row's facts (id, plan, status, provider/catalogue/
interval/lock nulls, timestamps) plus the verified zero-count cascade guard — on
the SAME client, inside the SAME transaction as the `DELETE`. There is no
unattributed removal: if the audit write fails, the row survives.

**Verify after a run:** the account has **no** `subscriptions` row; one
`billing.legacy_free_row_removed` audit event names the operator and the removed
subscription id; `users.plan` and the account's `billing_customers` row are
unchanged; and the next live checkout initializes against the active live epoch
and writes the locked commercial row. Re-running on an already remediated
account reports `absent` and writes nothing.

## FX evidence validation (`npm run billing:fx:validate`)

`npm run billing:fx:validate -- --dry-run` is a **dry-run-only** validator for a
candidate USD→GHS rate and its evidence. It is a thin wrapper over
`validateFxRateCandidate` (`packages/core/src/billing/fx-validation.ts`), which
delegates currency, provenance vocabulary, precision, timestamp ordering and the
15-minute freshness bound to the existing FX authority
(`packages/core/src/billing/fx-rate-versions.ts`, `BILLING_FX_POLICY`) — it is
not a competing source of truth, and it holds no publication path.

A candidate must supply, explicitly: the exact decimal rate (a string, converted
to the authority's scaled-integer form with no float), the claimed authoritative
source, the provenance channel (`db|ops|import|config`), a provenance/reference,
the base/quote currencies (USD→GHS), timezone-bearing capture and effective
timestamps, the operator, and a reason. Missing, blank, malformed, stale
(older than 900 s at the evaluation instant, `--as-of`), future-dated,
not-yet-effective or back-dated evidence fails closed with a named issue.
Publication or approval flags (`--publish`, `--approve`, `--apply`, …) are
refused, not ignored, and a run without `--dry-run` is refused: there is no
write mode.

**The decision is always `need_source`.** No authoritative FX source has been
approved in code or policy, so even a fully consistent candidate stays at
`need_source` until an operator approval decision is taken and recorded outside
this tool. A validated result means only "internally consistent evidence" —
never approval, never publication. The historical 11.58 GHS/USD rate is not an
approved current rate and is not used or defaulted anywhere in this tool.

A dry run opens no database connection, calls no external service, reads no
environment or setting, and writes nothing (the CLI imports no pool; this is
pinned by source tests). Two limitations are printed on every run: a dry run
cannot detect a conflict with an already-published version effective at the
same instant (the durable authority's resolver must re-check ambiguity before
any separately approved publication), and the provenance/reference is checked
for presence and shape only — its truth is established by the approval
decision, not by this validator.

Exit codes: **0** the supplied evidence validates (decision still
`need_source`); **1** validation refusal (nothing was written, because nothing
is ever written); **2** usage error, including a run without `--dry-run`.

## FX source observations (read-only monitoring, migration `0038_billing_fx_source_observations.sql`)

The FT pipeline above answers "is this candidate rate usable, and what would
publishing it mean?". It deliberately does **not** answer "what has an approved
publisher actually published lately?", because that requires reading an external
source — and nothing in the pricing path may do that.

This feature answers exactly that question, and nothing more:

```bash
# one live, read-only read of the approved publisher (writes nothing at all)
npm run billing:fx:source:probe -- --dry-run

# the same check inside the API, called by a scheduler (one shared secret)
curl -X POST https://<api-host>/api/internal/billing/fx/source-check \
  -H "x-veltrixeye-worker-token: $FX_SOURCE_WORKER_TOKEN"
```

**The observation is never the rate.** An observation is recorded in its own
append-only table, `billing_fx_source_observations`, which has **no foreign key**
to `billing_fx_rate_versions` in either direction. An observation cannot price a
payment, cannot alter the rate in force, and cannot reprice anything already
sold. Publishing an authoritative rate version stays the separate,
operator-approved operation it already is (`billing:fx:validate` keeps every
candidate at `need_source`), and every check result this feature returns carries
`decision: 'need_source'`, `published: false` and `approved: false`.

### The approved publisher is a constant, not a setting

Exactly one publisher is recognised: the Bank of Ghana's published daily
interbank FX rates page, pinned as a literal in `@veltrixeye/contracts`
(`FX_SOURCE_BANK_OF_GHANA_URL`) and as a database `CHECK` on `source_url`. There
is no base-URL setting, no host parameter and no environment variable for it, so
no deployment can point the observation layer at a different host. Third-party
mirrors and aggregators that re-publish Bank of Ghana figures are **not** this
source; using one would be a separate source-approval decision.

The reader (`@veltrixeye/provider-bank-of-ghana`) is READ-ONLY and deliberately
narrow: one host, one URL, `GET`, exactly ONE attempt with no retry, no request
body and no credential, redirects **refused** (a 3xx is a reported failure, not a
followed document), and only a `200 text/html` response smaller than 512 KiB is
considered. The published page is never stored: what is recorded is a SHA-256 of
the bytes read plus the raw digits of the published row.

### What is recorded, and how it is deduplicated

Each observation records the publisher, the pair (pinned USD→GHS), the
publisher's own date, the buying/selling/mid figures as **exact scaled integers**
at one shared scale with the published decimals kept verbatim alongside them, the
source URL, the content and row digests, the retrieval instant and a short
retrieval label. Rows are append-only: `UPDATE` and `DELETE` are refused by
trigger (SQLSTATE `27000`), so an observation can never be edited, re-dated or
removed.

Deduplication is by **content**, not by when we looked: the observation key is a
SHA-256 over (publisher, pair, publication date, the three figures, the scale),
unique per source. A scheduler that runs far more often than the publisher
publishes therefore inserts nothing, while a **corrected republication** of the
same date with different figures is a genuinely new row and is preserved.

Incoherent or unrecognised pages are refused rather than interpreted: no single
`USDGHS` row, two of them, a wrong cell count, a contradictory currency label,
empty cells, a non-decimal figure, buying > mid, mid > selling, an unparseable
publication date, a date after the retrieval instant, or an over-precise figure
all produce a named issue and **no observation**.

### Staleness, and the pricing bound this source cannot satisfy

Every check reports staleness relative to the publisher's own cadence rather than
to a preference: `never` (nothing observed yet — the truthful state before the
first successful check), `fresh`, `warning` (≥ 2 days past the published date) and
`stale` (≥ 4 days, covering a weekend plus a holiday). A failed or unrecognised
retrieval writes **nothing** and is reported — a broken source must never look
like an unchanged one — and the check also reports whether the mid rate **changed**
since the previous observation, as an exact decimal difference (no float).

**The pricing policy's freshness bound (900 s) cannot be satisfied by a
business-daily publisher.** The report derives this rather than hardcoding it
(`pricingPolicySatisfiable`, with the reason printed on every run), so nobody can
mistake a daily bulletin for a rate that is fresh enough to price a payment.
Reconciling that gap — if it is ever reconcilable — is an approved policy change
and is not attempted here.

### Scheduling, and what an operator must still do

There are two invocation paths, exactly as for the other scheduled workers, and
an unconditional PostgreSQL advisory lock (`FX_SOURCE_ADVISORY_LOCK_KEY`,
`875421010`) means they are safe together. That key is used **only** by this
worker: advisory-lock keys live in one database-wide namespace, so it is kept
distinct from the scanner (`875421009`) and the scheduled candle-ingestion warm
cycle (`875421011`). It previously collided with the warm cycle's key, which made
each subsystem silently exclude the other — an FX check in flight caused
`scheduled ingestion: warm-cycle lock is already held; skipping cycle` and vice
versa. The key assignment is now pinned by a regression test:

* an in-process ticker while the instance is awake —
  `FX_SOURCE_CHECK_ENABLED=true` (default `false`), every
  `FX_SOURCE_CHECK_INTERVAL_MS` (default 6 h);
* a token-protected internal route for an external scheduler —
  `POST /api/internal/billing/fx/source-check` with
  `x-veltrixeye-worker-token: $FX_SOURCE_WORKER_TOKEN`. **Empty token ⇒ the route
  does not exist (404)**, so an unconfigured deployment exposes no surface that
  can cause an outbound read.

An overlap does **not** fetch at all (two concurrent checks would spend the
publisher's goodwill for no new information), and `GET /api/health` reports
`workers.fxSource` without a credential, so an operator can tell a working
scheduler from a green cron run that is actually being refused.

**Not done by this change, and required before the schedule is enabled in
production:** the publisher's page shape has not been verified live from the
build environment. Run `npm run billing:fx:source:probe -- --dry-run` (or the
internal route) from an environment with egress to `www.bog.gov.gh`, confirm the
reported `publishedOn`/figures, and only then set `FX_SOURCE_CHECK_ENABLED=true`
and/or create the Render Cron Job. Enabling a schedule that cannot parse the page
would be recorded as a typed `unparseable` failure on every run — visible, but
useless.

### What this feature never does

It never publishes or approves a rate; never bypasses the `need_source` approval
boundary; never prices a payment; never modifies a price, a Paystack plan, a
pricing epoch or the catalogue; never stores the publisher's page; never sends a
credential; and never claims a publisher's figure is *correct* — a digest proves
what was read and when, not that the number is right. Corroborating a published
figure remains an operator decision, taken outside this tooling.
