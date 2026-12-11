-- 0047: bind the exact durable bridge receipt (not just its lookup identity)
-- into the operator evidence ledger. Legacy identity-only proofs cannot resolve.
--
-- Evidence may already exist from 0045/0046. Keep those immutable historical
-- rows intact with NULL receipt bindings. NOT VALID constraints deliberately
-- skip checking old rows while still enforcing the binding on every new row.

ALTER TABLE execution_provider_operator_reconciliation_evidence
  ADD COLUMN broker_identity text,
  ADD COLUMN server_identity text,
  ADD COLUMN identity_binding text,
  ADD COLUMN receipt_hash text;

ALTER TABLE execution_provider_bridge_capabilities
  ADD CONSTRAINT execution_provider_bridge_capabilities_full_identity_uniq
  UNIQUE (id, intent_id, user_id, execution_profile_id, account_ref, broker_identity,
          server_identity, client_order_id, idempotency_key, broker_symbol, side,
          requested_volume, gate9_request_hash, bridge_request_hash, authorization_id,
          capability_jti);

ALTER TABLE execution_provider_operator_reconciliation_evidence
  ADD CONSTRAINT execution_provider_operator_reconciliation_evidence_identity_fk
  FOREIGN KEY (bridge_capability_id, intent_id, user_id, execution_profile_id, account_ref,
               broker_identity, server_identity, client_order_id, idempotency_key,
               broker_symbol, side, requested_volume, gate9_request_hash,
               bridge_request_hash, authorization_id, capability_jti)
  REFERENCES execution_provider_bridge_capabilities
    (id, intent_id, user_id, execution_profile_id, account_ref, broker_identity,
     server_identity, client_order_id, idempotency_key, broker_symbol, side,
     requested_volume, gate9_request_hash, bridge_request_hash, authorization_id,
     capability_jti)
  ON DELETE RESTRICT NOT VALID;

ALTER TABLE execution_provider_operator_reconciliation_evidence
  ADD CONSTRAINT provider_operator_reconciliation_receipt_binding_check
  CHECK (broker_identity IS NOT NULL
     AND char_length(broker_identity) BETWEEN 1 AND 128
     AND server_identity IS NOT NULL
     AND char_length(server_identity) BETWEEN 1 AND 128
     AND identity_binding IS NOT NULL
     AND identity_binding ~ '^[0-9a-f]{64}$'
     AND receipt_hash IS NOT NULL
     AND receipt_hash ~ '^[0-9a-f]{64}$'
     AND receipt->>'accountRef' = account_ref
     AND receipt->>'broker' = broker_identity
     AND receipt->>'server' = server_identity
     AND receipt->>'identityBinding' = identity_binding
     AND receipt->>'receiptHash' = receipt_hash) NOT VALID;

COMMENT ON COLUMN execution_provider_operator_reconciliation_evidence.receipt_hash IS
  'SHA-256 of the exact canonical bridge receipt body, covered by the bridge HMAC identity proof.';
COMMENT ON COLUMN execution_provider_operator_reconciliation_evidence.identity_binding IS
  'Bridge HMAC proof covering Gate 9/capability identity and receipt_hash.';
