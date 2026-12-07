# Legal consent records and account data requests (Batch A, migration 0043)

Scope of this batch: **capture** and **request** groundwork. It adds durable
records and authenticated, audited request endpoints. It does **not** delete
anything, generate exports, decide retention, or change the approval status of
the legal documents.

Column names below are the ones in `packages/core/src/db/migrations/0043_legal_consents_and_data_requests.sql`;
response fields are the ones in `DataRequestDto` / `LegalConsentDto`
(`packages/contracts/src/legal.ts`).

## 1. Legal consent at registration

| What | Where |
|---|---|
| Document version identifiers | `LEGAL_DOCUMENT_VERSIONS` in `packages/contracts/src/legal.ts` — both documents carry the placeholder `DRAFT-2026-12-07.1` until approved texts exist. The `DRAFT-` prefix is deliberate and is surfaced in the UI; nothing here represents a draft as approved (`LEGAL_COPY_STATUS.approved` is unchanged). |
| Request contract | `registerSchema` requires `acceptedLegalVersions: { terms, privacy }` (strict object). The API additionally requires both values to equal the **current** versions; otherwise `400 invalid_input` with "The Terms of Use or Privacy Notice were updated. Please review the current versions…". The check runs **before** the duplicate-email check and before any row is written. |
| Storage | `legal_document_consents(id, user_id, document ∈ {terms, privacy}, version, accepted_at = database clock, ip inet, user_agent, source ∈ {registration, reconsent})`, unique on `(user_id, document, version)`. Rows are inserted **inside the registration transaction**, so an account and its consent record exist together or not at all. |
| What the database blocks | Every **UPDATE** (`append_only_guard()`, BEFORE UPDATE, SQLSTATE `55000`); a version or document outside the CHECK lists; a second identical `(user_id, document, version)` row. A new document version is a new row, never an edit. |
| What the database does **not** block | **DELETE.** Rows are removed by `ON DELETE CASCADE` when the account row is deleted, and a role with DELETE privilege can remove a row by direct SQL. The application has no delete or update path on this table. See §6. |
| Reading | `GET /api/users/me/legal-consents` (session required) returns `{ document, version, acceptedAt }` for the caller only — no IP or user agent. |
| UI | The register page has one required checkbox naming both documents and the versions to be recorded, with links to the same legal pages (new tab, `noopener`). The legal pages show their version identifier. Submit is blocked client-side until ticked; the server gate is the control. |
| Legacy accounts | Accounts created before 0043 have no consent rows. They keep working; Settings says no acceptance is on record. **Re-consent for existing accounts is not built** — consequences and a proposed approach in §7.A (owner/legal decision). |

The consent record is described as a fact in the Privacy Notice draft
("What the platform records"). No legal text was written or approved here.

## 2. Account data requests (export / deletion)

A request is a **record for an operator**. No endpoint exports or deletes data,
and there is no background job that acts on requests.

| Endpoint | Rate limit | Behaviour |
|---|---|---|
| `POST /api/users/me/data-requests` `{ kind: "export" \| "deletion" }` | 5/hour per account | Creates a `pending` request. A second **open** (pending/approved) request of the same kind → `409 conflict`. `userId` cannot be supplied; identity is the session. |
| `GET /api/users/me/data-requests` | global | The caller's requests, newest first, at most 50. |
| `POST /api/users/me/data-requests/:requestId/cancel` | 10/hour per account | Withdraws the caller's **pending** request (`cancelled`). Another user's id → `404` (existence is not revealed); non-pending → `409`; malformed id → `400`. |

Storage: `account_data_requests(id, user_id, kind, status, requested_at, requested_ip, user_agent, decided_at, decision_note, completed_at)`.

Database-level rules (`account_data_requests` constraints and the
`account_data_requests_transition_guard()` trigger):

- partial unique index: one `pending`/`approved` request per `(user_id, kind)` — race-safe;
- identity columns (`user_id`, `kind`, `requested_at`, `requested_ip`, `user_agent`) are immutable;
- allowed transitions: `pending → approved | rejected | cancelled`, `approved → completed | rejected`;
- `rejected` requires `decision_note` + `decided_at`; `approved` requires `decided_at`; `completed` requires `completed_at`; `cancelled`/`pending` carry neither;
- every call is audited (`account.export_requested`, `account.deletion_requested`, `account.data_request_cancelled`) with the acting user, IP and user agent;
- as with consent rows, DELETE is not blocked: rows go with the account (`ON DELETE CASCADE`); the application has no delete path.

Responses expose only `{ id, kind, status, requestedAt, decidedAt, decisionNote, completedAt }`.

Settings → **Your data & privacy** shows the accepted document versions and the
person's requests; filing a request takes two clicks (request → confirm), and a
pending request can be withdrawn. The copy states only what this build does:
nothing happens automatically.

**Operational gap (owner decision, §7.B):** nothing tells an operator that a
request exists. Until a visibility mechanism is adopted, a request stays
`pending` unnoticed.

## 3. Operator procedure (out of band, owner-authorised only)

There are **no operator endpoints**. Until an authorised procedure exists,
every request stays `pending` — that is the intended state, not a backlog to
clear. When the owner authorises handling, the only moves the schema permits are:

```sql
-- after identity/ownership checks defined by the owner's procedure
UPDATE account_data_requests SET status = 'approved', decided_at = now()      WHERE id = $1 AND status = 'pending';
UPDATE account_data_requests SET status = 'rejected', decided_at = now(), decision_note = $2 WHERE id = $1 AND status = 'pending';
UPDATE account_data_requests SET status = 'completed', completed_at = now()   WHERE id = $1 AND status = 'approved';
```

`completed` for a **deletion** request must not be set until an account-deletion
procedure exists, has been reviewed against retention obligations (audit log,
billing/payment evidence, notification deliveries) and has been authorised. This
repository has no such procedure; setting the status does not delete anything.

## 4. Open decisions (owner / legal — not taken here)

1. Approved Terms/Privacy versions and their identifiers (replace the `DRAFT-` placeholders; a change makes new registrations record the new version — existing rows are never rewritten).
2. Whether, when and how existing accounts are asked to re-consent (`source = 'reconsent'` is reserved for it; no flow is built) — assessment in §7.A.
3. Identity verification for data requests, who may action them, and how they find out a request exists — assessment in §7.B. No response or completion deadline is set anywhere in this build.
4. Retention obligations per data category and the deletion procedure that follows from them.
5. Export format and delivery channel.
6. Whether direct `DELETE` on `legal_document_consents` should be blocked for the application role — proposal in §6, **not implemented**.

## 5. Migration

`0043_legal_consents_and_data_requests.sql` is forward-only and additive: two
new tables, their indexes, check constraints and two triggers. No existing
table or row is altered, so the rollback implication is "stop writing and
reading the new tables"; the tables can be dropped only by a new, reviewed
migration. The migration readiness check reports `applied = expected = 43`.

## 6. Deletion semantics of the consent record (verified against the schema)

`append_only_guard()` is a generic trigger function that raises `55000` for
whatever operation it is attached to. Other tables attach it as
`BEFORE UPDATE OR DELETE`; on `legal_document_consents` it is attached as
**`BEFORE UPDATE` only**. Verified behaviour (pinned in
`packages/core/test/legal-consents-and-data-requests.test.ts`):

| Operation on `legal_document_consents` | Result |
|---|---|
| `INSERT` inside registration | allowed (CHECK lists + unique index apply) |
| `UPDATE` (any column, any role) | **refused** — `55000 this table is append-only: UPDATE is not allowed` |
| `DELETE` by direct SQL | **not refused** — a role with DELETE privilege can remove a row |
| `DELETE FROM users` | cascades: the account's consent rows **and** data requests are removed (so an account erasure stays possible) |
| From the application | no path: no `DELETE`/`UPDATE` on the table in `apps/api/src` or `packages/core/src`; `LegalConsentService` is read-only |

So the accurate statement is: **the record cannot be edited; it can be deleted
by a privileged SQL role, and it is deleted with the account.** Blocking DELETE
outright (the `BEFORE UPDATE OR DELETE` form used elsewhere) would **break
account erasure**, because the cascade is itself a DELETE — that is why it was
not done.

### Proposal — not implemented, owner decision

If direct deletes by the application should be made impossible while erasure
stays possible, a new migration could add a `BEFORE DELETE` trigger on
`legal_document_consents` that allows the delete only when the parent account
row is already gone (during a cascade the `users` row is deleted before the
child rows) and raises `55000` otherwise. Implications to weigh:

- Account erasure keeps working unchanged (cascade).
- An approved retention procedure that must remove consent rows **without** deleting the account would be blocked until a reviewed migration changes the guard.
- It is a guard against the application role, not against a database owner: `TRUNCATE`, `ALTER TABLE … DISABLE TRIGGER`, dropping the trigger and superuser access bypass it. Revoking `DELETE` from the application role is an alternative with the same caveats, and it only has an effect if the application does not connect as the table owner.
- A detection-only alternative (an `AFTER DELETE` trigger that writes an `audit_events` row) gives evidence of a deletion without blocking anything, but would also log the erasure cascade — whether that is wanted is a retention question.

No retention period or legal basis is asserted here; the decision belongs to the owner after legal review.

## 7. Assessments for the two open medium findings (proposals — nothing implemented)

### A. Legacy accounts have no consent record

**Consequences.** For every account created before 0043 there is no evidence of
which document version was accepted — not because it was lost, but because it
was never recorded. The registration gate only covers new accounts. Settings
shows the honest state ("No acceptance is on record for this account"). Nothing
is back-filled: inserting rows for existing users with an `accepted_at` in the
past would fabricate evidence and must not be done.

When approved documents replace the drafts, **all** users — existing and new —
will need to accept the approved versions; new registrations will record them
automatically, existing users will not unless a re-consent flow exists. Until
then the legal effect for existing accounts is a question for counsel; this
document takes no position.

**Proposed safe approach (owner/legal decision required before build).**

1. Build re-consent **before** the approved texts are published, so one acceptance flow covers the real versions rather than the placeholders.
2. On sign-in (and on any authenticated request while outstanding), if the user has no `legal_document_consents` row for the current versions, require acceptance: show both documents with their version identifiers, record a new row with `source = 'reconsent'`, the request's IP and user agent (the table already supports multiple versions per user).
3. Decide the gating strength with counsel (block the app until accepted vs. prompt only). Blocking is the stronger control; prompting risks requests from users who never saw the approved text.
4. Do not set `accepted_at` to anything but the actual acceptance time; do not pre-tick the box; keep the same server-side "must equal current versions" rule.

### B. Pending data requests have no operator visibility

**Operational risk.** A request is created only as a row plus an audit event.
No endpoint lists other users' requests (by design — there is no operator role in
the schema), nobody is notified, and nothing surfaces the row. A deletion or
export request can therefore sit `pending` indefinitely without anyone knowing;
the user sees "pending" and has no reason to think it was missed. Until a
mechanism exists, the Settings copy ("nothing happens automatically") is
accurate, but the feature should not be announced to users as a working
process.

**Minimum safe approach (owner decision required).**

1. **Zero-code baseline:** a documented read-only check the owner runs on a chosen cadence — `SELECT kind, status, requested_at FROM account_data_requests WHERE status IN ('pending','approved') ORDER BY requested_at;` — added to the runbook once the owner fixes the cadence (no cadence is set here).
2. **Notification on creation (small change, needs one new setting):** send an e-mail to a named internal mailbox through the already-integrated Resend provider when a request is created — containing only the request id, kind and user id, never e-mail content or exports. The request must still be recorded if the notification fails; the failure must be logged and audited. Requires a new environment variable (a production setting change → owner authorisation).
3. **Not recommended now:** an operator HTTP endpoint. It would need an operator role, authorisation design, rate limiting and audit that do not exist; an unauthenticated or role-less endpoint would expose private data. If operator tooling is wanted later, it is its own reviewed change.

No deadline for acting on a request is set or implied by this build.
