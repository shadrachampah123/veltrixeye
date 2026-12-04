-- 0041: Central notification system — user history, shared delivery outbox,
-- WhatsApp phone verification/consent, category preferences, and the
-- administrative monitoring state.
--
-- Design notes
--   * `notifications` is the in-app history for EVERY registered user. It is
--     deliberately separate from `notification_deliveries` (the M7.3 alert
--     outbox, which is keyed by alert_id): strategy alerts keep their existing
--     pipeline; this table is the general-purpose user inbox.
--   * `message_deliveries` is ONE outbox for both audiences, distinguished by
--     `scope`. `user` rows always point at a `notifications` row and are only
--     ever readable through owner-scoped queries; `admin` rows carry an
--     `alert_key` and are never exposed through user endpoints. Both share the
--     same claim/retry/lease machinery, so retries, idempotency and dead-
--     lettering are implemented once.
--   * `user_phone_contacts` enforces at the database level that WhatsApp
--     consent can only exist on a VERIFIED number, and that a number belongs
--     to at most one account.
--   * `user_notification_preferences` stores only the switches a user may
--     actually change. Essential categories (account, security) have no column
--     because they can never be off.

CREATE TABLE notifications (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  category     text NOT NULL,
  event_type   text NOT NULL,
  severity     text NOT NULL DEFAULT 'info',
  title        text NOT NULL,
  body         text NOT NULL,
  data         jsonb,
  dedupe_key   text,
  read_at      timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (category IN ('account', 'security', 'strategy', 'billing', 'platform')),
  CHECK (event_type IN (
    'welcome', 'account_verified', 'security_alert', 'password_changed', 'phone_changed',
    'scan_completed', 'strategy_alert', 'strategy_update', 'strategy_notice',
    'subscription_activated', 'subscription_status_changed', 'payment_receipt', 'subscription_expiring',
    'announcement', 'service_status'
  )),
  CHECK (severity IN ('info', 'warning', 'critical')),
  CHECK (char_length(title) BETWEEN 1 AND 160),
  CHECK (char_length(body) BETWEEN 1 AND 2000),
  CHECK (dedupe_key IS NULL OR char_length(dedupe_key) BETWEEN 1 AND 200)
);
CREATE INDEX notifications_user_recent_idx
  ON notifications (user_id, created_at DESC, id DESC);
CREATE INDEX notifications_user_unread_idx
  ON notifications (user_id, created_at DESC)
  WHERE read_at IS NULL;
-- One row per (user, dedupe key): replays, retries and concurrent callers all
-- collapse onto the first notification.
CREATE UNIQUE INDEX notifications_user_dedupe_uniq
  ON notifications (user_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL;

CREATE TABLE message_deliveries (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope                 text NOT NULL,
  user_id               uuid REFERENCES users (id) ON DELETE CASCADE,
  notification_id       uuid REFERENCES notifications (id) ON DELETE CASCADE,
  alert_key             text,
  channel               text NOT NULL,
  template              text NOT NULL,
  idempotency_key       text NOT NULL,
  payload               jsonb NOT NULL,
  recipient             text NOT NULL,
  status                text NOT NULL DEFAULT 'pending',
  attempts              integer NOT NULL DEFAULT 0,
  max_attempts          integer NOT NULL DEFAULT 5,
  provider              text,
  provider_message_id   text,
  provider_response_code text,
  failure_category      text NOT NULL DEFAULT 'none',
  last_error            text,
  next_attempt_at       timestamptz NOT NULL DEFAULT now(),
  locked_at             timestamptz,
  locked_by             text,
  delivered_at          timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CHECK (scope IN ('user', 'admin')),
  CHECK (channel IN ('email', 'whatsapp')),
  CHECK (status IN ('pending', 'processing', 'delivered', 'failed', 'unavailable', 'skipped')),
  CHECK (
    failure_category IN ('none', 'configuration', 'transient', 'permanent', 'timeout', 'stale', 'unknown', 'consent')
  ),
  CHECK (attempts >= 0 AND attempts <= 100),
  CHECK (max_attempts BETWEEN 1 AND 10),
  CHECK (attempts <= max_attempts),
  CHECK ((scope = 'user') = (user_id IS NOT NULL)),
  -- Admin rows always name the alert they belong to. User rows MAY carry a
  -- purpose key: phone-verification codes have no inbox item by design.
  CHECK (scope <> 'admin' OR alert_key IS NOT NULL),
  CHECK (scope = 'admin' OR notification_id IS NOT NULL OR alert_key IS NOT NULL),
  CHECK (alert_key IS NULL OR char_length(alert_key) BETWEEN 1 AND 120),
  CHECK (char_length(idempotency_key) = 64),
  CHECK (char_length(template) BETWEEN 1 AND 64),
  CHECK (char_length(recipient) BETWEEN 3 AND 320),
  CHECK (char_length(last_error) IS NULL OR char_length(last_error) <= 600),
  CHECK (char_length(provider_message_id) IS NULL OR char_length(provider_message_id) <= 320),
  CHECK (char_length(provider_response_code) IS NULL OR char_length(provider_response_code) <= 32)
);
CREATE UNIQUE INDEX message_deliveries_idempotency_uniq ON message_deliveries (idempotency_key);
CREATE INDEX message_deliveries_claim_idx
  ON message_deliveries (next_attempt_at ASC, created_at ASC)
  WHERE status = 'pending';
CREATE INDEX message_deliveries_processing_idx
  ON message_deliveries (locked_at)
  WHERE status = 'processing';
CREATE INDEX message_deliveries_status_idx ON message_deliveries (status, next_attempt_at);
CREATE INDEX message_deliveries_user_idx ON message_deliveries (user_id, created_at DESC);
CREATE INDEX message_deliveries_notification_idx ON message_deliveries (notification_id);
CREATE INDEX message_deliveries_alert_idx ON message_deliveries (alert_key, created_at DESC);
CREATE TRIGGER message_deliveries_set_updated_at
BEFORE UPDATE ON message_deliveries
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
COMMENT ON TABLE message_deliveries IS
  'Shared outbox for user (scope=user, owner-scoped) and administrative (scope=admin) email/WhatsApp messages. Claimed with FOR UPDATE SKIP LOCKED; retried with bounded backoff; dead-lettered on permanent failure or exhaustion. Never exposed with its recipient through any user endpoint.';

CREATE TABLE user_phone_contacts (
  user_id                     uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  phone_e164                  text NOT NULL,
  verified_at                 timestamptz,
  verification_code_hash      text,
  verification_expires_at     timestamptz,
  verification_attempts       integer NOT NULL DEFAULT 0,
  last_code_sent_at           timestamptz,
  code_requests_count         integer NOT NULL DEFAULT 0,
  code_requests_window_start  timestamptz,
  whatsapp_opted_in           boolean NOT NULL DEFAULT false,
  whatsapp_opted_in_at        timestamptz,
  whatsapp_opted_out_at       timestamptz,
  marketing_opted_in          boolean NOT NULL DEFAULT false,
  marketing_opted_in_at       timestamptz,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  CHECK (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  -- Consent can only exist on a verified number: unverified numbers can never
  -- be messaged, whatever the application layer does.
  CHECK (whatsapp_opted_in = false OR verified_at IS NOT NULL),
  CHECK (marketing_opted_in = false OR whatsapp_opted_in = true),
  CHECK (verification_attempts >= 0 AND verification_attempts <= 20),
  CHECK (code_requests_count >= 0),
  CHECK ((verification_code_hash IS NULL) = (verification_expires_at IS NULL)),
  CHECK (char_length(verification_code_hash) IS NULL OR char_length(verification_code_hash) = 64)
);
-- One account per phone number. Verified or pending: a number in flight for
-- one account cannot be claimed by another (that would let an attacker trigger
-- codes to someone else's handset). Removing the number releases it.
CREATE UNIQUE INDEX user_phone_contacts_phone_uniq ON user_phone_contacts (phone_e164);
CREATE TRIGGER user_phone_contacts_set_updated_at
BEFORE UPDATE ON user_phone_contacts
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
COMMENT ON TABLE user_phone_contacts IS
  'WhatsApp destination for a user. Only verified numbers can carry WhatsApp or marketing consent; codes are stored as salted SHA-256 digests with an expiry and attempt cap.';

CREATE TABLE user_notification_preferences (
  user_id            uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  in_app_enabled     boolean NOT NULL DEFAULT true,
  email_enabled      boolean NOT NULL DEFAULT true,
  whatsapp_enabled   boolean NOT NULL DEFAULT false,
  -- Essential categories (account, security) are intentionally not columns:
  -- they cannot be disabled. The three below are user-controlled.
  strategy_enabled   boolean NOT NULL DEFAULT true,
  billing_enabled    boolean NOT NULL DEFAULT true,
  platform_enabled   boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER user_notification_preferences_set_updated_at
BEFORE UPDATE ON user_notification_preferences
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE admin_alert_states (
  key                    text PRIMARY KEY CHECK (char_length(key) BETWEEN 1 AND 120),
  service                text NOT NULL,
  status                 text NOT NULL DEFAULT 'ok',
  severity               text NOT NULL DEFAULT 'warning',
  title                  text NOT NULL,
  detail                 text NOT NULL DEFAULT '',
  link                   text,
  first_failed_at        timestamptz,
  last_failed_at         timestamptz,
  last_ok_at             timestamptz,
  last_resolved_at       timestamptz,
  last_notified_at       timestamptz,
  consecutive_failures  integer NOT NULL DEFAULT 0,
  -- ok → firing transitions since the row was created (flapping detection).
  incident_count        integer NOT NULL DEFAULT 0,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CHECK (status IN ('ok', 'firing')),
  CHECK (severity IN ('info', 'warning', 'critical')),
  CHECK (char_length(service) BETWEEN 1 AND 80),
  CHECK (char_length(title) BETWEEN 1 AND 160),
  CHECK (char_length(detail) <= 1000),
  CHECK (consecutive_failures >= 0),
  CHECK (incident_count >= 0),
  CHECK (link IS NULL OR char_length(link) <= 600)
);
CREATE TRIGGER admin_alert_states_set_updated_at
BEFORE UPDATE ON admin_alert_states
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
COMMENT ON TABLE admin_alert_states IS
  'Administrative monitoring state per check key. Persisted so alert dedupe, cooldowns and "repeated interruption" escalation survive across prober runs; never read by user endpoints.';

CREATE TABLE monitoring_checks (
  id            bigserial PRIMARY KEY,
  key           text NOT NULL CHECK (char_length(key) BETWEEN 1 AND 120),
  status        text NOT NULL,
  severity      text NOT NULL DEFAULT 'info',
  title         text NOT NULL DEFAULT '',
  detail        text NOT NULL DEFAULT '',
  link          text,
  latency_ms    integer,
  evidence      jsonb,
  source_run_url text,
  checked_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (status IN ('ok', 'fail', 'missed', 'pending', 'unknown')),
  CHECK (severity IN ('info', 'warning', 'critical')),
  CHECK (latency_ms IS NULL OR latency_ms >= 0),
  CHECK (char_length(title) <= 160),
  CHECK (char_length(detail) <= 1000)
);
CREATE INDEX monitoring_checks_key_time_idx ON monitoring_checks (key, checked_at DESC);
CREATE INDEX monitoring_checks_time_idx ON monitoring_checks (checked_at DESC);
COMMENT ON TABLE monitoring_checks IS
  'Append-only history of prober results (website, API readiness, backup workflow). Public facts only: HTTP status, latency, run ids. Retained for a bounded window by the dispatcher maintenance pass.';
