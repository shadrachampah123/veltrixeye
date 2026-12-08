# Support and operations (VeltrixEye)

**Status: DRAFT FOR OWNER ADOPTION — 2026-12-08.** This is an operating procedure,
not an approved service promise. Nothing here is counsel-approved, staffed,
measured or authorized until the owner (1) verifies the mail path end to end,
(2) names the responder and the SLA, and (3) adopts this document. Until then,
`support@veltrixeye.com` is an address the product displays, with no evidence
anyone reads it. **Do not publish any of these texts to customers** until the
owner confirms the underlying capability exists.

Single contact channel (this is deliberate — do not add channels ad hoc):
**`support@veltrixeye.com`** (see `apps/web/lib/brand.ts`). Response-time
promises must never appear anywhere until the owner ratifies the SLA below.

## 1. Readiness prerequisites (owner actions; nothing here is done)

| # | Item | Verification | Class |
| --- | --- | --- | --- |
| R1 | Resend domain verification for `veltrixeye.com` (SPF, DKIM, DMARC alignment) | `gh`-visible? No — Resend dashboard; test mail received | [Provider] |
| R2 | Mailbox provisioned and read by a named human (or forwarding to one) | owner sign-off | [Provider] |
| R3 | Auto-reply configured (template T1) with no response-time promise unless the SLA is ratified | send test, receive auto-reply | [Provider] |
| R4 | Monitoring alerting verified end to end (Stage-2 checklist / [launch-evidence.md](./launch-evidence.md) F2) so customer e-mails about outages correlate with something | owner test fire | [Provider] |
| R5 | SLA ratified in writing (proposal: **first human response ≤ 1 business day**; P0 security/access issues ≤ 4 business hours) | owner record | [Approval] |
| R6 | Triage labels/folders defined (billing, access, bug, legal, security, outage) | owner/responder | [Approval] |
| R7 | Weekly mailbox review while volume is low; weekly review of this SLA | responder | [Approval] |
| R8 | Escalation owner named for each category in §3 | this document updated | [Approval] |

## 2. What support can and cannot do

Support **can**: explain plan/limits; guide self-service cancellation; confirm a
payment was received and activate it **only via the operator authority**
(`npm run billing:activate`, owner-run, after verifying payment evidence);
log bugs with reproduction steps; acknowledge data requests (route per
[data-request-fulfillment.md](./data-request-fulfillment.md)); acknowledge
security reports and escalate immediately.

Support **cannot** (never, under any request): approve refunds or goodwill
payments; change plans, prices or payment methods; issue receipts or invoices
(not implemented); grant entitlements or admin/flags directly; edit billing
state in the database by hand; state legal positions; promise features, dates
or SLAs not ratified; confirm account existence to a third party; reset a
password without the standard reset flow.

## 3. Escalation matrix

| Incoming | First response | Escalates to | SLA proposal |
| --- | --- | --- | --- |
| "I paid, no access yet" | T6 explainer + collect details | Owner (activation CLI) | ≤ 1 business day |
| Cancellation request | Guide to Settings → cancel (self-service, non-immediate) | Owner only if self-service fails | ≤ 1 business day |
| Refund demand | T4 (non-refund explanation) | Owner if customer insists | ≤ 1 business day |
| Data export/deletion request | T2 acknowledgment; file per SOP | Owner + counsel (see SOP) | ack ≤ 2 business days |
| Outage/degradation report | T5 holding reply | Owner; check `/api/health` (owner-run) | ack ≤ 4 business hours |
| Security/vulnerability report | T2-style ack, no detail in reply | Owner + counsel **immediately** | ≤ 4 business hours |
| Legal threat / law enforcement | T6-neutral holding reply, **no substance** | Owner + counsel **immediately** | ≤ 4 business hours |
| Billing dispute / chargeback | Log; refer to Paystack receipts/records | Owner | ≤ 1 business day |
| Bug reports | T2 ack + repro template | Owner (issue tracker of choice) | ≤ 2 business days |

## 4. Procedure A — "I paid but have no access" (end to end)

This is the highest-frequency paid-launch failure mode while activation remains
out-of-band. Every support agent must be able to run it.

1. **Collect:** account email (exactly as registered); payment date; GHS amount
   and currency shown at checkout; Paystack reference (from the customer's
   Paystack receipt/bank SMS); interval (monthly/annual); plan (Pro/Elite).
2. **Verify payment actually happened:** the operator checks
   `billing_verified_transactions` (read-only) **or** asks Paystack (dashboard)
   with the reference. Never trust the customer's word alone; never activate
   without verified evidence.
3. **If evidence exists and activation is pending:** the **owner** runs
   `npm run billing:activate -- --user <email>` (exact CLI shape per
   `docs/billing.md`; the command is the only payment-confirmation authority).
   The derived paid-through period is written once by the activation itself;
   nothing else is touched.
4. **If no evidence exists:** explain T6; nothing is activated; invite the
   customer to complete checkout from Settings. If they did pay but the webhook
   was missed, reconcile per the billing runbook (`docs/billing.md` →
   webhook/verify recovery) — **owner action, never support by hand**.
5. **Confirm:** the customer reloads `/settings`; Billing Overview must show the
   activated plan; entitlement-gated screens respond. If it does not, escalate
   to the owner with the evidence.
6. **Record:** ticket references the account email, reference, activation time,
   and who activated it.

**Rehearsal (owner; sandbox):** create a sandbox charge → run activation →
verify `/settings` reflects the plan → record the result in
`docs/milestones.md`. A paid launch should not happen before this drill has
passed once.

## 5. Procedure B — cancellation requests

1. Direct the customer to **Settings → Subscription → Cancel**. Cancellation is
   **non-immediate**: renewals stop; the paid period runs to its end; no
   refund for unused time; Verified Payment Records remain available.
2. If the customer cannot self-serve (broken UI, confusion), treat as a support
   incident: collect details, escalate to owner. The operator cancels via the
   same authority path — never by database edit.
3. Always send T3 after the customer confirms cancellation worked.

## 6. Procedure C — refunds and goodwill

VeltrixEye does not refund unused paid time (see in-product billing terms).
Support **never** approves one. Template T4 states the policy; a customer
disputing it is escalated to the owner **as a decision, not as a request
support can meet**. Any goodwill gesture beyond policy is an owner decision
made out of band and communicated by the owner — support relays, never grants.

## 7. Procedure D — outage / degraded service

1. Customer reports trouble → reply T5 (holding, no root-cause guesses).
2. Owner (or responder with owner authorization) checks
   `GET /api/health` and `GET /api/health/ready` — **this is an owner-run step;
   Arena has no production access**. A red Monitoring run is **not** proof of
   outage (see `docs/runbook.md` §11, the 2026-12-08 case study: a red prober
   with unconfigured delivery meant "nobody told you", not "the site is down").
3. If confirmed degraded: acknowledge the incident, give an honest ETA only if
   known, and keep the mailbox thread updated; no status page exists yet —
   say so rather than inventing one.
4. After recovery: short summary to affected customers who wrote in (what
   happened, what it affected, when it ended). No blame, no speculation.

## 8. Procedure E — security and legal reports

Acknowledge within 4 business hours with template acknowledgment (no details).
**Immediately** loop the owner; legal threats or law-enforcement contact go to
owner + counsel the same hour. Never confirm/deny account existence. Never
discuss other customers. Preserve the original message; do not edit or delete.

## 9. Response templates (starting points; owner ratifies before use)

**T1 — auto-reply:** "Thanks — we've received your message to support@veltrixeye.com. We read everything; if you don't hear back, check your spam folder. VeltrixEye is an analysis tool and does not provide financial advice." *(add response-time promise only after R5 is ratified.)*

**T2 — acknowledgment:** "Received — ticket <ref>. We'll come back with next steps. To help us, include your account email, what you expected, what happened, and (for payment issues) your Paystack receipt/reference."

**T3 — cancellation confirmed:** "Your subscription is set to cancel: renewals stop, your current paid period runs to <date>, and you keep full access until then. No refund is issued for unused time. You can still see your Verified Payment Records in Settings."

**T4 — refund request:** "Our billing terms — shown at checkout and on the Pricing page — provide no refund for unused time, including after you cancel. Cancelling stops future renewals; the period you paid for runs its full term. If there's still an issue beyond the policy, say so and I'll refer it to the owner."

**T5 — outage holding reply:** "You're right that something is wrong, and we're looking into it now. We'll update you on this thread as soon as we know more. We don't have an ETA to promise yet — anything else you noticed (what you were doing, approximate time) helps."

**T6 — activation explainer:** "Payment is confirmed by the operator out of band (VeltrixEye can't activate plans from the support mailbox). Send me your account email and your Paystack receipt/reference; once I confirm the payment with the operator, activation is applied out of band and your limits change within" + [OWNER: insert ratified timeframe] + "."

**T7 — legal hold:** "Understood. I've forwarded this to the appropriate person and will confirm when I've heard back. I can't comment on the substance at this stage."

## 10. Metrics (once adopted)

Weekly: volume by category; median first-response time; activation-request
turnaround; reopened tickets; any customer who cancelled because activation
took too long. Review monthly; tighten the SLA only with evidence.

## 11. What this document does not provide

Legal advice (counsel approves customer-facing wording), a status page, a
ticketing system, a call centre, on-call coverage, or any authority for support
to change billing. If a case fits none of the sections above, escalate to the
owner rather than improvise.
