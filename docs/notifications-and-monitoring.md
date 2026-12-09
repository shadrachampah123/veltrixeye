# Central notifications and administrative monitoring (migration 0041)

This document describes the **central notification system for every registered
account** (in-app, e-mail, WhatsApp; preferences; history) and the
**administrative monitoring and alerting** that watches the website, the API
and the backup workflow. Both planes share one delivery engine — the proven
outbox/worker pattern of [notification-delivery.md](./notification-delivery.md)
— while keeping **operator alerts strictly separate from user notifications**.

> Status: implemented and tested in this repository. Nothing in this document
> is deployed by this change. Sections 9–11 list exactly what an operator must
> configure before e-mail or WhatsApp actually leaves the building.

## 1. What already existed (reused, not replaced)

| Existing piece | Role in this design |
|---|---|
| `NotificationProvider` / registry / `NotificationSendResult` contract (`packages/core/src/notifications/provider.ts`) | Extended additively with a `whatsapp` channel adapter; e-mail keeps using the existing Resend/SMTP adapters unchanged. |
| Outbox + retry policy + backoff (`outbox.ts`, `worker.ts`) | Same semantics (claim with `FOR UPDATE SKIP LOCKED`, lease, bounded retries with jittered backoff, dead-letter) re-implemented for the **shared message outbox** `message_deliveries` so non-alert events (welcome, receipts, admin pages) do not need an `alerts` row. The alert outbox `notification_deliveries` (`alert_id NOT NULL`) is untouched. |
| In-process delivery ticker + liveness (`apps/api/src/delivery-worker.ts`, `worker-liveness.ts`) | A second ticker instance (`livenessKey: 'messages'`) drains the message outbox with the same overlap guard and `notification.worker.*` cadence. |
| `NotificationWorkerToken` internal-route pattern (`routes/notifications.ts`) | Re-used (`hasWorkerToken`, `tokenMatches`): internal routes are **not registered** (404) without `NOTIFICATION_WORKER_TOKEN`, and compare the header `x-veltrixeye-worker-token` in constant time. |
| Resend e-mail adapter (`email-resend.ts`) | The only e-mail transport for both planes. |
| `neon-r2-backup.yml` (daily 02:00 UTC, log marker `Recovery rehearsal passed`) | The backup workflow whose runs/steps the prober reads. |

## 2. Architecture

```
                 ┌──────────── user plane (per account) ────────────┐
 register ──► welcome        password change ──► password_changed   │
 strategy alert ──► strategy_alert (WhatsApp copy; e-mail: outbox)  │
 billing verify (route) ──► payment_receipt · CLI activate ──► subscription_activated│
 maintenance pass ──► subscription_expiring   operator ──► broadcast│
                 └──────────────┬───────────────────────────────────┘
                                ▼
                 UserNotificationService  ──►  notifications (inbox, ≤500/user)
                   │ category + channel switches, consent gate, dedupe key
                   ▼
                 message_deliveries (scope = 'user')  ─┐
                                                         │  MessageDispatcher (ticker)
 GitHub Actions ──► scripts/monitoring/run-checks.mjs    │  retry · backoff · lease
   website · /api/health/ready · backup workflow runs    │  unavailable · consent re-check
                 ──► POST /api/internal/monitoring/report│
                         │ MonitoringService            │
                         ▼                              │
                 AdminAlertService (state, cooldown,    │
                   escalation, resolve)                 │
                         └──► message_deliveries (scope = 'admin') ─┘
                                 │                       │
                                 ▼                       ▼
                           e-mail (Resend)        WhatsApp (Meta Cloud API)
```

Two planes, one engine:

- **User plane** — `UserNotificationService.notify()` writes an inbox row and
  enqueues one outbox job per *eligible* channel (e-mail / WhatsApp). Delivery
  is asynchronous; nothing in a request path waits for a provider.
- **Admin plane** — `MonitoringService.record()` stores every prober check in
  `monitoring_checks` and applies it to `AdminAlertService`, which owns the
  incident state machine and enqueues operator jobs with `scope = 'admin'`
  (`user_id IS NULL`, `alert_key` set). No user-facing route reads these tables.

## 3. Schema (migration `0041_user_notifications.sql`)

| table | purpose | notable constraints |
|---|---|---|
| `notifications` | per-user inbox (category, event type, severity, title, body, `data` jsonb, `read_at`, `dedupe_key`) | `UNIQUE (user_id, dedupe_key)` where not null; category/event/severity CHECK lists; title ≤160, body ≤2000 |
| `message_deliveries` | shared outbox for both planes | `idempotency_key` UNIQUE (sha256); `(scope='user') = (user_id IS NOT NULL)`; admin rows must carry `alert_key`; user rows carry `notification_id` **or** a purpose key (verification codes); `attempts ≤ max_attempts`; status/failure-category CHECK lists |
| `user_phone_contacts` | one phone number per user, E.164, verification + consent state | `phone_e164` UNIQUE and `~ '^\+[1-9][0-9]{6,14}$'`; **`whatsapp_opted_in ⇒ verified_at IS NOT NULL`**; **`marketing_opted_in ⇒ whatsapp_opted_in`**; verification hash is exactly 64 hex chars and only present with an expiry |
| `user_notification_preferences` | channel switches (in-app / e-mail / WhatsApp) and user-controlled categories (strategy / billing / platform) | one row per user |
| `admin_alert_states` | one row per monitored key: `ok`/`firing`, severity, consecutive failures, incident count, first/last failure, last notified, last resolved | |
| `monitoring_checks` | append-only prober history (key, status, severity, title, detail, link, latency, evidence jsonb, source run URL) | status ∈ `ok,fail,missed,pending,unknown` |

Partial unique indexes make replays harmless: the same `dedupe_key` for a user
never creates a second inbox item, and the same idempotency key never creates a
second outbox job — including after a crash between the two writes.

The migration is additive; it changes no existing table and no billing,
entitlement or session behaviour. The migration-pinning test
(`billing-entitlement-grants.test.ts`) asserts the count (41) and that every
migration applies in order.

## 4. Event catalogue and categories

| category | essential? | events |
|---|---|---|
| `account` | **yes — cannot be switched off** | `welcome`, `account_verified` |
| `security` | **yes — cannot be switched off** | `security_alert`, `password_changed`, `phone_changed` |
| `strategy` | user-controlled | `strategy_alert`, `strategy_update`, `strategy_notice` — **no scan-completion event** (see §15) |
| `billing` | user-controlled | `subscription_activated`, `subscription_status_changed`, `payment_receipt`, `subscription_expiring` |
| `platform` | user-controlled | `announcement`, `service_status` |

Essential categories are enforced in three places: the request schema rejects
`account: false` / `security: false` (HTTP 400, not a silent override), the
settings service refuses them, and the fan-out logic ignores the e-mail switch
for essential events (a security e-mail is sent even when the user disabled
e-mail). The in-app switch off means *non-essential* items are stored with
`read_at` set so they never inflate the unread badge; essential items still
surface as unread.

Billing events originate **only** from trusted server code: `POST /api/billing/verify`
on a fresh verified result (`payment_receipt`, dedupe `payment_receipt:{evidence_hash}`; a
replayed verification never re-notifies), the operator CLI
`scripts/billing/activate.ts` (`subscription_activated`) and the maintenance pass
(`subscription_expiring`). No HTTP route accepts a billing event type as a payload. Broadcasting is restricted to the
`platform` category. Notifications never grant or change entitlements; a
`strategy_alert` copy is only created for a user who already received the alert
through the strategy engine's own access-controlled path.

### Hooks in existing code

| where | event | notes |
|---|---|---|
| `routes/auth.ts` (register) | `welcome` | after the user row is committed; failure logged, never fails registration |
| `routes/users.ts` (password change) | `password_changed` | after the password + session rotation transaction; message contains no IP/user agent/password |
| `routes/alerts.ts` (strategy alert) | `strategy_alert` | **WhatsApp only** here — e-mail stays with the alert outbox, which already owns it |
| `alerts/service.ts` (`AlertService.generateAlert`, M7.3 outbox) | *(not a 0041 event)* the **setup e-mail** | enqueued in the alert transaction, one job per (setup, trigger state, channel), only when a qualified setup passed the quality gate; honours M7.3 routing **and** the Notification Centre strategy/e-mail switches (§15) |
| scanner completion | — | **no hook** — a finished scan is internal telemetry (`scanner_runs`, dashboard, `/api/scanner/*`), never a user notification (§15) |
| `routes/billing.ts` (verify) | `payment_receipt` | only when the verification is fresh (`verified && !replayed`); dedupe `payment_receipt:{evidence_hash}`; best-effort — never fails the verified payment |
| `scripts/billing/activate.ts` | `subscription_activated` | only when `outcome === 'activated'`; dedupe per activation id; a notification failure never unwinds the activation |
| message maintenance (ticker ≈ hourly, or `POST /api/internal/notifications/messages/maintenance`) | `subscription_expiring` | active paid subscriptions ending within 7 days; **at most three reminders per subscription period** (7, 3 and 1 day(s) before `current_period_end`), idempotent per tier — a skipped day still gets the next tier, a renewed period starts over |

## 5. Channels, preferences and the inbox

- **In-app** — every event creates an inbox row (capped at the newest 500 per
  user). `GET /api/notifications` (`unread`, `limit ≤ 100`, `before` cursor,
  `category`), `GET /api/notifications/unread-count`,
  `POST /api/notifications/:id/read`, `POST /api/notifications/read-all`.
  Every query is scoped by the session user; a foreign or unknown id answers
  **404**, so ids cannot be probed. `before` is validated as a real calendar
  date-time plus UUID (the regex alone would accept `9999-99-99T99:99:99…`):
  a malformed or impossible cursor is **400 `invalid_input`** naming the
  field, never a 500 — a PostgreSQL date/time rejection is translated the
  same way. The response never contains the recipient
  address or phone number, but does include per-channel delivery status
  (`pending / processing / delivered / failed / unavailable / skipped` and the
  failure category) so the UI can say "e-mail could not be delivered".
- **E-mail** — Resend adapter via the existing provider registry; a copy is
  queued for every event whose category is on and e-mail enabled (or
  essential). Without `RESEND_API_KEY` + `NOTIFICATION_FROM` the job is
  recorded `unavailable` / `configuration` — never "delivered".
- **WhatsApp** — a copy is queued only when **all** hold: deployment has a
  configured provider, user has a **verified** number, user **opted in**, and
  the WhatsApp channel switch is on. Consent is re-checked at **send time**
  (not just at enqueue time), so an opt-out between the two never leaks a
  message. Messages use approved templates (§7).

Settings: `GET/PUT /api/notifications/settings` with strict schemas
(`channels.inApp|email|whatsapp`, `categories.strategy|billing|platform`;
`account`/`security` are literals `true`). The response also reports
`lockedCategories`, `whatsappAvailable`, `emailAvailable` and the full masked
WhatsApp status so the UI can explain *why* a switch is unavailable.

Web UI: `apps/web/components/notification-center.tsx`, mounted on
`/settings`: history with unread dots, mark read / mark all, unread-only
filter, older pages, channel and category toggles with availability,
verification and consent gating, WhatsApp phone → code → verify, opt-in/out,
marketing opt-in/out, remove number. A notification bell in the top bar is
**not** part of this change (the inbox lives in Settings).

## 6. WhatsApp phone verification and consent

```
POST /api/notifications/phone {phone}           (5 / 15 min per IP)
  ├─ normalise to E.164 (Ghana: 0XX… and +233…; international +… accepted)
  ├─ number already attached to another account → 400 phone_unavailable (no code sent)
  ├─ no provider / no pepper on this deployment → 503 unavailable
  ├─ cooldown 60 s, ≤5 codes per rolling hour → 429
  └─ enqueue WhatsApp template job with the 6-digit code (10 min TTL);
     store only sha256(code ‖ pepper); return { verificationPending, maskedPhone }
POST /api/notifications/phone/verify {code}     (10 / 15 min per IP)
  └─ constant-time digest compare; 5 attempts; wrong/expired/too-many → 400/429
POST /api/notifications/whatsapp/opt-in | opt-out           (explicit consent)
POST /api/notifications/whatsapp/marketing/opt-in | opt-out (separate consent, requires opt-in)
DELETE /api/notifications/phone                  (removes number + all consent)
```

Guarantees:

- **Registration is not consent.** Nothing WhatsApp-related is sent before an
  explicit opt-in, and opt-in requires a verified number (enforced by the
  service *and* by a database CHECK constraint).
- The code is never returned by the API (`PHONE_VERIFICATION_EXPOSE_CODE_IN_DEV`
  is refused when `NODE_ENV=production`) and never stored in clear.
- Only the masked form (`+233••••••123`) is ever rendered.
- Opting out of WhatsApp withdraws marketing consent too and drops the channel
  switch; the verified number stays until the user removes it.
- Changing the number resets verification and consent.
- One number belongs to one account; a second account cannot claim it and the
  refusal does not send a code to the owner's handset.

## 7. WhatsApp Cloud API provider

`packages/core/src/notifications/whatsapp.ts` implements `NotificationProvider`
for Meta's WhatsApp Business Platform (Cloud API):

- `POST https://graph.facebook.com/{WHATSAPP_API_VERSION}/{WHATSAPP_PHONE_NUMBER_ID}/messages`
  with `Authorization: Bearer <WHATSAPP_TOKEN>`, body
  `{ messaging_product: "whatsapp", to, type: "template", template: { name, language: { code, policy: "deterministic" }, components: [{ type: "body", parameters: [{ type: "text", text }] }] } }`.
- General notifications use the **Utility** template named by
  `WHATSAPP_TEMPLATE_NAME` with parameters `[title, body]`; verification codes
  use the **Authentication** template `WHATSAPP_VERIFICATION_TEMPLATE_NAME`
  with the code as its single parameter. Parameters are bounded (≤10, ≤1024
  chars). Free-form `text` messages are only built when explicitly requested —
  they are subject to the 24-hour customer-service window and are not used by
  the current event catalogue.
- **Inbound webhook** (`packages/core/src/notifications/whatsapp-webhook.ts`,
  `apps/api/src/routes/whatsapp-webhook.ts`) — registered only when
  `WHATSAPP_APP_SECRET` is set:
  `GET /api/webhooks/whatsapp` answers Meta's subscription handshake
  (`hub.mode=subscribe`, `hub.verify_token` = `WHATSAPP_WEBHOOK_VERIFY_TOKEN`
  → echoes `hub.challenge` as `text/plain`, otherwise 403);
  `POST /api/webhooks/whatsapp` requires `X-Hub-Signature-256: sha256=<HMAC-
  SHA256 of the raw body with the app secret>` (constant-time compare → 401
  otherwise, 400 for a signed non-JSON body). A whole-message opt-out keyword
  (`STOP`, `UNSUBSCRIBE`, `CANCEL`, `END`, `QUIT`, `OPT OUT`, … — never a
  partial match, text messages only) withdraws WhatsApp **and** marketing
  consent for the owner of that number and switches the channel off; consent
  is never re-granted by a message. Delivery statuses annotate the outbox row
  (`provider_response_code`); only `failed` changes its status, and no status
  can ever mark a row `delivered`. Events for another sender phone-number id
  are ignored. No phone number is logged or audited — the audit entry stores
  counts (`optOuts`, `statuses`, `ignored`) only.
- Outcome mapping: 2xx → `delivered` (provider message id kept); 400/404 →
  `permanent`; 401/403 → `permanent` + `configuration` (bad token — operator
  action); 429 and 5xx → `retryable`; abort → `timeout`; non-E.164 recipient →
  `permanent` without a network call; missing token/id → `configured: false`
  and `unavailable`.
- `describe()` and error strings never contain the token, the phone-number id,
  the upstream error body or the recipient.

> The request/response shapes above follow Meta's public Cloud API
> documentation as understood at implementation time. They have **not** been
> exercised against a live Meta endpoint from this repository — the unit
> tests use a scripted `fetch`. Validate with Meta's test number before
> relying on the channel (§10).

## 8. Administrative monitoring

### 8.1 The prober (GitHub Actions)

`.github/workflows/monitoring.yml` runs every 10 minutes (`3/10 * * * *` —
03, 13, 23 …; offset from the top of the hour since PR #189, merged
2026-12-09) on `ubuntu-24.04` with Node 22. Its concurrency group is
`monitoring` with `cancel-in-progress: false` and `queue: max` (PR #189): a
new scheduled or manual run never cancels an in-progress probe, and up to
**100** pending runs wait FIFO (ordered by the time each started waiting on
the group, not by trigger time; runs beyond the cap are cancelled).
`queue: max` is GitHub.com / Enterprise Cloud only. **Scheduled-run
reliability is not yet proven** — no scheduled run had been observed on the
post-#189 `main` (`21e1c7e`) at the time of the 2026-12-09 reconciliation; the
2026-12-08 incidents (§19) are exactly the failure mode this does and does not
fix (see [operations-scheduling.md](./operations-scheduling.md)):

1. `scripts/monitoring/run-checks.mjs` probes the website
   (`WEBSITE_URL`, default `https://www.veltrixeye.com`) and the API readiness
   endpoint (`API_READY_URL`, default
   `https://veltrixeye-api.onrender.com/api/health/ready`, which must answer
   HTTP 200 with `status === "ready"` in the body — the readiness route's
   success contract; every unhealthy path answers HTTP 503 with
   `status: "unavailable"`. HTTP 200 alone is not enough, and the liveness
   route's `status: "ok"` (`/api/health`) is deliberately **not** accepted as
   readiness.) The predicate is `validateReadiness` in
   `scripts/monitoring/lib.mjs`.
2. It lists the runs and jobs of `BACKUP_WORKFLOW_FILE`
   (default `.github/workflows/neon-r2-backup.yml`) through the GitHub REST
   API with the automatic `GITHUB_TOKEN` (`actions: read`).
3. `scripts/monitoring/lib.mjs` (pure, dependency-free) evaluates **facts**
   into checks; `scripts/monitoring/lib.test.mjs` pins the rules.
4. The report is `POST`ed to `{MONITORING_API_URL}/api/internal/monitoring/report`
   with `x-veltrixeye-worker-token: $MONITORING_REPORT_TOKEN`.
5. A markdown summary is written to `$GITHUB_STEP_SUMMARY`.
6. **Only if** the report could not reach the API, the script falls back to
   sending directly through Resend / the WhatsApp Cloud API with a 30-minute
   per-check dedupe window persisted in the Actions cache (`MONITORING_DEDUPE_DIR`).
   The fallback is on by default (`MONITORING_DIRECT_ALERTS` defaults to `true`
   in the workflow) because an "API down" page that is never sent would defeat
   the prober's purpose; it still needs the provider and recipient secrets on
   the repository, and without them it only logs that it is unconfigured. Set
   the secret to any other value to disable it. **A failing check is never
   allowed to pass silently.** The job exits non-zero whenever a failing check
   was not confirmed reported — `website`/`api_ready` and `backup_*` alike (so
   the Actions run itself is a last-resort signal). `backup_*` failures become
   advisory (logged, still in the report, exit 0) **only** when a reporting or
   alert-delivery path confirmed the report: an API response, or a direct send
   that no provider refused. An enabled-but-unconfigured fallback, a provider
   refusal or an API error is not a confirmation. See §19.

The prober deliberately runs **outside** the API's hosting platform so it can
observe that platform being down. GitHub may delay scheduled runs and disables
schedules after 60 days of repository inactivity — the monitoring workflow is
itself subject to that rule.

### 8.2 Evaluation rules (what is a failure and what is not)

| check key | `ok` | `fail` / `missed` | `pending` | `unknown` |
|---|---|---|---|---|
| `website` | HTTP 2xx/3xx | timeout, DNS, connection, TLS → **critical** "unreachable"; 4xx/5xx or a body failing validation → **warning** "unhealthy" | — | — |
| `api_ready` | as above, body must report `status: "ready"` (`validateReadiness` in `lib.mjs`; `status: "ok"` — the liveness contract — is rejected as "unhealthy") | as above | — | — |
| `backup_schedule` | a run was created since the last 02:00 UTC schedule point | no run in the window **and** the late-start deadline (02:00 + 10 h = 12:00 UTC, see §19) has passed → `missed` (critical) | deadline not reached | the run list itself could not be read |
| `backup_workflow` | newest run in the window (else newest overall) concluded `success` | concluded `failure`/`cancelled` → `fail` (critical), failed step names listed | — | run in progress, no runs, or runs unreadable |
| `backup_r2_upload` | that run's upload/verification step concluded `success` | a failed step classified as upload → `fail` (critical) | — | step not reached / no run / unreadable |
| `backup_rehearsal` | rehearsal step concluded `success` | rehearsal step failed → `fail` (critical) | — | as above |

Rules that matter: a backup that is **not yet due is never a failure**; a run
that is still executing is `unknown`, never "ok" and never "failed"; a step
that was not reached is `unknown`, never claimed "ok"; an **unreadable run
list is `unknown`, never "missed"**; a run that started on time but failed is
`backup_schedule = ok` plus `backup_workflow = fail` (two different facts).

### 8.3 Alert state machine (`AdminAlertService`)

Per check key, inside one `BEGIN … SELECT FOR UPDATE … UPDATE … COMMIT`
transaction on a dedicated client:

| transition | action |
|---|---|
| `ok` → failing (`fail`/`missed`) | **fire**: enqueue one operator job per configured channel; set `first_failed_at` |
| failing → failing | **suppressed** until `ADMIN_ALERT_REMINDER_MINUTES` (default 360) have passed since the last notification; then **fire again**, labelled `REPEATED INTERRUPTION` when `consecutive_failures ≥ ADMIN_ALERT_ESCALATION_AFTER` (default 3) **or** `incident_count ≥ threshold` (flapping: several ok→firing transitions) |
| failing → `ok` | **resolve**: one `RESOLVED` notice, only if the incident was notified |
| `ok` → `ok`, `pending`, `unknown` | no state change, no message |

`incident_count` increments on every ok→firing transition; `last_resolved_at`
records the recovery. Message content: `[SEVERITY][DOWN|MISSED|REPEATED INTERRUPTION|RESOLVED] <service>: <title>` plus service, check key, status, severity, detection timestamp (UTC), incident-since, consecutive failing reports, detail, link (service URL or the backup run's Actions URL), the prober's own run URL, and **recovery guidance** per key. Jobs are idempotent per incident transition.

## 9. Delivery engine semantics (`MessageDispatcher`)

- **Claim**: ONE statement — `WITH picked AS (SELECT … FOR UPDATE SKIP LOCKED)
  UPDATE … FROM picked … RETURNING` — so two dispatchers can never both receive
  a row; the rows `RETURNING` yields are exactly the rows this call moved to
  `processing`. Only rows with attempts left are claimable
  (`attempts < max_attempts`): the table CHECK `attempts <= max_attempts` would
  otherwise reject the whole statement and one exhausted row would block every
  later batch. Lease `locked_by`/`locked_at`; rows stuck in `processing` past
  the lease are recovered to `pending` at the start of every run — **unless
  their attempt budget is exhausted**, in which case they dead-letter as
  `failed`/`stale` with an explanatory `last_error` (replayable). The run result
  reports them as `deadLettered`; `recovered` counts only rows returned to
  `pending`. `unavailable` rows are re-queued once their channel is configured,
  again only while they have attempts left (otherwise `failed`/`configuration`).
- **Lease during a batch**: the lease is re-asserted immediately before every
  send; a row that another worker recovered in the meantime is counted as
  `leaseLost` and skipped. Every outcome write is owner-scoped
  (`WHERE locked_by = <worker>`), so a worker whose send outlived its lease
  can never overwrite the recovering worker's result (at-least-once: the
  provider may see such a row twice, the outbox records one outcome).
- **Verification codes**: the plaintext code lives in the job payload only while
  the job is pending; it is redacted (template parameters *and* body text) when
  the job reaches a terminal state and as soon as a newer code supersedes it.
- **Operator replay**: `POST /api/internal/notifications/messages/replay`
  (worker token; body `{ scope?, channel?, limit ≤ 1000 }`, audited as
  `notification.replay`) resets dead-lettered rows whose failure is
  recoverable (`timeout`, `transient`, `unknown`, `stale`, `configuration` —
  e.g. after a credential rotation) to `pending` with a fresh attempt budget,
  oldest first. `permanent` rejections are never replayed and rows can never
  be named individually. Use it after fixing the cause; the next
  `messages/run` (or the ticker) delivers the replayed rows.
- **Retry**: `retryable` / `timeout` / thrown provider → `pending` with a
  jittered exponential backoff; dead-letter (`failed`) after exactly
  `max_attempts` (5) tries. `permanent` → `failed` immediately.
- **Unconfigured channel**: `unavailable` / `configuration`, re-queued
  automatically once a configured provider is registered.
- **Consent**: WhatsApp jobs re-check `maySendWhatsApp` (verified + opted in +
  recipient matches the stored number) at send time → `skipped` / `consent`
  otherwise; a consent lookup error fails closed.
- **Maintenance** (ticker every ≈60 runs, or `POST …/messages/maintenance`):
  stale recovery, re-queue, retention of terminal rows
  (`MESSAGE_RETENTION_DAYS`, default 30) and prober history
  (`MONITORING_RETENTION_DAYS`, default 14), inbox cap (500/user), subscription
  expiry reminders, and a queue-depth report per status.
- `attempts`, `max_attempts`, `failure_category`, `last_error` (bounded, scrubbed
  of token-shaped strings), `provider`, `provider_message_id`,
  `provider_response_code`, `next_attempt_at`, timestamps: everything an
  operator needs to explain a missing message is on the row.

## 10. Configuration

### 10.1 API environment (`apps/api`)

| variable | default | meaning |
|---|---|---|
| `WHATSAPP_ENABLED` | `true` | register the WhatsApp adapter (still needs token + id) |
| `WHATSAPP_TOKEN` | *(empty)* | Meta permanent token (`whatsapp_business_messaging`, `whatsapp_business_management`) |
| `WHATSAPP_PHONE_NUMBER_ID` | *(empty)* | sender's phone-number **id** (not the display number) |
| `WHATSAPP_APP_SECRET` | *(empty)* | Meta **app secret** — verifies inbound webhook signatures. Empty = the webhook routes do not exist (404) **and user-facing WhatsApp (incl. phone verification) stays disabled**: Meta requires STOP opt-outs to be honoured, which needs the webhook. Administrative alerts are not affected. |
| `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | *(empty)* | shared secret for Meta's webhook subscription handshake (`hub.verify_token`); any long random string |
| `WHATSAPP_API_VERSION` | `v20.0` | Graph API version |
| `WHATSAPP_TEMPLATE_NAME` / `_LANGUAGE` | `veltrixeye_notification` / `en` | approved **Utility** template, body `{{1}}: {{2}}` |
| `WHATSAPP_VERIFICATION_TEMPLATE_NAME` / `_LANGUAGE` | `veltrixeye_verification_code` / `en` | approved **Authentication** template, body `{{1}}` |
| `PHONE_VERIFICATION_PEPPER` | *(empty)* | `openssl rand -hex 32`; empty = phone verification answers 503 |
| `PHONE_VERIFICATION_EXPOSE_CODE_IN_DEV` | `false` | dev-only; refused in production |
| `ADMIN_ALERT_EMAIL` | *(empty)* | operator mailbox for administrative alerts |
| `ADMIN_ALERT_WHATSAPP` | *(empty)* | operator number, E.164 |
| `ADMIN_ALERT_REMINDER_MINUTES` | `360` (5–1440) | reminder interval while an alert keeps firing |
| `ADMIN_ALERT_ESCALATION_AFTER` | `3` (1–100) | consecutive failures / incidents before "repeated interruption" |
| `MESSAGE_RETENTION_DAYS` | `30` | terminal outbox rows |
| `MONITORING_RETENTION_DAYS` | `14` | `monitoring_checks` history |
| `RESEND_API_KEY`, `NOTIFICATION_FROM` | *(empty)* | existing — the e-mail transport for both planes |
| `NOTIFICATION_WORKER_TOKEN` | *(empty)* | existing — required for every `/api/internal/notifications/*` and `/api/internal/monitoring/*` route |

The message outbox re-uses `notification.worker.*` (`enabled`, `intervalMs`,
`batchSize`); there is no separate dispatcher switch.

### 10.2 Monitoring workflow — repository secrets and variables

| kind | name | purpose |
|---|---|---|
| variable | `MONITORING_API_URL` | API base URL, e.g. `https://veltrixeye-api.onrender.com` |
| secret | `MONITORING_REPORT_TOKEN` | must equal the API's `NOTIFICATION_WORKER_TOKEN` |
| secret | `MONITORING_DIRECT_ALERTS` | defaults to `true`; set to another value to disable the direct-send fallback when the API is unreachable |
| secret | `RESEND_API_KEY`, `NOTIFICATION_FROM`, `ADMIN_ALERT_EMAIL` | fallback e-mail only |
| secret | `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `ADMIN_ALERT_WHATSAPP` | fallback WhatsApp only |
| variable | `WHATSAPP_TEMPLATE_NAME`, `WHATSAPP_TEMPLATE_LANGUAGE`, `WHATSAPP_API_VERSION` | fallback WhatsApp templates |

`GITHUB_TOKEN` is the automatic token (`permissions: actions: read`). Secrets
are referenced by name only and never echoed; a missing secret simply leaves
that path disabled and the job log says so. Website/API URLs can be overridden
with `WEBSITE_URL`, `API_READY_URL`, `BACKUP_WORKFLOW_FILE` in the workflow's
`env:` if they ever move.

## 11. Manual set-up still required (nothing here fabricates a provider)

**E-mail (existing channel)**

1. Create/confirm a verified sender domain in Resend; set `RESEND_API_KEY` and
   `NOTIFICATION_FROM` on the API. Without them every e-mail copy is recorded
   `unavailable` and the inbox shows it.
2. For the fallback path only: the same two secrets on the repository plus
   `ADMIN_ALERT_EMAIL` (the operator mailbox).

**WhatsApp (new channel)** — in Meta Business Manager:

3. Create a WhatsApp Business app, add a test number, then a production
   number; note its **phone-number id**.
4. Create a system user token with `whatsapp_business_messaging` and
   `whatsapp_business_management`; store it as `WHATSAPP_TOKEN` (API) and as
   the repository secret of the same name (fallback).
5. Submit two message templates for approval: a **Utility** template with body
   `{{1}}: {{2}}` (name `veltrixeye_notification`, `en`) and an
   **Authentication** template with the code as `{{1}}`
   (`veltrixeye_verification_code`, `en`). If you choose other names, set the
   matching `WHATSAPP_*_TEMPLATE_NAME` variables. Authentication templates may
   require Meta's additional verification (e.g. the business's ownership of
   the sender) — allow for that review time.
6. Set `WHATSAPP_PHONE_NUMBER_ID`, `ADMIN_ALERT_WHATSAPP` (E.164) on the API.
6b. Copy the app secret (App settings → Basic → App secret) into
   `WHATSAPP_APP_SECRET`, generate a random `WHATSAPP_WEBHOOK_VERIFY_TOKEN`,
   and in the Meta dashboard set the **Callback URL** to
   `https://<api-host>/api/webhooks/whatsapp` with that verify token,
   subscribing to the `messages` field. Until this is done the API keeps
   user-facing WhatsApp (and phone verification) disabled on purpose — STOP
   opt-outs could not be honoured.
6c. Set `PUBLIC_APPLICATION_ORIGIN` per environment (e.g. the preview/staging
   host): notification links use it; it must be `https://` and a bare origin.
7. Generate `PHONE_VERIFICATION_PEPPER` (`openssl rand -hex 32`) and set it.
   Rotating it later invalidates pending codes only.
8. Verify end-to-end with your own handset: request a code in Settings →
   verify → opt in → trigger a test (e.g. a broadcast with `dryRun: false` to
   a single-account staging database, or a password change on your account).

**Monitoring**

9. Set `NOTIFICATION_WORKER_TOKEN` on the API (if not already), and on the
   repository: variable `MONITORING_API_URL`, secret `MONITORING_REPORT_TOKEN`
   with the same value. Optionally `MONITORING_DIRECT_ALERTS=true`.
10. Run the workflow once manually (`workflow_dispatch`) and read the step
    summary; then confirm on `GET /api/internal/monitoring/status` (with the
    token) that the states are `ok` and the recent checks are recorded.
11. If the website/API URLs change, update the defaults in the workflow `env:`.

## 12. Security review (what was checked, and how)

| boundary | mechanism | test |
|---|---|---|
| Own notifications only | every inbox/read/settings query is scoped by the session user; ids are not accepted as user input | core suite: foreign id → `updated: false`; API suite: 404, isolation |
| Cannot change another user's preferences / verify another's phone | no user-id parameter anywhere (strict bodies); verification codes are per-user and single-use with attempt caps | API suite: `userId` in body → 400; Mallory cannot use Alice's code |
| Consent unforgable | opt-in only via session-authenticated routes; DB CHECKs bind consent to verification; re-checked at send time | core suite: CHECK violation; skipped job after opt-out |
| Essential security cannot be disabled | schema literals + service + fan-out override | API suite: 400 for `security: false`; `password_changed` e-mail queued regardless |
| Admin endpoints authorized | worker token required, 404 when unconfigured, constant-time compare, 60/min per IP; a user session is not a token | API suite |
| Webhooks / providers | unchanged (see webhook-delivery.md); the WhatsApp provider never trusts upstream error text | unit suite: redaction |
| Rate limits | phone 5/15 min, verify 10/15 min, writes 60/min, internal 60/min, on top of the global per-IP limit | API suite (route registration) |
| Secrets only in env | token/pepper/sender come from configuration; `describe()` masks; logs scrub token-shaped strings; the prober never prints secrets | unit suite |
| No sensitive content | messages carry no IP, user agent, password or full phone number; audit metadata holds masked numbers and reason codes only | API suite: body assertions |
| Billing events trusted | only server-side hooks; broadcast limited to `platform` | API suite: `security_alert` broadcast → 400 |
| Entitlements untouched | notifications read nothing that grants access; `strategy_alert` copies only for the already-notified user; no changes to billing/entitlement code paths | type-check + existing suites |

## 13. Troubleshooting

| symptom | look at | likely cause / fix |
|---|---|---|
| inbox shows e-mail `unavailable` | `message_deliveries.failure_category = 'configuration'` | `RESEND_API_KEY` / `NOTIFICATION_FROM` unset; fix env, the next run re-queues automatically |
| e-mail `failed`, `permanent` | `provider_response_code`, `last_error` | provider rejected (bad address, suppressed recipient) — see notification-delivery.md |
| e-mail `failed`, `timeout`, `attempts = 5` | same | outbound network egress blocked on the host |
| WhatsApp `unavailable` | — | `WHATSAPP_TOKEN`/`WHATSAPP_PHONE_NUMBER_ID` unset on the API (administrative alerts), or `WHATSAPP_APP_SECRET` unset (user-facing copies are never queued without the opt-out webhook) |
| no WhatsApp copy queued at all, `channels: []` | — | `WHATSAPP_APP_SECRET` unset, `WHATSAPP_ENABLED=false`, or the user has no verified + opted-in number |
| WhatsApp `failed`, `configuration` | `provider_response_code` 401/403 | token expired or lacks scopes — rotate the system-user token |
| WhatsApp `failed`, `permanent` with 400/404 | — | template not approved / name or language mismatch; the recipient is not on WhatsApp |
| WhatsApp `skipped`, `consent` | — | expected: user opted out (or number changed) between enqueue and send |
| verification code never arrives | `message_deliveries` row `phone.verification.whatsapp.v1` | same rows as above; also check the Authentication template approval |
| phone route answers 503 | — | no WhatsApp provider or no `PHONE_VERIFICATION_PEPPER` on that deployment |
| no admin alert while the site is down | `GET /api/internal/monitoring/status`; the Actions run summary | prober cannot reach the API **and** fallback disabled/unconfigured; or no `ADMIN_ALERT_*` recipient set; or the channel is `unavailable` |
| "Backup schedule missed" page | `monitoring_checks.detail` | no `neon-r2-backup.yml` run since the last 02:00 UTC + 10 h (12:00 UTC) — check the Actions tab; GitHub delivers `schedule` ticks hours late, so a run that is merely late is not a failure (§19) |
| "unknown" for every backup check | step summary | `GITHUB_TOKEN` could not list runs (permissions) — check `permissions: actions: read` |
| reminder e-mails for expiring subscriptions are missing | maintenance result `reminders` | maintenance only runs when the worker ticker is enabled or the internal maintenance route is called |

## 14. Limitations and deliberate non-goals

- The WhatsApp adapter's wire format has only been exercised against a
  scripted `fetch`; a live Meta test-number run is still required (§11).
- No notification bell / unread badge in the web top bar and no
  `/notifications` page; history lives in Settings. `unread-count` exists for a
  future poller.
- `strategy_alert` WhatsApp copies require the user to have verified and opted
  in; e-mail remains owned by the alert outbox (M7.3) — deliberately not
  duplicated here.
- Marketing consent is recorded and enforced but no marketing event type exists
  yet; the only broadcastable categories are `announcement` and `service_status`.
- The prober depends on GitHub Actions scheduling (delays, 60-day inactivity
  rule) and has no external dead-man's switch; a second independent prober is
  the natural follow-up.
- The direct-send fallback dedupes through the Actions cache; if the cache is
  evicted, a repeat direct alert is possible within the cooldown window.

## 15. Checkpoint — 2026-12-05: e-mail noise fix (positive setup alerts only)

**Symptom.** Every completed scanner run broadcast `scan_completed`
("Strategy scan completed — A market scan finished and detected 0 setup(s)")
to every user with the strategy category on — i.e. users were e-mailed because
a *search finished*, not because anything tradeable was found.

**Fix (smallest safe change, no migration).**

| layer | change |
|---|---|
| emission | the `onRunCompleted` fan-out hook was removed from `server.ts` and `scanner-worker.ts`; no code path emits a scan-completion event any more |
| contract | `scan_completed` removed from `USER_NOTIFICATION_EVENT_TYPES` (zod now rejects it) and from the renderer; the `notifications` CHECK in migration 0041 is a superset, so **existing inbox rows stay valid and readable** |
| positive path | unchanged in substance: qualified setup → M5 score → `AlertService.generateAlert` (quality gate, monthly entitlement gate, `ON CONFLICT (setup_id, trigger_state)` de-duplication) → one outbox job per (setup, trigger state, channel), idempotency key `sha256(template|channel|alert_id)` → worker → provider |
| gap closed | the setup e-mail now also honours the **Notification Centre** switches (`user_notification_preferences.strategy_enabled` / `email_enabled`, migration 0041) in addition to the M7.3 routing preferences; previously a user who switched strategy e-mails off in Settings still received setup e-mails. Alert history is kept regardless |
| content | the e-mail text ends with `View setup: <PUBLIC_APPLICATION_ORIGIN>/setups/<setupId>` (default origin `https://www.veltrixeye.com`); all other fields unchanged and read only from the persisted alert/setup |

**Rules now enforced** (all covered by automated tests — see §"Tests" below):

| scan outcome | user e-mail |
|---|---|
| starts / running | none |
| completes, 0 setups | none |
| completes, 1 valid setup | one (to the owner only) |
| completes, N valid setups | N, one per setup |
| failed, lock-skipped, abandoned (recovered to `failed`) | none — note `scanner_runs.status` has no `cancelled`; an abandoned run is the equivalent |
| same unchanged setup re-detected | none (idempotent on `(setup_id, trigger_state)` + outbox idempotency key) |
| new setup (new anchor / materially new detection) | one |

**Two preference surfaces, both honoured for setup e-mails.** Settings →
*Notification preferences* (M7.3: per-channel opt-out, per-strategy mute and
channel allow-list, quiet hours) and Settings → *Notification Centre* (0041:
category and channel switches). The tables are not synchronised; for the setup
e-mail they are AND-ed — switching strategy e-mails off on **either** surface
suppresses it. Fail-open only in the sense that a user with *no* 0041 row keeps
the default (on), exactly as the 0041 service itself resolves defaults.

**Tests.** `packages/core/test/setup-alert-notifications.test.ts` (real
scanner → real `AlertService` → real outbox; cases 1–8 plus the quality gate),
`apps/api/test/scanner.test.ts` ("a completed scan creates NO user
notification"), `apps/api/test/alerts.test.ts` ("setup e-mail — positive alerts
only": one e-mail with link, replay silent, new setup e-mailed, 0041 switches).

## 16. Checkpoint — 2026-12-05: readiness-probe contract fix (`status: "ready"`)

**Symptom (found during the Monitoring workflow pre-flight, before any run).**
The prober validated `GET /api/health/ready` with `body.status === "ok"`, but
the readiness route answers `status: "ready"` on success (HTTP 200) and
`status: "unavailable"` on every failure path (HTTP 503) — `"ok"` is the
*liveness* route `/api/health`. A healthy production API would therefore have
been reported as `api_ready = fail` (warning, "API readiness is unhealthy") on
every tick: a permanent false failure, one admin alert on the first tick and a
"resolved" notice on every cooldown cycle, plus a red job whenever the report
could not be delivered.

**Root cause.** The predicate was written from the liveness payload and inlined
in `run-checks.mjs`; the unit test in `lib.test.mjs` copied the same inline
lambda and fed it a synthetic `{ status: "ok" }` body, so it pinned the wrong
contract instead of catching it. Nothing compared the prober with the actual
route (`apps/api/src/routes/health.ts`).

**Fix (smallest safe change — probe only; the API, its routes, the workflow
file, delivery logic and all settings are untouched).**

| layer | change |
|---|---|
| `scripts/monitoring/lib.mjs` | new exported `READINESS_OK_STATUS = 'ready'` and `validateReadiness(body)` — the single readiness predicate (rejects non-object bodies and any `status` other than `"ready"` with a short reason that never echoes the body) |
| `scripts/monitoring/run-checks.mjs` | probes readiness with `checkHttp(apiUrl, { validate: validateReadiness })`; the inline `=== 'ok'` lambda is removed |
| `scripts/monitoring/lib.test.mjs` | readiness tests now drive the production predicate: `status: "ready"` → pass; `status: "ok"` (liveness) → `fail`/warning "unhealthy"; HTTP 503 `unavailable` → `http_status`; HTTP 200 `unavailable` (proxy-rewritten), missing/wrong-cased/wrong-key status, non-JSON and empty bodies → `validation` failure; timeout → `fail`/critical "unreachable"; plus a wiring pin asserting `run-checks.mjs` uses `validateReadiness` and contains no inline `status === 'ok'` |
| §8.1 / §8.2 (this document) | the documented rule now states the real contract |

**Semantics preserved.** A 503 is still rejected first as `http_status`; the
body check additionally rejects a wrong `status` that arrives with HTTP 200
(e.g. behind a proxy or a mis-pointed `API_READY_URL`). Downstream evaluation,
the report schema, `AdminAlertService`, delivery and the workflow's read-only
permissions are unchanged.

**Verification.** `npm run test:monitoring-scripts` (all prober tests) and the
wiring pin pass; typecheck and lint pass. The Monitoring workflow was **not**
dispatched and production was not touched while preparing this change; the
first live confirmation is the first scheduled or manually approved run after
merge, which should report `api_ready=ok` against the healthy production API.

## 17. Checkpoint — 2026-12-05: external triggering of the prober (schedule delivery unreliable)

**Observation.** Since registration (2026-12-05 12:05 UTC) the Monitoring
workflow received **no** `schedule` tick; the repository's only scheduled run
of any workflow (the Neon backup) arrived 8 h 15 m late. The first Monitoring
run ever was the manually dispatched run `47560791333` (19:38 UTC, all six
checks `ok`). GitHub does not surface dropped ticks, so "no run" is the only
symptom.

**Change (repository only; inert until the owner completes the setup).** A
dependency-free Cloudflare Worker on the Free plan
(`infra/scheduler/worker.mjs`, `wrangler.toml`, `README.md`) now exists to
dispatch this workflow via `workflow_dispatch` every 10 minutes from outside
GitHub and to `GET /api/health` on the Render free instance so its in-process
workers keep running. The `schedule:` entry remains as a fallback. Rationale,
permissions, verification and the Render analysis are in
[`operations-scheduling.md`](./operations-scheduling.md). Nothing in this
document's §8 changes: the prober, its report endpoint and its alert path are
untouched.

**Consequence for §14 (limitations).** "GitHub may delay scheduled runs" is
now mitigated rather than merely documented — once the Worker is deployed by
the owner, a 10-minute cadence no longer depends on GitHub's scheduler.

## 18. Checkpoint — 2026-12-06: account e-mails (password reset, e-mail verification)

Password-reset and e-mail-verification mail is rendered by
`packages/core/src/notifications/account-emails.ts` (text + responsive HTML)
and sent by `AccountEmailSender` through the **same registered e-mail
adapter** as every other mail (Resend HTTPS when `RESEND_API_KEY` is set,
SMTP otherwise). Two adapter additions: `MessagePayload.html` is forwarded to
Resend as the `html` alternative when present (SMTP ignores it), and
`ResendEmailConfig.baseUrl` (default `https://api.resend.com`) exists for the
local test stub only — production boot refuses a custom value.

Differences from alert mail, by design:

- **no outbox row, no `message_deliveries` row** — the rendered body contains
  a bearer token and must not be persisted; the message is sent in process
  right after the HTTP response, with one retry (`retryable`/`timeout`) under
  the same `Idempotency-Key`;
- **the provider's answer never changes the HTTP result** (a generic
  forgot-password response must not leak delivery outcomes) and is never
  overstated: `unavailable` when no adapter is configured, `failed` when the
  provider rejected or stayed unreachable — never "delivered";
- a failed send leaves exactly one valid token row, so the account state is
  consistent and the user can request another link after the 60 s cooldown;
- **the link carries the token in the URL fragment** (`#token=…`), never in
  the query string, so it cannot appear in hosting access logs, `Referer`
  headers, analytics or link-scanner fetches;
- **post-response work is tracked** (`BackgroundTasks`, `apps/api/src/
  background-tasks.ts`) and drained by the API's `onClose` hook — bounded by
  `min(2 × email timeout + 1 s, 20 s)`, inside Render's 30 s shutdown window —
  so the Render `SIGTERM` shutdown path does not
  drop a mail that was promised just before a deploy. The forgot-password
  route answers its generic body *before* the lookup/mint/mail run, which is
  what makes its timing independent of account existence.

Log lines (secret-free by construction; no recipient, no token, no provider
error text):

```
[account-email] delivered template=account.password_reset.v1 user=<uuid>
[account-email] failed category=retryable|timeout|permanent|unavailable template=account.email_verification.v1 user=<uuid>
[account-email] unavailable template=account.password_reset.v1 user=<uuid>
```

Operational signals: `unavailable` on a host that should send mail means the
e-mail adapter is not registered (missing `RESEND_API_KEY`/`NOTIFICATION_FROM`
or SMTP settings); `failed … permanent` in a cluster points at the sender
domain or the recipient. The essential 0041 notifications `password_changed`
(after a reset) and `account_verified` (first verification) continue to flow
through the normal outbox. Full write-up: [account-recovery.md](./account-recovery.md).

## 19. Checkpoint — 2026-12-08: Monitoring #9 (`backup_schedule` false alarm)

**Symptom.** Monitoring run #9 (run `48007399487`, commit `4d5990e`, schedule,
2026-12-08T07:03:52Z) failed. The "Probe and report" step (07:04:08–07:04:10Z)
logged:

```
[monitoring] MONITORING_API_URL / MONITORING_REPORT_TOKEN not set — report not delivered to the API
[monitoring] website=ok api_ready=ok backup_schedule=missed backup_workflow=ok backup_r2_upload=ok backup_rehearsal=ok
[monitoring] direct fallback: failing checks present but no provider/recipient secrets are configured
[monitoring] failing checks could not be reported anywhere — failing the job as a last-resort signal
##[error]Process completed with exit code 1.
```

**What was *not* wrong.** The website and the API readiness contract were both
`ok`, the newest backup run (#5, 2026-12-07T10:59:48Z) concluded `success`, and
the upload/rehearsal steps inside it succeeded. No artifact was missing, the
backup itself never failed on the 8th, and alert dedupe was not involved (the
dedupe cache restored correctly from `monitoring-dedupe-47918897260`).

**Root cause — two independent defects, both on the same line of reasoning.**

1. **The grace was shorter than GitHub's own delivery latency.**
   `BACKUP_GRACE_MINUTES = 60` treated "no 02:00 run by 03:00" as a missed
   backup. The backup workflow's real runs show GitHub delivering that tick
   **hours** late or not at all: 2026-12-05 10:15 (8 h 15 m late), 12-06 09:56
   (7 h 56 m), 12-07 10:59 (8 h 59 m), and **no `schedule` run at all on
   12-08**. [operations-scheduling.md](./operations-scheduling.md) §1 already
   documented this behaviour; the constant simply did not account for it.
2. **The wrong thing was allowed to redden the prober — and, in the first
   revision of this fix, the wrong thing was allowed to silence it.**
   `run-checks.mjs`
   failed the job for *any* failing check that could not be delivered. That
   made a secondary fact ("GitHub skipped a tick") produce the strongest
   possible signal, and on this repository `MONITORING_REPORT_TOKEN` and every
   direct-send secret are unset, so the exit code was the *only* effect — with
   nothing delivered, and the owner already receiving GitHub's own failed-run
   e-mail for backup failures.

**Why runs #4 and #7 failed the same way.** With `0 2 * * *` and a 60-minute
grace, the prober declares `missed` from 03:00 UTC. Runs #4 (03:03Z),
#7 (03:00Z) and #9 (03:00Z) were the only probe runs that landed inside
03:00–11:00 UTC — exactly the hours in which GitHub had not yet delivered the
tick. Every run after ~11:00 UTC saw that day's run and passed. The failure was
a **time-of-day** effect, not a regression in a commit: Monitoring #9's code was
byte-identical to #8's.

**Change.**

- `BACKUP_GRACE_MINUTES` 60 → **600** (late-start deadline 12:00 UTC), with the
  rationale in `lib.mjs`. The `backup_schedule = missed` alert is **unchanged**;
  it is simply no longer raised for a delay GitHub routinely produces.
  **Why 600 minutes is the right size.** It is sized against GitHub's observed
  delivery behaviour, not against the recovery target. The backup ticks on
  12-05/06/07 arrived at 10:15, 09:56 and 10:59 UTC, so a deadline before noon
  would have kept failing on days when nothing was actually wrong; a deadline
  after noon would start eating into the actionable part of the day. At 12:00
  UTC a skipped 02:00 tick is detected with the rest of the working day still
  available to take manual action before the next expected tick, and
  `backup_schedule` re-reports `missed` on **every** probe until it is
  resolved, so the longer window costs no recovery time.
  The comparison is against a **proposed** RPO, not an agreed guarantee: the
  24-hour target in
  [neon-backup-recovery.md](./neon-backup-recovery.md) §5 (restated in §7.5)
  is headed "proposed targets (to be confirmed by the owner)" and remains
  unratified. The grace therefore does not rely on it — it relies on the
  deadline leaving a working day to act.
- `pending` now reads "Backup not yet late" (02:00 plus nine hours is not
  "not yet due").
- New `jobFailureDecision()` in `lib.mjs`, with one rule and one exception:
  **a failing check never passes silently.** Any failing check whose report was
  not confirmed delivered fails the job — `website`, `api_ready` and
  `backup_*` alike. `backup_*` failures are *labelled* advisory and keep the
  run green **only** when delivery is confirmed (`reported`). Delivery is
  confirmed by an API response or by a direct send no provider refused;
  `sendDirectFallback()` now reports `rejected`, so a refused send can never be
  mistaken for a delivery, and an enabled-but-unconfigured fallback (exactly
  today's production state) is not delivery either. The first revision of this
  fix made `backup_*` advisory unconditionally, which could have turned a real
  missed backup silently green; the owner rejected that and the tests now pin
  the stricter rule.

**Tests.** `npm run test:monitoring-scripts` — `lib.test.mjs` pins the 10-hour
deadline, the reworded `pending` title and the exit-code split (including the
exact 2026-12-08T07:04:08Z probe replayed against the real run list);
`run-checks.test.mjs` runs the real script as a child process with a scripted
`fetch` and a frozen clock to assert the **actual exit status** for the #9
scenario (0), a genuinely missed backup (0 + advisory), a failed backup run
(0), unreadable run metadata (0), and a down API or website (1). A dedicated
suite covers the delivery matrix — **both** configured and unconfigured
reporting: unconfigured + missed backup → 1, unconfigured + failed backup run →
1, API report refused (HTTP 503) → 1, direct-send refused by the providers → 1,
report accepted by the API → 0 + advisory, direct send delivered → 0 +
advisory. Mutating any one guarantee (backups advisory when unreported, a
refusal counted as delivery, an unconfigured fallback counted as delivery,
delivery never excusing the run, grace back to 60) fails 7–8 tests.

**Not changed.** No workflow trigger, no secret, no production setting, no
backup run and no scheduler. The missed-backup *detection* is untouched; only
its timing and its blast radius on the prober's exit code changed.

### 19.1 Open operational issue (unresolved, not caused by the code fix)

> **Correction, 2026-12-08T13:05Z (evidence-based, supersedes three rows below):** the 2026-12-08 02:00 tick **was delivered — late**. Run `48063757078` started 2026-12-08T12:50:20Z on commit `75fe4a1` and concluded `success` (55 s): dump, encrypt + byte-verify, R2 upload + download-verify, **recovery rehearsal into an isolated PostgreSQL (schema + data checks)**, retention and the optional dead-man's-switch success ping all passed. The rows below marked *superseded* were accurate when written and are retained for the incident record. The conclusion that an operational issue persists is **unchanged**: the cadence problem (GitHub `schedule:` delivering 8–11 h late or not at all) and the unconfigured alerting path both remain.

**Status: unresolved and deliberately untouched.** The 2026-12-08 gap is a real
missing backup, not a monitoring defect. This change makes sure it is
**reported**, not that it is fixed.

| Fact | Value |
|---|---|
| Last backup run in the repository | ~~#5, 2026-12-07T10:59:48Z~~ **Superseded: run `48063757078`, 2026-12-08T12:50:20Z, `success` — full pipeline green incl. rehearsal.** |
| Backup runs expected since | 1 per day at `0 2 * * *` → 12-08 and every day after |
| 12-08 `schedule` delivery | ~~**none** — no run was created~~ **Superseded: no run until 12:50:20Z — i.e. ~10 h 50 m late, well past the 12:00 missed-deadline.** |
| Backup workflow state | `active` (not disabled) |
| Newest restorable archive as of this writing | ~~2026-12-07 — more than 24 h old and aging~~ **Superseded: 2026-12-08T12:50:20Z.** The exposure statement stands for the general case: any day the tick does not arrive, the newest restorable point ages unboundedly, and nothing in this change creates or repairs backups. |
| Recovery target in force | **None, formally.** The 24 h RPO in [neon-backup-recovery.md](./neon-backup-recovery.md) §5 / §7.5 is a *proposed* target still awaiting the owner's confirmation; treat the current exposure as "at least a day of data, unbounded while ticks keep being dropped", not as a met objective. |

What this means operationally:

1. **`backup_schedule` will read `missed` from 12:00 UTC on 2026-12-08** and on
   every day the tick does not arrive. With reporting unconfigured (today's
   state — `MONITORING_REPORT_TOKEN` and `ADMIN_ALERT_*`/provider secrets are
   unset) that now means **the Monitoring run goes red**, which is the intended
   last-resort signal. It will keep failing until either the backup runs or a
   reporting path is configured.
2. **Nothing in this change triggers, reruns or repairs the backup.** No
   `workflow_dispatch` was issued, no scheduler was activated and no secret or
   production setting was touched, by explicit instruction.
3. **The root cause of the 12-08 delivery gap is not yet known.** Candidates,
   in the order worth checking: GitHub scheduling delay/drop (documented at
   high load; the 12-05/06/07 ticks were already 8 h late — see
   [operations-scheduling.md](./operations-scheduling.md) §1), the 60-day
   inactivity rule (not yet reached), and the workflow being disabled at the
   repository level (it is not — `state: active`).
4. **Owner action required, outside this repository:** decide whether to
   dispatch one backup run manually to close the gap, and whether the external
   scheduler (`infra/scheduler/`, still inert) should be activated so backups
   stop depending on GitHub's `schedule` delivery. Both are operational
   decisions with cost implications (Neon egress, R2 storage) and are listed
   here rather than taken.

## 20. Checkpoint — 2026-12-09: admin-alert severity fix (#188) and the controlled fire

### 20.1 Defect and fix

**Symptom (owner-observed, 2026-12-09).** A controlled test FIRE was posted
to the API with a failing `website` check and `severity: critical`. The API
answered `deliveries=1`; the owner's delivery records show the job accepted
by Resend (**HTTP 200**) and the alert e-mail **received** — but it rendered
`[INFO][DOWN]`. The `admin_alert_states` row and the API response both
carried `critical`.

**Root cause.** `AdminAlertService.applyCheck()` computes the incident
severity, persists it and returns it — but the `enqueue()` call spread only
`{ ...state, consecutive_failures, incident_count }`, dropping `severity`.
`enqueue()` then rendered `kind !== 'resolved' ? state.severity : 'info'`,
i.e. the **pre-update row's** severity — `info` for rows seeded by the
healthy (`ok`) probes introduced in #187. The `REPEATED` escalation path
shared the same call site, so a `repeated → critical` escalation could also
render an outdated severity.

**Fix (PR #188, merged 2026-12-09T07:29:58Z, merge commit
`a26a440335d0ff0e87d4fc9dd6b336650733c90a`).** The enqueued state now spreads
the freshly computed `severity`. One line at the single call site covers
both `fired` and `repeated`. RESOLVED notices remain `[INFO][RESOLVED]`
by design. No state-machine, cooldown, threshold, DB or schema change; the
`monitoringReportSchema` payload was not touched (that was #187). Regression
test (embedded Postgres, real `AdminAlertService`): subject, e-mail body
(`Severity: …`), `data.severity` and the WhatsApp template parameters agree
on the computed severity for critical/warning/repeated/resolved scenarios.
PR head `bb5e91b`; CI on the merge commit `48252502225` **success** (`test` +
`e2e`); Vercel status **success**. Arena review recorded as APPROVE verdict
(COMMENTED state — GitHub refuses self-approval).

**Deployment honesty.** The API-side fix runs on Render; Render reports
nothing to GitHub and no dashboard is accessible from the verification
environment, so the Render deployment of `a26a440` is **unverified**. The fix
has **not been observed delivering a post-fix alert** — no controlled fire
has been authorized since the merge. A monitoring-probe `schedule` run on
`a26a440` (`48367590954`, 2026-12-09T17:55Z) concluded `success`, which is
consistent with the probe working on the merged tree; it says nothing about
the API's deployment state.

### 20.2 The controlled fire / restore sequence (owner-run, 2026-12-09)

| Step | Owner action | API response | State afterwards |
| --- | --- | --- | --- |
| Seed | healthy probes (post-#187) for the monitored keys | `ok` ingested; rows seeded `severity=info` | `admin_alert_states` rows `ok`/`info` |
| FIRE | controlled test report, failing `website`, `severity=critical` | `deliveries=1` | `website` → `firing`, `severity=critical`, `consecutive_failures=1` |
| Delivery | — | — | Resend **HTTP 200**; **e-mail received**; subject rendered `[INFO][DOWN]` (the #188 defect); body/payload severity likewise `info` |
| RESTORE | follow-up report intended as the healthy `website` check | `resolved=[]`, `suppressed=[website]` — the payload was **not** an `ok` `website` check; the deterministic suppression rule meant the failing check was re-posted as a new failing evaluation | `website` stays `firing`, `consecutive_failures=2` |
| Recovery | **not performed** — requires a validated `ok` report for `website` via the normal monitoring path (or a brokered maintenance intervention); RESOLVED e-mail will then fire (no cooldown on the `ok` path) | — | still `firing` |

Arena did not send, post or dispatch any of this; all production actions were
owner-run. **Consequences:** the transport (enqueue → worker → Resend HTTPS →
named inbox) is **evidenced end-to-end on the API path**; the *content* was
wrong until #188; recovery is pending. Direct-fallback delivery (prober →
provider direct sends when the API report path fails) has **never been
exercised** — it is disabled-by-default and unproven; acknowledgment
ownership is unnamed; both are open gates ([launch-evidence.md](./launch-evidence.md)
F2b/F2c). WhatsApp remains unproven and unconfigured for admin alerts.

### 20.3 What this does NOT close

Not closed: not `website` recovery, not backup-freshness alerting end-to-end
(D5 stays OPEN), not scheduled-run reliability (no post-#189 scheduled run
observed; §8.1), not Render verification (C4), not Neon/R2/restores, not any
legal, Paystack or licensing gate. It records the delivery evidence and the
pending state; the actionable items remain with the owner.

