-- 0043: Legal consent records and account data requests (Batch A).
--
-- Design notes
--   * `legal_document_consents` — one row per accepted (user, document,
--     version). It is written INSIDE the registration transaction, so an
--     account can never exist without the consent rows that created it, and
--     it is update-proof: a BEFORE UPDATE trigger refuses every change, so
--     no later profile update, admin script or bug can rewrite what a person
--     accepted. A re-acceptance after the documents change is a NEW row (the
--     uniqueness rule is per version), never an overwrite.
--     DELETE is NOT blocked, on purpose: the foreign key is ON DELETE CASCADE,
--     so deleting the account removes its consent rows (an erasure must be
--     able to do exactly that), and a role with DELETE privilege could remove
--     a row by direct SQL. The application has no delete path on this table.
--     A guard against direct deletes is a separate owner decision with
--     retention implications (docs/legal-consent-and-data-requests.md §6);
--     none is in place in this migration.
--   * Version identifiers are strings validated by the application against the
--     CURRENT documents (`packages/contracts/src/legal.ts`); the column only
--     pins the shape so a stray value can never be stored.
--   * `accepted_at`/`requested_at` default to the DATABASE clock, like every
--     other `*_at` column in this schema.
--   * `account_data_requests` — a signed-in person's request for an export of
--     their personal data or for deletion of their account. Requests are the
--     only thing this table holds: no export is produced and nothing is
--     deleted by the application. An operator moves a request forward out of
--     band (no operator endpoints exist in this build); a trigger permits only
--     these transitions and freezes the identity columns:
--       pending   -> approved | rejected | cancelled
--       approved  -> completed | rejected
--     A person may cancel only their OWN request and only while it is pending;
--     at most one open (pending/approved) request per user and kind.
--   * Both tables store the requesting IP as `inet` and the user agent for
--     attribution, matching `sessions` and `account_tokens`.

CREATE TABLE legal_document_consents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  document      text NOT NULL CHECK (document IN ('terms', 'privacy')),
  version       text NOT NULL CHECK (version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  accepted_at   timestamptz NOT NULL DEFAULT now(),
  ip            inet,
  user_agent    text,
  source        text NOT NULL DEFAULT 'registration'
                CHECK (source IN ('registration', 'reconsent')),
  CHECK (user_agent IS NULL OR char_length(user_agent) BETWEEN 1 AND 512)
);

CREATE UNIQUE INDEX legal_document_consents_user_document_version_idx
  ON legal_document_consents (user_id, document, version);
CREATE INDEX legal_document_consents_user_recent_idx
  ON legal_document_consents (user_id, accepted_at DESC, document);

CREATE TRIGGER legal_document_consents_append_only
BEFORE UPDATE ON legal_document_consents
FOR EACH ROW EXECUTE FUNCTION append_only_guard();

COMMENT ON TABLE legal_document_consents IS
  'Batch A: which version of each legal document a user accepted, when, from which request. Inserted in the registration transaction. UPDATE is refused (trigger); DELETE is not blocked — rows go with the account (ON DELETE CASCADE) and the application has no delete path. A changed document is a new row, never an overwrite.';

CREATE TABLE account_data_requests (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind              text NOT NULL CHECK (kind IN ('export', 'deletion')),
  status            text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'approved', 'rejected', 'completed', 'cancelled')),
  requested_at      timestamptz NOT NULL DEFAULT now(),
  requested_ip      inet,
  user_agent        text,
  decided_at        timestamptz,
  decision_note     text,
  completed_at      timestamptz,
  CHECK (user_agent IS NULL OR char_length(user_agent) BETWEEN 1 AND 512),
  CHECK (decision_note IS NULL OR char_length(decision_note) BETWEEN 1 AND 2000),
  -- A decision timestamp belongs to a decided request and vice versa.
  CHECK ((status IN ('approved', 'rejected', 'completed')) = (decided_at IS NOT NULL)),
  -- Only completed requests carry a completion time; a rejected or cancelled
  -- one was never acted on.
  CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
  -- A person may cancel only before a decision exists.
  CHECK (status <> 'cancelled' OR decided_at IS NULL),
  -- A rejection must tell the person why.
  CHECK (status <> 'rejected' OR decision_note IS NOT NULL)
);

CREATE UNIQUE INDEX account_data_requests_one_open_per_kind_idx
  ON account_data_requests (user_id, kind)
  WHERE status IN ('pending', 'approved');
CREATE INDEX account_data_requests_user_recent_idx
  ON account_data_requests (user_id, requested_at DESC);

-- Identity columns are frozen and only the documented transitions exist.
CREATE OR REPLACE FUNCTION account_data_requests_transition_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.user_id <> OLD.user_id OR NEW.kind <> OLD.kind
     OR NEW.requested_at <> OLD.requested_at
     OR NEW.requested_ip IS DISTINCT FROM OLD.requested_ip
     OR NEW.user_agent IS DISTINCT FROM OLD.user_agent THEN
    RAISE EXCEPTION 'account_data_requests: identity columns are immutable' USING ERRCODE = '55000';
  END IF;
  IF NOT (
       (OLD.status = 'pending'  AND NEW.status IN ('approved', 'rejected', 'cancelled'))
    OR (OLD.status = 'approved' AND NEW.status IN ('completed', 'rejected'))
  ) THEN
    RAISE EXCEPTION 'account_data_requests: illegal status transition % -> %', OLD.status, NEW.status USING ERRCODE = '55000';
  END IF;
  IF NEW.status = 'cancelled' AND NEW.decision_note IS DISTINCT FROM OLD.decision_note THEN
    RAISE EXCEPTION 'account_data_requests: a cancellation carries no decision note' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER account_data_requests_transition_guard
BEFORE UPDATE ON account_data_requests
FOR EACH ROW EXECUTE FUNCTION account_data_requests_transition_guard();

COMMENT ON TABLE account_data_requests IS
  'Batch A: a user''s request for a personal-data export or account deletion. Requests only — nothing is exported or deleted automatically; an operator moves a request forward out of band and the trigger permits only pending->approved|rejected|cancelled and approved->completed|rejected.';
