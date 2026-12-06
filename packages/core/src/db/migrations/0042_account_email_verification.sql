-- 0042: Account recovery (password reset) and e-mail verification.
--
-- Design notes
--   * `users.email_verified_at` — NULL until the address has been verified.
--     Existing users start NULL ("not verified yet") but are NOT locked out:
--     verification is a trust signal shown in the UI (settings card, dashboard
--     banner), not an access gate, so no existing user loses access.
--   * `account_tokens` holds BOTH purposes (`password_reset`, `email_verification`)
--     in one table so single-use, expiry, supersession and cleanup are
--     implemented once. Only the SHA-256 hex digest of a token is stored — the
--     raw token exists only inside the e-mail link and in process memory.
--       consumed_at  the token was used (single use; the row is kept for audit)
--       revoked_at   superseded by a newer token, or invalidated by a password change
--       expires_at   TTL from creation (30 min resets / 24 h verification)
--   * `recipient` is the lower-cased address the link was mailed to; the
--     verification link only verifies THAT address (a stale link can never
--     mark a different address as verified).
--   * Indexes: unique digest (lookup), per user+purpose recency (cooldown,
--     hourly cap, supersession) and expiry (cleanup).

ALTER TABLE users ADD COLUMN email_verified_at timestamptz;

CREATE TABLE account_tokens (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  purpose       text NOT NULL CHECK (purpose IN ('password_reset', 'email_verification')),
  token_hash    text NOT NULL CHECK (char_length(token_hash) = 64),
  recipient     text NOT NULL CHECK (recipient = lower(recipient) AND char_length(recipient) BETWEEN 3 AND 254),
  requested_ip  inet,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  consumed_at   timestamptz,
  revoked_at    timestamptz,
  CHECK (expires_at > created_at)
);

-- Only the digest is ever stored; it is unique globally.
CREATE UNIQUE INDEX account_tokens_token_hash_unique ON account_tokens (token_hash);

-- Cooldown / hourly cap / supersession read the newest rows for one user and purpose.
CREATE INDEX account_tokens_user_purpose_recent_idx ON account_tokens (user_id, purpose, created_at DESC);

-- Housekeeping deletes rows whose TTL passed more than a week ago.
CREATE INDEX account_tokens_expires_idx ON account_tokens (expires_at);
