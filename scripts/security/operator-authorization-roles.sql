-- OPERATOR AUTHORIZATION — DBA-ONLY PROVISIONING. Never run from application startup.
--
-- Migration 0044 creates no role membership and no operator grants. This script
-- separates the protected objects from the migration/application login and
-- grants only function-level access to NOLOGIN group roles. It is idempotent.
--
-- After this script, provision the existing API DATABASE login as runtime:
--   GRANT veltrixeye_operator_runtime TO <api_database_login>;
-- Do NOT grant the API login membership in the permission-admin or owner role.
-- To provision a human operator administrator, create a distinct named DBA
-- login, grant it veltrixeye_operator_permission_admin, then register its
-- database-principal-to-user identity mapping via the DBA-owned table below.
-- The mapped user cannot receive a permission from that same database login.
-- Never use the shared API DB login for this role. The function records
-- session_user, and rejects unmapped administrator logins/self-grants.
--
-- Trust boundary: PostgreSQL superusers and the NOLOGIN object owner remain
-- trusted. This prevents ordinary application/user sessions from self-granting;
-- it does not protect against a malicious DBA or compromised superuser.

DO $$
BEGIN
  IF to_regrole('veltrixeye_operator_authz_owner') IS NULL THEN
    CREATE ROLE veltrixeye_operator_authz_owner NOLOGIN;
  END IF;
  IF to_regrole('veltrixeye_operator_runtime') IS NULL THEN
    CREATE ROLE veltrixeye_operator_runtime NOLOGIN;
  END IF;
  IF to_regrole('veltrixeye_operator_permission_admin') IS NULL THEN
    CREATE ROLE veltrixeye_operator_permission_admin NOLOGIN;
  END IF;
END
$$;

ALTER TABLE operator_permission_events OWNER TO veltrixeye_operator_authz_owner;
ALTER TABLE operator_authorization_admin_principals OWNER TO veltrixeye_operator_authz_owner;
ALTER TABLE operator_authorization_audit_events OWNER TO veltrixeye_operator_authz_owner;
ALTER TABLE execution_provider_bridge_capabilities OWNER TO veltrixeye_operator_authz_owner;
ALTER TABLE execution_provider_operator_reconciliation_evidence OWNER TO veltrixeye_operator_authz_owner;
ALTER TABLE execution_provider_operator_reconciliation_audit OWNER TO veltrixeye_operator_authz_owner;
ALTER FUNCTION operator_reconciliation_append_only_guard() OWNER TO veltrixeye_operator_authz_owner;
ALTER FUNCTION operator_authz_append_only_guard() OWNER TO veltrixeye_operator_authz_owner;
ALTER FUNCTION operator_authz_principal_has_role(text) OWNER TO veltrixeye_operator_authz_owner;
ALTER FUNCTION operator_assert_authorization_ownership() OWNER TO veltrixeye_operator_authz_owner;
ALTER FUNCTION operator_permission_is_active(uuid,text) OWNER TO veltrixeye_operator_authz_owner;
ALTER FUNCTION operator_authorize_request(text,text,text,text,inet,text) OWNER TO veltrixeye_operator_authz_owner;
ALTER FUNCTION operator_grant_permission(uuid,text,timestamptz,text) OWNER TO veltrixeye_operator_authz_owner;
ALTER FUNCTION operator_revoke_permission(uuid,text,text) OWNER TO veltrixeye_operator_authz_owner;

-- The SECURITY DEFINER owner reads these base identity rows to revalidate the
-- exact live cookie session and active subject. It receives no write privilege.
GRANT SELECT ON users, sessions TO veltrixeye_operator_authz_owner;

-- The application runtime appends capability/evidence/audit rows as part of
-- the Gate 9 transaction, but cannot update or delete any of those records.
GRANT SELECT, INSERT ON execution_provider_bridge_capabilities,
  execution_provider_operator_reconciliation_evidence,
  execution_provider_operator_reconciliation_audit TO veltrixeye_operator_runtime;
-- Operator reconciliation writes the same Gate 9 ledger transition as the
-- normal execution boundary. It may append receipts/events/resolutions and
-- update intent/reservation state, but still cannot alter capability/evidence/
-- audit records after insertion.
GRANT SELECT, INSERT ON execution_provider_mutation_events,
  execution_provider_receipts, execution_provider_resolutions TO veltrixeye_operator_runtime;
GRANT SELECT, UPDATE ON execution_provider_intents,
  execution_provider_mutation_reservations TO veltrixeye_operator_runtime;

REVOKE ALL ON operator_permission_events, operator_authorization_admin_principals, operator_authorization_audit_events FROM PUBLIC;
REVOKE ALL ON execution_provider_bridge_capabilities,
  execution_provider_operator_reconciliation_evidence,
  execution_provider_operator_reconciliation_audit FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_authz_principal_has_role(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_assert_authorization_ownership() FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_permission_is_active(uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_authorize_request(text,text,text,text,inet,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_grant_permission(uuid,text,timestamptz,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_revoke_permission(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION operator_authorize_request(text,text,text,text,inet,text)
  TO veltrixeye_operator_runtime;
GRANT EXECUTE ON FUNCTION operator_grant_permission(uuid,text,timestamptz,text)
  TO veltrixeye_operator_permission_admin;
GRANT EXECUTE ON FUNCTION operator_revoke_permission(uuid,text,text)
  TO veltrixeye_operator_permission_admin;

-- Example, run separately as DBA after identifying the human VeltrixEye user:
-- INSERT INTO operator_authorization_admin_principals(principal_name, user_id, reason)
-- VALUES ('named_operator_admin_login', '<user-uuid>', 'security-approved named human admin');
