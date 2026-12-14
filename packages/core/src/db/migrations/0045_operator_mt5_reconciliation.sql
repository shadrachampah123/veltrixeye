-- 0045: durable MT5 capability bindings and operator reconciliation evidence.
--
-- A bridge capability is recorded in PostgreSQL before the corresponding
-- network request can be sent. Reconciliation then matches the bridge's
-- durable receipt to this exact capability and the original Gate 9 intent.
-- The outcome evidence and operator action are append-only, and are committed
-- in the same transaction as the Gate 9 state/reservation transition.

CREATE TABLE execution_provider_bridge_capabilities (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  intent_id             uuid NOT NULL REFERENCES execution_provider_intents(id) ON DELETE RESTRICT,
  user_id               uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  execution_profile_id  uuid NOT NULL REFERENCES execution_profiles(id) ON DELETE RESTRICT,
  account_ref           text NOT NULL CHECK (char_length(account_ref) BETWEEN 1 AND 128),
  client_order_id       text NOT NULL CHECK (char_length(client_order_id) BETWEEN 1 AND 64),
  idempotency_key       text NOT NULL CHECK (idempotency_key ~ '^[0-9a-f]{64}$'),
  broker_symbol         text NOT NULL CHECK (char_length(broker_symbol) BETWEEN 1 AND 32),
  side                  text NOT NULL CHECK (side IN ('buy', 'sell')),
  requested_volume      numeric(24, 10) NOT NULL CHECK (requested_volume > 0),
  gate9_request_hash    text NOT NULL CHECK (gate9_request_hash ~ '^[0-9a-f]{64}$'),
  bridge_request_hash   text NOT NULL CHECK (bridge_request_hash ~ '^[0-9a-f]{64}$'),
  authorization_id      text NOT NULL CHECK (char_length(authorization_id) BETWEEN 1 AND 128),
  capability_jti        uuid NOT NULL UNIQUE,
  created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (intent_id),
  UNIQUE (bridge_request_hash),
  FOREIGN KEY (execution_profile_id, user_id) REFERENCES execution_profiles(id, user_id) ON DELETE RESTRICT,
  -- Composite parent key lets the evidence row prove that every copied binding
  -- field belongs to this exact capability, not merely to some other row.
  UNIQUE (id, intent_id, user_id, execution_profile_id, account_ref, client_order_id,
          idempotency_key, broker_symbol, side, requested_volume, gate9_request_hash,
          bridge_request_hash, authorization_id, capability_jti)
);
CREATE INDEX execution_provider_bridge_capabilities_account_idx
  ON execution_provider_bridge_capabilities(account_ref, client_order_id);

CREATE TABLE execution_provider_operator_reconciliation_evidence (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  intent_id             uuid NOT NULL REFERENCES execution_provider_intents(id) ON DELETE RESTRICT,
  bridge_capability_id  uuid NOT NULL,
  user_id               uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  execution_profile_id  uuid NOT NULL REFERENCES execution_profiles(id) ON DELETE RESTRICT,
  account_ref           text NOT NULL CHECK (char_length(account_ref) BETWEEN 1 AND 128),
  client_order_id       text NOT NULL CHECK (char_length(client_order_id) BETWEEN 1 AND 64),
  idempotency_key       text NOT NULL CHECK (idempotency_key ~ '^[0-9a-f]{64}$'),
  broker_symbol         text NOT NULL CHECK (char_length(broker_symbol) BETWEEN 1 AND 32),
  side                  text NOT NULL CHECK (side IN ('buy', 'sell')),
  gate9_request_hash    text NOT NULL CHECK (gate9_request_hash ~ '^[0-9a-f]{64}$'),
  bridge_request_hash   text NOT NULL CHECK (bridge_request_hash ~ '^[0-9a-f]{64}$'),
  authorization_id      text NOT NULL CHECK (char_length(authorization_id) BETWEEN 1 AND 128),
  capability_jti        uuid NOT NULL,
  outcome               text NOT NULL CHECK (outcome IN ('accepted', 'rejected', 'uncertain')),
  provider_status       text NOT NULL CHECK (provider_status IN ('accepted', 'partial', 'filled', 'rejected', 'uncertain')),
  provider_ticket       text CHECK (provider_ticket IS NULL OR char_length(provider_ticket) BETWEEN 1 AND 128),
  requested_volume      numeric(24, 10) NOT NULL CHECK (requested_volume > 0),
  filled_volume         numeric(24, 10) NOT NULL CHECK (filled_volume >= 0 AND filled_volume <= requested_volume),
  average_price         numeric(24, 10) CHECK (average_price IS NULL OR average_price > 0),
  bridge_time_ms        bigint NOT NULL CHECK (bridge_time_ms > 0),
  receipt               jsonb NOT NULL CHECK (jsonb_typeof(receipt) = 'object' AND provider_receipt_keys_allowed(receipt)),
  created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (intent_id, bridge_request_hash, bridge_time_ms),
  UNIQUE (id, intent_id),
  FOREIGN KEY (execution_profile_id, user_id) REFERENCES execution_profiles(id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (bridge_capability_id, intent_id, user_id, execution_profile_id, account_ref,
               client_order_id, idempotency_key, broker_symbol, side, requested_volume,
               gate9_request_hash, bridge_request_hash, authorization_id, capability_jti)
    REFERENCES execution_provider_bridge_capabilities
      (id, intent_id, user_id, execution_profile_id, account_ref, client_order_id,
       idempotency_key, broker_symbol, side, requested_volume, gate9_request_hash,
       bridge_request_hash, authorization_id, capability_jti)
    ON DELETE RESTRICT,
  CHECK (
    (outcome = 'accepted' AND provider_status IN ('accepted', 'partial', 'filled')
      AND provider_ticket IS NOT NULL)
    OR (outcome = 'rejected' AND provider_status = 'rejected'
      AND provider_ticket IS NULL AND filled_volume = 0)
    OR (outcome = 'uncertain' AND provider_status = 'uncertain'
      AND provider_ticket IS NULL AND filled_volume = 0 AND average_price IS NULL)
  ),
  CHECK (provider_status <> 'partial' OR (filled_volume > 0 AND filled_volume < requested_volume)),
  CHECK (provider_status <> 'filled' OR filled_volume = requested_volume),
  CHECK (filled_volume = 0 OR average_price IS NOT NULL)
);
CREATE INDEX execution_provider_operator_reconciliation_evidence_actor_idx
  ON execution_provider_operator_reconciliation_evidence(user_id, created_at DESC);

-- Permit the audit ledger to reference only a resolution for the same intent.
ALTER TABLE execution_provider_resolutions
  ADD CONSTRAINT execution_provider_resolutions_id_intent_uniq UNIQUE (id, intent_id);

CREATE TABLE execution_provider_operator_reconciliation_audit (
  id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_user_id         uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  session_id            uuid NOT NULL,
  intent_id             uuid NOT NULL REFERENCES execution_provider_intents(id) ON DELETE RESTRICT,
  evidence_id           uuid NOT NULL UNIQUE,
  resolution_id         uuid,
  action                text NOT NULL CHECK (action IN ('resolved', 'still_uncertain')),
  outcome               text NOT NULL CHECK (outcome IN ('accepted', 'rejected', 'uncertain')),
  created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (evidence_id, intent_id)
    REFERENCES execution_provider_operator_reconciliation_evidence(id, intent_id) ON DELETE RESTRICT,
  FOREIGN KEY (resolution_id, intent_id)
    REFERENCES execution_provider_resolutions(id, intent_id) ON DELETE RESTRICT,
  CHECK ((action = 'resolved' AND outcome IN ('accepted', 'rejected') AND resolution_id IS NOT NULL)
      OR (action = 'still_uncertain' AND outcome = 'uncertain' AND resolution_id IS NULL))
);
CREATE INDEX execution_provider_operator_reconciliation_audit_actor_idx
  ON execution_provider_operator_reconciliation_audit(actor_user_id, created_at DESC);
CREATE INDEX execution_provider_operator_reconciliation_audit_intent_idx
  ON execution_provider_operator_reconciliation_audit(intent_id, created_at DESC);

CREATE FUNCTION operator_reconciliation_append_only_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'operator reconciliation evidence is append-only'
    USING ERRCODE = 'insufficient_privilege';
END
$$;
CREATE TRIGGER execution_provider_bridge_capabilities_append_only
  BEFORE UPDATE OR DELETE ON execution_provider_bridge_capabilities
  FOR EACH ROW EXECUTE FUNCTION operator_reconciliation_append_only_guard();
CREATE TRIGGER execution_provider_bridge_capabilities_no_truncate
  BEFORE TRUNCATE ON execution_provider_bridge_capabilities
  FOR EACH STATEMENT EXECUTE FUNCTION operator_reconciliation_append_only_guard();
CREATE TRIGGER execution_provider_operator_reconciliation_evidence_append_only
  BEFORE UPDATE OR DELETE ON execution_provider_operator_reconciliation_evidence
  FOR EACH ROW EXECUTE FUNCTION operator_reconciliation_append_only_guard();
CREATE TRIGGER execution_provider_operator_reconciliation_evidence_no_truncate
  BEFORE TRUNCATE ON execution_provider_operator_reconciliation_evidence
  FOR EACH STATEMENT EXECUTE FUNCTION operator_reconciliation_append_only_guard();
CREATE TRIGGER execution_provider_operator_reconciliation_audit_append_only
  BEFORE UPDATE OR DELETE ON execution_provider_operator_reconciliation_audit
  FOR EACH ROW EXECUTE FUNCTION operator_reconciliation_append_only_guard();
CREATE TRIGGER execution_provider_operator_reconciliation_audit_no_truncate
  BEFORE TRUNCATE ON execution_provider_operator_reconciliation_audit
  FOR EACH STATEMENT EXECUTE FUNCTION operator_reconciliation_append_only_guard();

REVOKE ALL ON execution_provider_bridge_capabilities,
  execution_provider_operator_reconciliation_evidence,
  execution_provider_operator_reconciliation_audit FROM PUBLIC;
