-- 0046: bind actual MT5 broker/server identity to Gate 9 and capability records.
-- Legacy intents/capabilities remain explicitly unbound (NULL) and cannot be
-- treated as trusted receipt evidence by the verifier.

ALTER TABLE execution_provider_intents
  ADD COLUMN broker_identity text,
  ADD CONSTRAINT execution_provider_intents_broker_identity_check
    CHECK (broker_identity IS NULL OR char_length(broker_identity) BETWEEN 1 AND 128);

ALTER TABLE execution_provider_bridge_capabilities
  ADD COLUMN broker_identity text,
  ADD COLUMN server_identity text,
  ADD CONSTRAINT execution_provider_bridge_capabilities_broker_identity_check
    CHECK (broker_identity IS NULL OR char_length(broker_identity) BETWEEN 1 AND 128),
  ADD CONSTRAINT execution_provider_bridge_capabilities_server_identity_check
    CHECK (server_identity IS NULL OR char_length(server_identity) BETWEEN 1 AND 128),
  ADD CONSTRAINT execution_provider_bridge_capabilities_identity_pair_check
    CHECK ((broker_identity IS NULL AND server_identity IS NULL)
        OR (broker_identity IS NOT NULL AND server_identity IS NOT NULL));

CREATE FUNCTION prevent_provider_intent_broker_identity_rebind() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.broker_identity IS DISTINCT FROM OLD.broker_identity
     OR NEW.broker_server_ref IS DISTINCT FROM OLD.broker_server_ref THEN
    RAISE EXCEPTION 'provider intent broker/server identity is immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER execution_provider_intents_broker_identity_immutable
BEFORE UPDATE OF broker_identity, broker_server_ref ON execution_provider_intents
FOR EACH ROW EXECUTE FUNCTION prevent_provider_intent_broker_identity_rebind();

CREATE FUNCTION validate_mt5_capability_terminal_identity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  intent_broker text;
  intent_server text;
BEGIN
  IF NEW.broker_identity IS NULL OR NEW.server_identity IS NULL THEN
    RAISE EXCEPTION 'MT5 capability broker/server identity is required';
  END IF;
  SELECT broker_identity, broker_server_ref
    INTO intent_broker, intent_server
    FROM execution_provider_intents
   WHERE id = NEW.intent_id AND provider_slug = 'mt5' AND environment = 'demo';
  IF NOT FOUND OR intent_broker IS DISTINCT FROM NEW.broker_identity
     OR intent_server IS DISTINCT FROM NEW.server_identity THEN
    RAISE EXCEPTION 'MT5 capability identity does not match its original Gate 9 intent';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER execution_provider_bridge_capabilities_terminal_identity_guard
BEFORE INSERT ON execution_provider_bridge_capabilities
FOR EACH ROW EXECUTE FUNCTION validate_mt5_capability_terminal_identity();

COMMENT ON COLUMN execution_provider_intents.broker_identity IS
  'Provider-declared broker identity validated against terminal account_info before mutation; immutable Gate 9 binding.';
COMMENT ON COLUMN execution_provider_bridge_capabilities.broker_identity IS
  'Broker identity observed from the actual MT5 terminal account and cryptographically bound by the bridge capability.';
COMMENT ON COLUMN execution_provider_bridge_capabilities.server_identity IS
  'Server identity observed from the actual MT5 terminal account and cryptographically bound by the bridge capability.';
