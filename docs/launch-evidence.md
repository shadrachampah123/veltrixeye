# Commercial Launch Evidence Gate

**Status: NOT SATISFIED — VeltrixEye is not commercially ready. Do not treat any unchecked row below as passed.**

This document is the evidence gate for declaring VeltrixEye commercially ready. It
contains no authorization to launch, no legal approval, no provider configuration
and no production access. It is a checklist with an evidence column: a row may
only flip from `OPEN` to `EVIDENCED` when the named artifact exists and is
recorded. "Done in code" never satisfies an external row. Nothing here
authorizes a production operation of any kind; every production step is the
owner's to run or explicitly authorize.

Baseline recorded 2026-12-09 (this reconciliation): `main` =
`21e1c7efede861aea03742c2f48236e1c0f0714e` — the PR #189 merge (PRs #187,
#188, #189 all merged 2026-12-08/09; see [milestones.md](./milestones.md)
"Production release reconciliation — 2026-12-09"). CI on `main` after #189
(run `48415354594`, node 22 / embedded PostgreSQL): **test** job
`success`, **e2e (real-process journey)** job `success`, `report test failure`
skipped (not needed). Vercel status context `success` ("Deployment has
completed") on all three merge commits (`6cf687c` #187, `a26a440` #188,
`21e1c7e` #189) — platform-reported web deployment evidence only; **Render is
not verifiable from this repository** (it reports nothing to GitHub), so the
API deployment state remains **unverified**. Production is **BLOCKED /
unverified** since the 2026-11-14 Neon exhaustion alert. No production probe
has been authorized or run.

**Deployment-evidence honesty note (2026-12-09):** this file previously
carried a single "CI success" line as deployment evidence. That was
incomplete. CI proves the code builds/tests/passes on ubuntu-24.04; Vercel
proves the web deployment; **neither proves the Render API deployed the
release SHA nor that production is healthy.** Render verification and the
production probes remain owner gates (C2–C7). Nothing in this reconciliation
was run against production.

How to use: the owner (with Arena's assistance where marked **[Arena]**)
collects artifacts; each is filed as a link or quoted output next to its row;
the final verdict row is answered only when every gate is evidenced.

## A. Legal and consent

| # | Gate | Class | Status |
| --- | --- | --- | --- |
| A1 | Terms of Use counsel-approved; `LEGAL_DOCUMENT_VERSIONS.terms` promoted from `DRAFT-2026-12-07.1`; DRAFT banners removed | [Legal] → [Arena] | OPEN |
| A2 | Privacy Notice counsel-approved; banners removed | [Legal] → [Arena] | OPEN |
| A3 | Risk-disclosure and marketing copy reviewed (no financial-advice / guaranteed returns) | [Legal] | OPEN |
| A4 | Governing law, operator legal entity, liability positions recorded | [Legal] | OPEN |
| A5 | Public sub-processor list published (Render, Vercel, Neon, Paystack, Resend, Twelve Data, Cloudflare R2) | [Legal] | OPEN |
| A6 | Legacy (pre-0043) account re-consent shipped, or counsel-approved exception recorded | [Legal] → [Arena] | OPEN |
| A7 | Account data export / deletion: implemented and tested, or counsel-approved manual SOP in force ([data-request-fulfillment.md](./data-request-fulfillment.md)) | [Legal] → [Arena] | OPEN |

## B. Billing

| # | Gate | Class | Status |
| --- | --- | --- | --- |
| B1 | Paystack business verification complete; settlement/KYC account on file | [Provider] | OPEN |
| B2 | Live plans created (Pro/Elite × monthly/annual) with owner-recorded plan codes | [Provider] | OPEN |
| B3 | Live API keys + live webhook secret set (production env); dashboard webhook endpoint registered and failing-ping tested | [Provider] | OPEN |
| B4 | Recorded go-live decision authorizing `PAYSTACK_MODE=live` (configuration ≠ go-live) | [Approval] | OPEN |
| B5 | One live end-to-end transaction traced: checkout → webhook → verify → activate → entitlement → cancel → receipt, **zero manual DB edits** | [Approval]+[Provider] | OPEN |
| B6 | Cancellation / expiry / Verified Payment Records verified in live mode | [Approval]+[Provider] | OPEN |
| B7 | No copy anywhere promises invoices, refunds, proration, dunning or plan changes (site-wide grep evidence) | [Arena] | OPEN |
| B8 | Batch B surfaces verified on production build after cutover | [Approval] | OPEN |

## C. Infrastructure and database

| # | Gate | Class | Status |
| --- | --- | --- | --- |
| C1 | Neon month-to-date usage numerically within allowance (CU-hours, transfer, storage) **or** Launch upgrade evidenced | [Provider] | OPEN |
| C2 | `GET /api/health` → 200 with fresh worker timestamps | [Approval] | OPEN |
| C3 | `GET /api/health/ready` → 200, `applied == expected == 43`, `pending == []`, `checksumsMatch == true` | [Approval] | OPEN |
| C4 | Render live deployment SHA == release SHA; rollback target identified and verified | [Provider] | OPEN |
| C5 | Vercel production SHA == release SHA; domains/TLS verified; `API_INTERNAL_BASE` correct; env scoping verified | [Provider] | OPEN |
| C6 | `DATABASE_SSL_MODE=verify-full` (or owner-approved, documented exception) | [Approval] → [Arena] | OPEN |
| C7 | Production `schema_migrations` shows 43 applied rows; checksums match the release commit | [Approval] | OPEN |
| C8 | Render plan decision recorded in writing (Starter $7 recommended; or explicit Free-risk acceptance) | [Approval] | OPEN |

## D. Backups and disaster recovery

| # | Gate | Class | Status |
| --- | --- | --- | --- |
| D1 | 7+ consecutive green scheduled backup runs observed (GitHub `schedule:` or owner-activated external scheduler) | [Provider]/[Approval] | OPEN |
| D2 | Production restore drill performed (prefer the newest R2 archive into a throwaway Neon branch; measure; record timings) | [Provider]+[Approval] | OPEN |
| D3 | RTO measured and ≤ the owner-stated target; RPO ratified (24 h is *proposed, unratified*) | [Approval] | OPEN |
| D4 | Runbook contains real restore timings and steps; a second person can follow them | [Arena] | OPEN |
| D5 | Backup-freshness alert proven delivered end-to-end (test fire), with the #185 grace/delivery semantics in force | [Provider] | OPEN — partially informed 2026-12-09: the controlled test fire (owner) proves the **delivery machinery** (API path, F2a), but it exercised a `website` check with the pre-#188 severity defect, not the `backup_*` checks; the end-to-end `backup_schedule` fire with correct severity is **not yet observed**. Do not flip without a post-#188 fire on the backup path or equivalent end-to-end evidence |

## E. Security

| # | Gate | Class | Status |
| --- | --- | --- | --- |
| E1 | `CLIENT_IP_SIGNING_SECRET` set on Render and Vercel (Vercel: Sensitive, Production-only); signed forwarding confirmed in logs; rate-limit buckets no longer shared (or documented owner exception) | [Provider]/[Approval] | OPEN |
| E2 | Sessions verified on production (httpOnly, Secure, SameSite; privilege-change rotation) | [Arena] | OPEN |
| E3 | Zero critical/high dependency findings at the release SHA; `npm audit` = 0 | [Arena] | EVIDENCED 2026-12-09 — `npm audit` → 0 vulnerabilities; `npm audit --omit=dev` → 0 vulnerabilities at this reconciliation's audited tree (`21e1c7e` + docs-only changes). Re-run at the release SHA after any code merge |
| E4 | Production security headers observed (CSP, HSTS, X-Content-Type-Options, Referrer-Policy…) | [Arena] | OPEN |
| E5 | Data-export/deletion capability or approved manual SOP live (see A7) | [Legal]→[Arena] | OPEN |

## F. Monitoring and operations

| # | Gate | Class | Status |
| --- | --- | --- | --- |
| F1 | Post-#185 probes green on `main`; the 2026-12-08 red resolved and explained in `milestones.md` | [Approval] | EVIDENCED 2026-12-09 — Monitoring runs `48226741683` (2026-12-09T04:12Z, `6cf687c`, schedule, success), `48367590954` (2026-12-09T17:55Z, `a26a440`, schedule, success) and `48188791669` (2026-12-08T23:39Z, workflow_dispatch) are green on `main`; the 2026-12-08 #9 red and its #185 fix are explained in [notifications-and-monitoring.md §19](./notifications-and-monitoring.md#19-checkpoint--2026-12-08-monitoring-9-backup_schedule-false-alarm). Note: `e2e` is now a CI job, but row F1 does **not** claim that scheduled monitoring reliability is proven — no post-#189 scheduled run had been observed at the time of writing; see §8.1 of [notifications-and-monitoring.md](./notifications-and-monitoring.md) |
| F2a | Alert delivery proven end-to-end via the **API-endpoint path** — API reports → worker → Resend HTTPS → named recipient inbox. Evidence (owner-supplied, 2026-12-09, controlled test fire): FIRE of a failing `website` check, `severity: critical` → API answered `deliveries=1`; the owner's delivery records show Resend accepted the job (HTTP 200) and the **email was received** in the named admin mailbox — rendering `[INFO][DOWN]`, which pinned the pre-#188 stale-severity defect. **Transport and delivery evidenced on the API path only.** | [Provider] | EVIDENCED 2026-12-09 (owner) |
| F2b | Direct-fallback delivery path (GitHub Actions prober → provider sends when the API report cannot be delivered) proven delivered to named recipients | [Provider] | OPEN — never exercised, incl. 2026-12-09 |
| F2c | Acknowledgment loop named and proven (who acknowledges an alert, how, and within what SLA) | [Approval] | OPEN |
| F3 | Independent dead-man's switch active for Monitoring itself (e.g. healthchecks.io “Cron”, grace ≈ 4 h after 02:00 tick) and test-fired | [Approval]+[Provider] | OPEN |
| F4 | `veltrixeye.com` Resend sender verified (SPF/DKIM/DMARC pass); test mail received by the support mailbox | [Provider] | OPEN |
| F5 | `support@veltrixeye.com` provisioned, auto-reply set, human responder named, first-response SLA published ([support-and-operations.md](./support-and-operations.md)) | [Provider]/[Approval] | OPEN |
| F6 | Support SOP adopted; ≤ 1 rehearsed "paid but no access" activation drill completed (sandbox) | [Arena]+[Approval] | OPEN |

## G. Market data licensing

| # | Gate | Class | Status |
| --- | --- | --- | --- |
| G1 | Twelve Data **Business (Venture+)** (or qualifying) commercial-display licence evidenced in writing; Individual-tier prohibition acknowledged | [Legal]/Owner | OPEN |
| G2 | Exchange coverage matches UI claims; SPX500 absent; no ability to export/redistribute raw data | [Legal]/Owner | OPEN |
| G3 | UI data-delay wording matches the licensed entitlement (verified on the live site) | [Legal]+[Arena] | OPEN |
| G4 | Next provider-licence review (2027-09-13) calendared | [Approval] | OPEN |

## H. Process

| # | Gate | Class | Status |
| --- | --- | --- | --- |
| H1 | One focused Batch C PR merged by the owner or a non-author; CI green on the merge commit | [Approval] | EVIDENCED 2026-12-08 — PR #186 (Batch C, commercial-readiness documentation reconciliation) merged 2026-12-08T15:47:10Z, merge commit `ef2dbd6`; CI run `48097824971` on that commit `success` (`test` + `e2e` green); monitoring probe `48142253798` (schedule) and `48140197591` (dispatch) also success |
| H2 | This file’s rows all EVIDENCED with links; `docs/milestones.md` carries the final release record | [Arena] | OPEN |
| H3 | A dated, explicit **owner launch authorization** recorded here or in `milestones.md` | [Approval] | OPEN |
| H4 | Post-launch watch named: 72 h heightened monitoring + rollback owner | [Approval] | OPEN |

## Owner-run verification commands (read-only)

```bash
# API liveness and readiness (record full JSON output)
curl -sS https://<api-host>/api/health
curl -sS -i https://<api-host>/api/health/ready

# Schema status (costs a few KB of Neon transfer; skip if constrained)
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
  -c "SELECT count(*) AS applied, max(version) AS latest FROM schema_migrations;"

# Backup freshness and last success (returns run metadata, not data)
gh run list -R shadrachampah123/veltrixeye --workflow neon-r2-backup.yml --limit 3

# Monitoring health post-#185
gh run list -R shadrachampah123/veltrixeye --workflow monitoring.yml --limit 3
```

Arena cannot run these against production (not authorized; environment blocked);
the owner runs them, or grants a bounded written authorization first. Outputs go
into this file next to their gate.

## Verdict

**NOT COMMERCIALLY READY.** As of the 2026-12-09 reconciliation, every gate
remains OPEN **except** the rows explicitly marked `EVIDENCED` above (F1,
F2a, E3, H1) plus the delivery-machinery note on D5 — and those evidenced rows
**do not** transfer to the launch verdict: A (legal), B (Paystack live),
C2–C8 (production verification), D (restores), E1/E2/E4/E5, F2b/F2c/F3–F6,
G (Twelve Data licensing) and H2–H4 are all still OPEN. Legal, Paystack
live-mode, Twelve Data licensing, production restore-drill and owner-approval
gates were **not** touched by this reconciliation and remain blocked on the
owner and external parties.

When — and only when — every gate above is EVIDENCED with a linked
artifact, replace this section with the dated owner launch authorization and
the H2 release record. Until then, any statement that VeltrixEye is
"ready", "launched" or "production-grade" is unsupported.
