# Days 1–2 Engineering Pass — Deliverable

**Repository:** `shadrachampah123/veltrixeye`
**Branch:** `arena/563f594b-veltrixeye`
**Starting SHA:** `c4feaf959e5656ca9e8084409d593e520e850111` (`main`, PR #161 merge)
**Ending SHA:** `a349cda120b304a29135c5631d6c82af3fbf3d34`
**Date:** 2026-12-02

## Status in one paragraph

Four bounded defect fixes with regression tests (29 new tests, each verified to
fail with its fix reverted), one roadmap checkpoint, and the documented closure
of two superseded draft PRs — all carried in **PR #162**, CI-green, marked
**ready for review, not merged**. Nothing deployed; no production operation;
automation OFF; paper-only; no billing/FX/DBA action. Independent review is
Arena's to perform; merge is gated on it.

## Commits (5, on top of `c4feaf9`)

| SHA | Type | Subject |
| --- | --- | --- |
| `87ce813` | fix(web) | strategy editor treats HTTP errors as load failures, not vocabulary data |
| `e39f879` | fix(web) | dashboard optional reads settle independently — Free accounts keep the billing panel |
| `3d859e6` | perf(core) | drop the dead pre-fetch cursor read in `scanPairCore` |
| `f00ad82` | fix(scanner) | long role timeframes (`1d/3d/1w/1M`) usable — month normalization, retention-clamped window, two-period staleness rule |
| `a349cda` | docs | roadmap checkpoint for the Days 1–2 pass |

Diff: **16 files, +1,028 / −80**; `git diff --check` clean; no secrets, no
generated files, no unrelated edits (verified by full read of the diff).

## Defects fixed

1. **Strategy editor parsed HTTP errors as vocabulary** (`apps/web`). Raw
   `fetch().then(r => r.json())` never checked `res.ok`; a 401/5xx resolved the
   error body as `meta` → `TypeError` on first render, blank page, and the
   "Failed to load strategy vocabulary." state was unreachable. Now routed
   through the shared API client (`ApiError` on non-2xx) via new
   `lib/strategy-form-data.ts`.
2. **Free-account dashboard lost its billing panel** (`apps/web`).
   `Promise.all` over the optional reads: `GET /api/scanner/health` is 403 for
   every Free account (pinned by `apps/api/test/scanner.test.ts:207`), which
   discarded the successful billing read; both panels showed perpetual
   "Loading…". Reads now settle independently; widgets render settled states
   ("Requires Pro or Elite" / "Status unavailable" / billing-unavailable).
3. **Dead cursor read in `scanPairCore`** (`packages/core`). The cursor was
   read before the candles were fetched and the result discarded, then re-read
   after the anchor was known. One wasted query per strategy × instrument pair
   per sweep. Removed.
4. **Long role timeframes were unusable** (`packages/contracts` + `packages/core`):
   - (a) `normalizeTimeframe('1M')` returned `'1m'` (parser reads `M` as
     minutes) → a monthly `htf_bias` was silently scanned on **1-minute**
     candles. Canonical values are now matched exactly before the parser.
   - (b) Fixed 500-candle role window = 3500 d for `1w` / 15000 d for `1M`,
     past the 1825-day retention window → ingestion refused every range; every
     pair failed every sweep. `scannerRoleWindowCandles(tf)` clamps to
     retention (260 weekly / 60 monthly); ≤ 3d unchanged.
   - (c) `STALE_THRESHOLDS_MS` for `1d` 36 h / `3d` 4 d / `1w` 8 d / `1M` 35 d
     were below two periods while age is measured from the candle **open**,
     so a just-closed daily bar was stale for half of every day. Now 48 h /
     6 d / 14 d / 60 d (≥ 2 × period, same rule the intraday table follows).
     Also governs paper-quote freshness (`paper-market.ts`, same semantics).
     Intraday values untouched.

## PR hygiene

| PR | Action | Reason | Unique work preserved? |
| --- | --- | --- | --- |
| #150 | **Closed** (comment posted) | Superseded by merged #151 (pinned identity allowlist + migration 0040); `CONFLICTING` | Yes — branch `arena/b14ddeba-veltrixeye` exists |
| #104 | **Closed** (comment posted) | Superseded by merged #144 (remediates its review, rebuilt on main); `CONFLICTING`; own description said "not approved for merge" | Yes — branch `arena/33fb2786-veltrixeye` exists |

Open PRs now: **#162 only**.

## Verification record

| Gate | Baseline `c4feaf9` | Head `a349cda` (local) | Head `a349cda` (CI, run 46904393442) |
| --- | --- | --- | --- |
| `npm run typecheck` (8 projects) | exit 0 | exit 0 | ✅ success |
| `npm run lint` | exit 0 | exit 0 | ✅ success |
| `npm test` | 3,919 / 0 fail | **3,948 / 0 fail** | ✅ success (exact totals not retrievable — log host outside sandbox egress) |
| `npm run build` (API + Next.js) | exit 0 | exit 0 (22/22 pages) | covered by Vercel preview ✅ |
| `git diff --check` | — | clean | — |

Local per-workspace totals at head: contracts 381 · core 2,151 · twelve-data 36
· paystack 190 · bank-of-ghana 30 · api 579 · web 418 · diagnostics 163.

Regression discipline: every new test was run with its fix reverted and fails
with the intended message (`1M -> 1m`; `Range starts before the 1825-day
retention window`; `threshold … below two periods`; `one cursor read per pair
per sweep, got 2`).

## Status categories

- **Implemented + tested locally + CI-green:** the four fixes; the roadmap
  checkpoint.
- **Merged to `main`:** none yet — PR #162 awaits independent review.
- **Deployed:** nothing from this pass. Production still runs the November
  14–15 evidence set recorded in `docs/milestones.md`.
- **Externally verified:** nothing new. No production health, Render/Vercel
  deployment record, Paystack, FX, or provider call was made or observed.
- **Owner-reported, not independently verified:** Neon free-tier transfer
  allowance reset. No production read was performed — it still requires
  explicit owner authorization.
- **Blocked / owner-gated:** FX publication, Paystack operation, DBA role
  provisioning, billing go-live, Gold v8 (paused), Starter (not sold).

## Remaining technical gaps (honest list)

1. **Production verification is unperformed.** Needs an owner-authorized,
   bounded, read-only check (`GET /api/health/ready` expecting
   `applied = expected = 40`, one Render deployment record) and a deploy of
   the merged head via the normal Render/Vercel paths.
2. **PR #162 needs its independent review** (two reading notes: the
   `1d/3d/1w/1M` staleness-threshold change; the `assetClass` cast in
   `normalizeInstrument`, which is safe because `instruments.asset_class` is
   CHECK-constrained and `display_name` NOT NULL).
3. Minor, non-blocking follow-ups: the core `normalizeTimeframe` wrapper still
   carries an unreachable `1M` special case at its tail; the password-change
   route updates the hash and rotates sessions outside one transaction (tiny
   window, unchanged since M1); API URL params are generally unvalidated
   casts (low priority; ids are parameterized and 404s are masked).
4. Known reliability investigation still open from November: the handover
   timeout on build/start — preserve logs on any recurrence.

## Phase 2 handoff

1. Arena performs the independent diff review of PR #162; merge only when its
   notes are confirmed. Squash-merge is fine; per-fix commits are preserved in
   the PR description and here.
2. After merge: owner-authorized read-only production check, then deploy via
   the standard Render (API) / Vercel (web) path. Record the deployment SHA and
   `applied = expected = 40` in a new evidence category in `docs/milestones.md`.
3. Do not enable automation, live execution, FX publication, Paystack
   operations, DBA provisioning, or billing go-live without an explicit owner
   decision.
4. If the owner wants the production check performed, authorize a single
   read-only session (no writes) and I will execute the bounded checks above
   and report exact results.

## Reproducing the local verification

```bash
npm ci
npm run typecheck
npm run lint
npm test              # 3,948 pass / 0 fail at a349cda
npm run build
git diff c4feaf9..a349cda --check
```
