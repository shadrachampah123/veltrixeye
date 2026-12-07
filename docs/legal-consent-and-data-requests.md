# Legal consent records and account data requests (Batch A, migration 0043)

Scope of this batch: **capture** and **request** groundwork. It adds durable
records and authenticated, audited request endpoints. It does **not** delete
anything, generate exports, decide retention, or change the approval status of
the legal documents.

## 1. Legal consent at registration

| What | Where |
|---|---|
| Document version identifiers | `LEGAL_DOCUMENT_VERSIONS` in `packages/contracts/src/legal.ts` — both documents carry the placeholder `DRAFT-2026-12-07.1` until approved texts exist. The `DRAFT-` prefix is deliberate and is surfaced in the UI; nothing here represents a draft as approved (`LEGAL_COPY_STATUS.approved` is unchanged). |
| Request contract | `registerSchema` requires `acceptedLegalVersions: { terms, privacy }` (strict object). The API additionally requires both values to equal the **current** versions; otherwise `400 invalid_input` with "The Terms of Use or Privacy Notice were updated. Please review the current versions…". The check runs **before** the duplicate-email check and before any row is written. |
| Storage | `legal_document_consents(user_id, document ∈ {terms, privacy}, version, accepted_at = database clock, ip inet, user_agent, source ∈ {registration, reconsent})`, unique on `(user_id, document, version)`. Rows are inserted **inside the registration transaction**, so an account and its consent record exist together or not at all. |
| Immutability | `append_only_guard()` (BEFORE UPDATE) refuses every UPDATE with SQLSTATE `55000`. A profile update cannot touch the table; a new document version is a new row, never an edit. |
| Reading | `GET /api/users/me/legal-consents` (session required) returns `{ document, version, acceptedAt }` for the caller only — no IP or user agent. |
| UI | The register page has one required checkbox naming both documents and the versions to be recorded, with links to the same legal pages (new tab, `noopener`). The legal pages show their version identifier. Submit is blocked client-side until ticked; the server gate is the control. |
| Legacy accounts | Accounts created before 0043 have no consent rows. They keep working; Settings says no acceptance is on record. **Re-consent for existing accounts is not built** (owner/legal decision). |

The consent record is described as a fact in the Privacy Notice draft
("What the platform records"). No legal text was written or approved here.

## 2. Account data requests (export / deletion)

A request is a **record for an operator**. No endpoint exports or deletes data,
and there is no background job that acts on requests.

| Endpoint | Rate limit | Behaviour |
|---|---|---|
| `POST /api/users/me/data-requests` `{ kind: "export" \| "deletion" }` | 5/hour per account | Creates a `pending` request. A second **open** (pending/approved) request of the same kind → `409 conflict`. `userId` cannot be supplied; identity is the session. |
| `GET /api/users/me/data-requests` | global | The caller's requests, newest first, at most 50. |
| `POST /api/users/me/data-requests/:id/cancel` | 10/hour per account | Withdraws the caller's **pending** request (`cancelled`). Another user's id → `404` (existence is not revealed); non-pending → `409`; malformed id → `400`. |

Storage: `account_data_requests(user_id, kind, status, requested_at, requested_ip, requested_user_agent, decided_at, decision_note, completed_at)`.

Database-level rules (`account_data_requests` constraints and the
`account_data_requests_transition_guard()` trigger):

- partial unique index: one `pending`/`approved` request per `(user_id, kind)` — race-safe;
- identity columns (`user_id`, `kind`, `requested_*`) are immutable;
- allowed transitions: `pending → approved | rejected | cancelled`, `approved → completed | rejected`;
- `rejected` requires `decision_note` + `decided_at`; `approved` requires `decided_at`; `completed` requires `completed_at`; `cancelled`/`pending` carry neither;
- every call is audited (`account.export_requested`, `account.deletion_requested`, `account.data_request_cancelled`) with the acting user, IP and user agent.

Responses expose only `{ id, kind, status, requestedAt, decidedAt, decisionNote, completedAt }`.

Settings → **Your data & privacy** shows the accepted document versions and the
person's requests; filing a request takes two clicks (request → confirm), and a
pending request can be withdrawn. The copy states only what this build does:
nothing happens automatically.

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
2. Whether, when and how existing accounts are asked to re-consent (`source = 'reconsent'` is reserved for it; no flow is built).
3. Identity verification for data requests, who may action them, and target response times.
4. Retention obligations per data category and the deletion procedure that follows from them.
5. Export format and delivery channel.

## 5. Migration

`0043_legal_consents_and_data_requests.sql` is forward-only and additive: two
new tables, their indexes, check constraints and two triggers. No existing
table or row is altered, so the rollback implication is "stop writing and
reading the new tables"; the tables can be dropped only by a new, reviewed
migration. The migration readiness check reports `applied = expected = 43`.
