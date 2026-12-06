# Account recovery & e-mail verification (Batch 2, migration 0042)

Password reset and e-mail verification for VeltrixEye accounts, end to end:
database schema, core token service, API routes, e-mail rendering and
delivery through the **existing** Resend adapter, web screens, tests and the
operational notes for going live.

Status: implemented and tested on a feature branch; **not deployed, not
activated** — see [Remaining manual configuration](#remaining-manual-configuration-owner).

## 1. What a user can do

| Journey | Where | What happens |
| --- | --- | --- |
| Forgot password | `/forgot-password` (linked from `/login`) | Enters an e-mail address. The screen always shows the same confirmation, whether or not the address is registered. If it is, a single-use link is mailed. |
| Reset password | `/reset-password#token=…` (from the e-mail) | Chooses a new password under the existing policy (8–128 chars, ≥1 letter, ≥1 digit), with confirmation and show/hide toggles. On success every other device is signed out and this device is signed in. |
| Verify e-mail | `/verify-email#token=…` (from the e-mail, also sent at registration) | Confirms the address. Opening a used link again is harmless (`already_verified`). |
| Resend verification | Settings → Profile card, or the dashboard banner while unverified | Sends a new link (previous links die). 60 s cooldown, 5 per hour, 5 per 15 min per IP. |

Verification is a **trust signal, never an access gate**: accounts whose
address is not yet verified (including every pre-existing user) keep full
access. Nothing locks anyone out.

E-mail **change** is not part of this batch (the settings card keeps the
disabled address input and points to support). When it is added, the same
`account_tokens` row (`purpose = 'email_verification'`, `recipient = new
address`) is the mechanism: the new address is only marked verified when the
link mailed *to that address* is consumed — a stale link can never verify a
different address (the service checks `recipient` against `users.email`).

## 2. Data model (migration `0042_account_email_verification.sql`, additive)

```sql
ALTER TABLE users ADD COLUMN email_verified_at timestamptz;   -- NULL = not verified

CREATE TABLE account_tokens (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  purpose       text NOT NULL CHECK (purpose IN ('password_reset', 'email_verification')),
  token_hash    text NOT NULL CHECK (char_length(token_hash) = 64),   -- SHA-256 hex, never the token
  recipient     text NOT NULL CHECK (recipient = lower(recipient) AND char_length(recipient) BETWEEN 3 AND 254),
  requested_ip  inet,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,                               -- CHECK (expires_at > created_at)
  consumed_at   timestamptz,   -- used (single use; row kept for audit)
  revoked_at    timestamptz    -- superseded by a newer link, or killed by a completed reset
);
CREATE UNIQUE INDEX account_tokens_token_hash_unique      ON account_tokens (token_hash);
CREATE        INDEX account_tokens_user_purpose_recent_idx ON account_tokens (user_id, purpose, created_at DESC);
CREATE        INDEX account_tokens_expires_idx             ON account_tokens (expires_at);
```

No existing column is altered, nothing is made mandatory, no row is rewritten.
The migration count is now 42 (`0042` is the newest file); the migration-pin
suites in `packages/core/test` were updated deliberately.

Housekeeping: `issue()` deletes the account's own rows that are more than
**7 days** past expiry/consumption/revocation, and `runStartupHousekeeping`
(boot) runs the global sweep alongside the session sweep. No scheduler is
involved (Render Free has none; see `docs/operations-scheduling.md`).

## 3. Token security (core `AccountTokenService`)

| Property | How |
| --- | --- |
| Unpredictable | 32 bytes from `crypto.randomBytes`, base64url → 43 chars. Client/API shape is pinned by `ACCOUNT_TOKEN_PATTERN` (`/^[A-Za-z0-9_-]{43}$/`). |
| Hashed at rest | Only `sha256(token)` hex is stored (same construction as sessions). The raw token exists only inside the e-mail link and process memory; it is never logged, never returned by the API, never persisted. |
| Short expiry | Password reset **30 min**; e-mail verification **24 h** (`PASSWORD_RESET_TTL_MS`, `EMAIL_VERIFICATION_TTL_MS`). Expiry is evaluated against the **database** clock. |
| Single use | Consumption is `UPDATE … WHERE consumed_at IS NULL AND revoked_at IS NULL AND expires_at > now() RETURNING …` — of N concurrent presenters exactly one wins; everyone else sees the generic error. |
| Supersession | Issuing a link revokes every unconsumed link of the same purpose for that user; a completed reset also revokes the remaining reset links. |
| Purpose-bound | A reset token cannot verify an e-mail and vice versa (`purpose` is in every lookup). |
| Address-bound | A verification link only verifies the address it was mailed to (`recipient` vs `users.email`). |
| Per-account throttle | 1 issue / 60 s and 5 / rolling hour per user **and purpose**, serialised with a transaction-scoped advisory lock taken **non-blocking** (`pg_try_advisory_xact_lock`) so concurrent requests cannot both pass — and a request that finds the lock held is refused immediately as `cooldown` instead of waiting on a pooled connection (a burst for one account cannot pin the pool). Refusals return `{ issued: false, reason, retryAfterMs }` and mint nothing. |
| Dies with the password | A password **change** (`POST /api/users/me/password`) revokes every outstanding reset link in the same transaction as the session revocation, as does a completed reset. A link requested before a change can therefore never be used after it. |
| Per-IP throttle | Fastify route limits keyed on `req.ip` (trust-proxy pinned; see `docs/security.md`): forgot-password 5 / 15 min, reset-password 10 / 15 min, verify-email 20 / 15 min, resend 5 / 15 min, under the global 300 / min. |

Password reset is **one transaction**: consume token → replace `users.password_hash`
(Argon2id via the existing `hashPassword`) → `UPDATE sessions SET revoked_at = now()`
for the user → revoke other reset links. Argon2 hashing runs *before* the
transaction so the row lock is held for milliseconds. The requester then gets a
fresh session cookie (same as the change-password route).

E-mail verification locks the token row and the user row (`FOR UPDATE`), sets
`email_verified_at` only if NULL (a second successful verification never moves
the original timestamp), consumes the link and revokes sibling links. Replay
of a used link returns `already_verified` and changes nothing.

## 4. API routes (`apps/api/src/routes/account-recovery.ts`)

| Method & path | Auth | Rate limit (IP) | Responses |
| --- | --- | --- | --- |
| `POST /api/auth/forgot-password` `{email}` | anonymous | 5 / 15 min | **Always** `200 {ok:true, message}` with the identical `FORGOT_PASSWORD_MESSAGE` (contracts) — known, unknown, throttled. Body validation errors → 400 `invalid_input`. Timing parity is **structural**: the generic answer is sent *before* any account-specific work (lookup, mint, audit, mail) starts — that work runs afterwards as tracked background work — so the response latency cannot depend on whether the address exists or on the provider. |
| `POST /api/auth/reset-password` `{token, password}` | anonymous | 10 / 15 min | `200 {ok:true}` + fresh session cookie; `400 invalid_input` ("Invalid or expired link") for unknown/used/expired/revoked/race-lost tokens; `400` with `fields.password` / `fields.token` for policy or shape failures (the token is **not** consumed by a refused password). |
| `POST /api/auth/verify-email` `{token}` | anonymous | 20 / 15 min | `200 {verified:true, status:'verified'}` · `200 {verified:true, status:'already_verified'}` · `400 invalid_input` ("This verification link is invalid, has expired or has already been used.") |
| `GET /api/auth/email-verification` | session | — | `{verified, verifiedAt, pending, expiresAt, resendAfterMs, emailConfigured}` |
| `POST /api/auth/verify-email/resend` | session | 5 / 15 min | `200 {status:'sent', resendAfterMs:60000}` · `200 {status:'already_verified', resendAfterMs:0}` · `429 rate_limited` (+`retryAfterMs`, owner only) · `503 provider_unavailable` when no e-mail adapter is configured (honest: no link is minted, nothing is claimed) |

`UserDto` gained `emailVerified: boolean` and `emailVerifiedAt: string | null`
(`GET /api/users/me`, register, login). Registration now also mints and mails
a verification link (failure-isolated; registration never depends on it).

Audit events (no address, no token, no user agent secrets): `auth.password_reset_requested` (`metadata.link = issued|throttled`, or `account: 'unknown'` without a user id), `auth.password_reset` (`sessionsRevoked: true`), `auth.password_reset_failed`, `auth.email_verified` (`firstTime`), `auth.email_verification_replayed`, `auth.email_verification_failed`, `auth.email_verification_resent` (`issued|throttled`).

Essential notifications (0041 path, in-app + e-mail copy): `password_changed`
after a reset, `account_verified` on first verification.

## 5. E-mail delivery

Rendering: `packages/core/src/notifications/account-emails.ts` — text **and**
responsive HTML (table layout, inline styles, viewport meta, no external
assets), VeltrixEye branding, links built only from `PUBLIC_APPLICATION_ORIGIN`
(parsed with `new URL`: bare HTTPS origin, no credentials/path/query/fragment —
anything else falls back to `https://www.veltrixeye.com`), token URL-encoded
inside the link and appearing nowhere else. Display names are HTML-escaped.

Transport: the **same registered e-mail adapter** as every other mail —
`createResendEmailProvider` when `RESEND_API_KEY` is set, otherwise the SMTP
fallback. The Resend adapter now sends the optional `html` alternative from
`MessagePayload.html` (text is always sent; SMTP ignores HTML) and accepts
`baseUrl` (default `https://api.resend.com`).

`AccountEmailSender` (`apps/api/src/account-emails.ts`) sends **after** the
HTTP response (provider latency never widens the timing gap, provider failures
never fail the request), with **one retry** for `retryable`/`timeout` and the
same `Idempotency-Key` on both attempts. Every post-response send (and the
forgot-password lookup/mint/audit) is registered with `BackgroundTasks`
(`apps/api/src/background-tasks.ts`); the API's `onClose` — which the Render
shutdown handler (`SIGTERM` → stop tickers → `app.close()`) awaits before
`pool.end()` — drains in-flight work (bounded by `2 × email timeout + 1 s`, capped at
`SHUTDOWN_DRAIN_MAX_MS` = 20 s so the whole shutdown fits Render's documented
30 s `SIGTERM` → `SIGKILL` window) so a mail promised just before a deploy is
not lost to `process.exit`. It deliberately does **not** use the outbox: the
outbox persists rendered bodies, which would store a bearer token in the
database.

Honesty rules:

* no adapter configured → `unavailable`; the anonymous routes still answer
  generically (they cannot reveal configuration), the authenticated resend
  answers `503 provider_unavailable`, and `GET /api/auth/email-verification`
  reports `emailConfigured: false` so the UI can say so;
* provider rejection (permanent, or still failing after the retry) → logged
  as `failed`, never as delivered; the token row stays valid and the user can
  request another after the cooldown — the account/token state is consistent
  either way, so nothing needs rolling back;
* logs contain only outcome, template and internal user id — never the
  recipient address, the token or the provider error text.

Log lines: `[account-email] delivered|failed|unavailable template=account.<kind>.v1 user=<uuid>`.

## 6. Configuration

| Variable | Where | Notes |
| --- | --- | --- |
| `RESEND_API_KEY`, `NOTIFICATION_FROM` | API (Render) | **Already configured in production** — unchanged by this batch. Account mail uses the same key and verified sender. |
| `PUBLIC_APPLICATION_ORIGIN` | API (Render) | `https://www.veltrixeye.com`. Source of every link. Empty/non-HTTPS → links fall back to the production origin (so local runs still produce usable links). |
| `RESEND_BASE_URL` | API — **test/dev only** | Empty in production (boot refuses anything but the real endpoint). Points the adapter at a local stub (`http://127.0.0.1:4102`) in tests. |

No new secret is required. No production variable was changed.

## 7. Local testing

```bash
# core: token service against an embedded PostgreSQL + templates/adapter
cd packages/core && node --import tsx --test test/account-tokens-db.test.ts test/account-emails.test.ts

# api: full routes against embedded PostgreSQL + a local Resend stub (port 4102)
cd apps/api && node --import tsx --test test/account-recovery.test.ts

# web: helpers + rendered screens
cd apps/web && node --import tsx --test test/account-recovery.test.ts

# end-to-end journey (no provider configured → generic answers, honest 503/unavailable paths)
node scripts/qa/e2e-journey.mjs
```

No real e-mail is ever sent from a test: the API suite runs a local HTTP
stand-in for `api.resend.com`, uses synthetic `@example.test` addresses and a
fake key, and asserts that every captured request went to the stub.

Inspecting a rendered mail by hand: run the API with `RESEND_BASE_URL` pointed
at any local capture server (e.g. `nc -l 4102` or a tiny `node:http` listener
that prints the body) and request a reset — the JSON posted to `/emails` is
exactly what Resend would receive (`from`, `to`, `subject`, `text`, `html`).
`PUBLIC_APPLICATION_ORIGIN` must be a bare HTTPS origin, so a plain
`http://localhost` is never accepted for links; locally they fall back to the
production web origin, which is what a real recipient needs anyway.

## 8. Web UI

* `apps/web/app/forgot-password/page.tsx`, `apps/web/app/reset-password/page.tsx`,
  `apps/web/app/verify-email/page.tsx` — anonymous screens built from the shared
  primitives (same frame as `/login`, responsive, legal footer).
* `apps/web/components/account-recovery.tsx` — `ForgotPasswordForm`,
  `ResetPasswordForm` (policy pre-validation with the contracts schema,
  confirmation field, show/hide toggles with `aria-pressed`, `role="status"`
  announcements), `VerifyEmailPanel` (named spinner, success / already /
  invalid / error states), `EmailVerificationControl` (badge + resend with
  `mm:ss` countdown), `EmailVerificationBanner` (dashboard, only while
  unverified), screen wrappers that read `#token=` from the URL fragment on
  mount (client-only; no `<Suspense>` needed).
* `apps/web/lib/account-recovery.ts` — pure helpers: token shape check before
  any request, password policy mirror, 429 wait parsing, countdown format.
* `/login` gained a "Forgot password?" link; Settings → Profile shows the
  verified/unverified badge and the resend control.

The token is kept in component state only — never in `localStorage`, a cookie
or the rendered markup — and is sent once. The link carries the token in the
**URL fragment** (`/reset-password#token=…`), never in the query string: a
fragment is not sent to any server, so the token is absent from the web host's
and API host's request logs, from `Referer` headers (the page's same-origin
`/api/*` calls are proxied to the API host), from analytics and from
link-scanner fetches. The screens read the fragment once on mount and then
scrub it from the address bar (`history.replaceState`) so it does not linger in
browser history, synced URLs or screenshots. The web app sets
`Referrer-Policy: strict-origin-when-cross-origin` (API responses:
`no-referrer`) as defence in depth; there is no analytics script on these
pages. Links issued by earlier builds used `?token=` — the screens still accept
such a value (same validation, same scrub) but no `?token=` link is produced
any more. What cannot be controlled is a screenshot or a copied URL taken by
the recipient before the scrub — the token is single-use and short-lived,
which bounds the exposure.

## 9. Remaining manual configuration (owner)

Nothing in this batch changes production. After the PR is reviewed and merged:

1. Deploy the API and web (the migration `0042` is additive and runs at boot).
2. Confirm in Render that `RESEND_API_KEY`, `NOTIFICATION_FROM` and
   `PUBLIC_APPLICATION_ORIGIN` are present (names only — never paste values
   anywhere). `RESEND_BASE_URL` must be unset.
3. Smoke test with a **team-owned** mailbox: request a reset, confirm the
   mail arrives from the verified sender, complete the reset, verify the
   address from the registration/resend mail.
4. Watch `[account-email] failed|unavailable` lines after deploy.

## 10. Limitations (deliberate)

* E-mail change is not implemented (see §1).
* Verification is not enforced for sign-in or for alert delivery — by design,
  to avoid locking out existing users. A future "verified-only" policy would be
  a separate, explicit decision.
* SMTP fallback sends text only (HTML ignored).
* Resend webhooks (bounces/complaints) are not consumed; a rejected recipient
  is logged as `failed` on the API side only.
