# Account data-request fulfillment (export / deletion)

**Status: PROPOSED PROCEDURE — 2026-12-08; not counsel-approved, not implemented.**
Today the platform captures the *request* and nothing more:
migration `0043_legal_consents_and_data_requests.sql` created
`account_data_requests(id, user_id, kind, status, requested_at, requested_ip,
user_agent, decided_at, decision_note, completed_at)` with a transition guard;
signed-in users file and cancel requests at `POST /api/users/me/data-requests[...]`;
every call is audited (`account.export_requested`, `account.deletion_requested`,
`account.data_request_cancelled`). **There is no export payload endpoint and no
deletion execution path.** Fulfillment is a manual operator procedure. This
document defines that procedure and the decisions counsel must still make.

Related: [legal-consent-and-data-requests.md](./legal-consent-and-data-requests.md)
(Batch A scope, legacy-account caveat) · [launch-evidence.md](./launch-evidence.md)
row A7 · [support-and-operations.md](./support-and-operations.md) §3.

## 1. What exists (verified on disk, `e38ce31`)

- `POST /api/users/me/data-requests` — file an `export` or `deletion` request;
  audited; request **only**; nothing is exported or deleted by the call.
- `GET /api/users/me/data-requests` — the requester's own history.
- `POST /api/users/me/data-requests/:requestId/cancel` — cancel while `pending`.
- `GET /api/users/me/legal-documents` — newest-first list of accepted documents.
- Tables: `account_data_requests` (+ transition trigger
  `account_data_requests_transition_guard()`), `user_legal_consents`
  (insert-only-ish; UPDATE refused by trigger), `users.deleted_at`
  (soft-delete column; **not** wired to a deletion executor).

## 2. What does not exist (the gap)

- No `GET …/export` returning account data; no bundle format; no delivery path.
- No deletion executor (soft-delete + anonymization orchestration does not
  exist); no retention/carve-out implementation for billing or audit data.
- No SLA, no completion path, and today's `account_data_requests.status` can
  reach `approved → completed` **only by hand in SQL** (by whoever holds the
  production `DATABASE_URL` — the owner). There is deliberately no HTTP surface.
- No sub-processor data-flow mapping for exports (e.g. does an export include
  notification delivery history? payment metadata?).

## 3. Proposed fulfillment procedure (owner + counsel to ratify)

### 3.0 Common steps

1. **Triage:** find pending requests — owner query:
   `SELECT id, user_id, kind, requested_at FROM account_data_requests WHERE status='pending' ORDER BY requested_at;`
   (listed in the runbook proposal at the end of this document).
2. **Verify identity:** the request must come from the account holder. The
   request row carries `requested_ip`/`user_agent`; correlate with the
   account's recent session history. If in doubt, ask the requester (via the
   support mailbox) to confirm from the registered address, or fail the
   request with a decision note — never fulfill on weak signals.
3. **Decide:** owner approves/rejects via the SQL transition (below). Record a
   `decision_note` (why, and who). Every decision is manual and visible to the
   owner alone; there is intentionally no API verb for this.
4. **Execute** (per kind), **then** mark `completed` (SLA proposal: export
   ≤ 30 days; deletion ≤ 30 days; acknowledgment ≤ 2 business days).

### 3.1 Export

Manifest (proposed; counsel to amend): profile (email, created_at),
strategy definitions, alert/notification history metadata, session list
(active sessions, device hints), subscription state and
`billing_verified_transactions` **metadata** (dates, GHS amounts, references —
never raw provider secrets), consent history, data-request history.
**Never include:** password hashes, session tokens, `CLIENT_IP_SIGNING_SECRET`
or any secret, other users' data, internal operator notes.

Execution v1: the owner produces the bundle out of band (read-only SQL dump of
the listed tables for the one `user_id`, JSON per table, encrypted archive),
delivers via an agreed out-of-band channel (e.g. an expiring, single-recipient
link or a reply-to the registered address with the archive attached
encrypted), then marks the request `completed`. No code change is required
for v1; this is why fulfillment is possible before an export endpoint exists.

### 3.2 Deletion

Order of operations (proposed):

1. **Legal retention check, in order:** (a) active subscription or pending
   cancellation/dispute → **block deletion** until subscription is cancelled
   and the paid period has lapsed or the dispute is resolved (counsel to
   confirm); (b) `billing_verified_transactions` — retain under financial/
   tax record rules (counsel to state the period; flag rows, do not delete);
   (c) audit rows (`account.*`, activation, consents) — retain or tombstone
   per counsel; (d) everything else is deletable/anonymizable.
2. **In-app effects (immediate):** revoke all sessions for the user; mark
   `users.deleted_at = now()`; scrub direct identifiers (email → tombstone
   `deleted+<id>@veltrixeye-tombstone.invalid` or per counsel standard; name → null;
   IP/user_agent history → pseudonymize per retention class).
3. **Provider/portability note:** confirm whether any third party holds PII
   that triggers separate deletion duties (Resend contact lists, WhatsApp
   numbers, Paystack customer profile) — owner action; log outcomes.
4. **Completion:** mark the request `completed`; append decision note summarizing
   what was deleted vs retained and why; notify the requester via the support
   mailbox that deletion is complete with retained-categories listed in general
   terms.

What is **never** done by hand: editing billing evidence rows, deleting consent
or audit rows outside counsel's written carve-outs, or tombstoning with a
reversible value.

### 3.3 Edge cases

- **Legacy account (no consent rows):** fulfillment proceeds; note the absence
  in the decision note; do not backfill consent records.
- **Deletion while subscribed:** block per §3.2(1a) until lapse; communicate
  via the mailbox; the subscription must be cancelled first (self-service).
- **Export-after-deletion:** refused; decision note explains.
- **Repeat/abusive requests:** rate-limit by judgment; counsel to define an abuse
  policy; never silently ignore.
- **Data-request by non-account holder:** reject with decision note; nothing
  disclosed.

## 4. Decisions counsel must make (before this SOP can be adopted)

1. Retention periods for billing evidence, audit ledger, consent ledger.
2. Anonymization standard (tombstone format; whether `deleted_at` alone
   suffices; whether analytics rows survive).
3. Export manifest scope (does §3.1 miss anything material? may exports include
   content the user authored?).
4. Identity verification method for out-of-band requests.
5. SLA (30 days proposed) and the completion definition per kind.
6. Whether deletion requires a cooling-off window before irreversible scrub.
7. Sub-processor implications of exports (does any recipient act as a
   processor requiring its own DPA?).
8. The legacy-account question (re-consent vs exception) — see
   [legal-consent-and-data-requests.md](./legal-consent-and-data-requests.md) §7.A.

## 5. Operator cheat-sheet (SQL against production)

```sql
-- Pending queue
SELECT id, user_id, kind, requested_at
  FROM account_data_requests
 WHERE status = 'pending'
 ORDER BY requested_at;

-- Approve / reject (transition trigger enforces legal moves)
UPDATE account_data_requests SET status = 'approved', decided_at = now()
 WHERE id = $1 AND status = 'pending';
UPDATE account_data_requests SET status = 'rejected', decided_at = now(), decision_note = $2
 WHERE id = $1 AND status = 'pending';

-- Mark completed after execution
UPDATE account_data_requests SET status = 'completed', completed_at = now()
 WHERE id = $1 AND status = 'approved';
```

Runbook adjunct: the weekly 9-question operator check (`SELECT kind, status,
requested_at FROM account_data_requests WHERE status IN ('pending','approved')
ORDER BY requested_at;`) is a candidate runbook entry once the owner fixes the
cadence. Until counsel ratifies §4, **every transition here is the owner's, not
this repository's.**
