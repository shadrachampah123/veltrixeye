-- 0044: database-backed human operator authorization for privileged API actions.
--
-- This migration deliberately creates no login, role membership, grant route,
-- or operator account. All privileges start absent. The DBA-only provisioning
-- script scripts/security/operator-authorization-roles.sql separates ownership
-- from the application login and grants EXECUTE only to the runtime/admin group
-- roles. Until that script is run, authorization fails closed.

CREATE TABLE operator_permission_events (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  subject_user_id   uuid NOT NULL REFERENCES users(id),
  permission        text NOT NULL CHECK (permission IN (
    'execution.reconciliation.read',
    'execution.reconciliation.resolve'
  )),
  event             text NOT NULL CHECK (event IN ('granted', 'revoked')),
  actor_principal   text NOT NULL CHECK (char_length(actor_principal) BETWEEN 1 AND 190),
  reason            text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  expires_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (event <> 'granted' OR expires_at IS NULL OR expires_at > created_at)
);
CREATE INDEX operator_permission_events_subject_idx
  ON operator_permission_events(subject_user_id, permission, id DESC);

-- Explicit DBA-maintained mapping from a distinct PostgreSQL admin login to
-- its human VeltrixEye account. Admin function calls require this mapping, so
-- self-grants can be rejected without trusting an API-supplied actor ID.
CREATE TABLE operator_authorization_admin_principals (
  principal_name text PRIMARY KEY CHECK (char_length(principal_name) BETWEEN 1 AND 190),
  user_id        uuid NOT NULL UNIQUE REFERENCES users(id),
  reason         text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  created_at     timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- These are access decision events, not the general, best-effort audit log.
-- They are append-only and written atomically by operator_authorize_request.
CREATE TABLE operator_authorization_audit_events (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_user_id     uuid REFERENCES users(id),
  session_id        uuid,
  permission        text NOT NULL CHECK (permission IN (
    'execution.reconciliation.read',
    'execution.reconciliation.resolve'
  )),
  decision          text NOT NULL CHECK (decision IN ('allowed', 'denied')),
  denial_reason     text CHECK (denial_reason IS NULL OR denial_reason IN ('session_invalid', 'permission_missing')),
  resource_type     text NOT NULL CHECK (resource_type ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  resource_id       text CHECK (resource_id IS NULL OR char_length(resource_id) BETWEEN 1 AND 128),
  request_id        text CHECK (request_id IS NULL OR char_length(request_id) BETWEEN 1 AND 128),
  ip                inet,
  created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((decision = 'allowed' AND denial_reason IS NULL)
      OR (decision = 'denied' AND denial_reason IS NOT NULL))
);
CREATE INDEX operator_authorization_audit_actor_idx
  ON operator_authorization_audit_events(actor_user_id, created_at DESC);
CREATE INDEX operator_authorization_audit_permission_idx
  ON operator_authorization_audit_events(permission, created_at DESC);

CREATE FUNCTION operator_authz_append_only_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'operator authorization records are append-only'
    USING ERRCODE = 'insufficient_privilege';
END
$$;
CREATE TRIGGER operator_permission_events_append_only
  BEFORE UPDATE OR DELETE ON operator_permission_events
  FOR EACH ROW EXECUTE FUNCTION operator_authz_append_only_guard();
CREATE TRIGGER operator_permission_events_no_truncate
  BEFORE TRUNCATE ON operator_permission_events
  FOR EACH STATEMENT EXECUTE FUNCTION operator_authz_append_only_guard();
CREATE TRIGGER operator_authorization_admin_principals_append_only
  BEFORE UPDATE OR DELETE ON operator_authorization_admin_principals
  FOR EACH ROW EXECUTE FUNCTION operator_authz_append_only_guard();
CREATE TRIGGER operator_authorization_admin_principals_no_truncate
  BEFORE TRUNCATE ON operator_authorization_admin_principals
  FOR EACH STATEMENT EXECUTE FUNCTION operator_authz_append_only_guard();
CREATE TRIGGER operator_authorization_audit_append_only
  BEFORE UPDATE OR DELETE ON operator_authorization_audit_events
  FOR EACH ROW EXECUTE FUNCTION operator_authz_append_only_guard();
CREATE TRIGGER operator_authorization_audit_no_truncate
  BEFORE TRUNCATE ON operator_authorization_audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION operator_authz_append_only_guard();

-- Function-local role check: missing roles are a refusal, never a startup grant.
CREATE FUNCTION operator_authz_principal_has_role(p_role text) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF to_regrole(p_role) IS NULL THEN RETURN false; END IF;
  RETURN pg_has_role(session_user, p_role::name, 'MEMBER');
END
$$;

-- Runtime checks fail closed unless ownership is separated from the shared API
-- login. The owner is NOLOGIN; the API login must not be a permission admin.
CREATE FUNCTION operator_assert_authorization_ownership() RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_owner oid := to_regrole('veltrixeye_operator_authz_owner');
BEGIN
  IF v_owner IS NULL
     OR EXISTS (SELECT 1 FROM pg_roles WHERE oid = v_owner AND rolcanlogin)
     OR NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.operator_permission_events'::regclass AND relowner = v_owner)
     OR NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.operator_authorization_audit_events'::regclass AND relowner = v_owner)
     OR NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.operator_authorization_admin_principals'::regclass AND relowner = v_owner)
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.operator_authz_append_only_guard()'::regprocedure AND proowner = v_owner)
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.operator_authz_principal_has_role(text)'::regprocedure AND proowner = v_owner)
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.operator_assert_authorization_ownership()'::regprocedure AND proowner = v_owner)
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.operator_permission_is_active(uuid,text)'::regprocedure AND proowner = v_owner)
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.operator_authorize_request(text,text,text,text,inet,text)'::regprocedure AND proowner = v_owner)
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.operator_grant_permission(uuid,text,timestamptz,text)'::regprocedure AND proowner = v_owner)
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.operator_revoke_permission(uuid,text,text)'::regprocedure AND proowner = v_owner)
     OR operator_authz_principal_has_role('veltrixeye_operator_authz_owner')
  THEN
    RAISE EXCEPTION 'operator authorization ownership is not provisioned safely'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;

CREATE FUNCTION operator_permission_is_active(p_user_id uuid, p_permission text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_event text;
  v_expires_at timestamptz;
BEGIN
  IF p_permission NOT IN ('execution.reconciliation.read', 'execution.reconciliation.resolve') THEN
    RETURN false;
  END IF;
  SELECT event, expires_at INTO v_event, v_expires_at
    FROM operator_permission_events
   WHERE subject_user_id = p_user_id AND permission = p_permission
   ORDER BY id DESC LIMIT 1;
  RETURN FOUND AND v_event = 'granted' AND (v_expires_at IS NULL OR v_expires_at > clock_timestamp());
END
$$;

-- Called by the API guard only after its normal cookie-session middleware.
-- The database revalidates the exact session/user at the authorization point,
-- checks the live grant on every request (no cached privilege), and writes its
-- immutable decision event in the same statement/transaction.
CREATE FUNCTION operator_authorize_request(
  p_session_token text,
  p_permission text,
  p_resource_type text,
  p_resource_id text,
  p_ip inet,
  p_request_id text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_session_valid boolean := false;
  v_actor_user_id uuid;
  v_session_id uuid;
  v_allowed boolean;
  v_denial text;
BEGIN
  PERFORM operator_assert_authorization_ownership();
  IF NOT operator_authz_principal_has_role('veltrixeye_operator_runtime')
     OR operator_authz_principal_has_role('veltrixeye_operator_permission_admin') THEN
    RAISE EXCEPTION 'operator authorization runtime principal is not provisioned safely'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_permission NOT IN ('execution.reconciliation.read', 'execution.reconciliation.resolve')
     OR p_resource_type !~ '^[a-z][a-z0-9_.-]{0,63}$'
     OR (p_resource_id IS NOT NULL AND char_length(p_resource_id) > 128)
     OR (p_request_id IS NOT NULL AND char_length(p_request_id) > 128) THEN
    RAISE EXCEPTION 'operator authorization request is malformed' USING ERRCODE = '22023';
  END IF;

  SELECT s.user_id, s.id,
         (s.revoked_at IS NULL AND s.expires_at > clock_timestamp() AND u.deleted_at IS NULL)
    INTO v_actor_user_id, v_session_id, v_session_valid
    FROM sessions s JOIN users u ON u.id = s.user_id
   WHERE s.token_hash = encode(sha256(convert_to(p_session_token, 'UTF8')), 'hex')
   LIMIT 1;
  v_session_valid := coalesce(v_session_valid, false);
  IF v_session_valid THEN
    -- Serialize auth decisions with grant/revoke events. A revocation that wins
    -- this lock is visible before the action; otherwise it waits until the
    -- already-authorized transaction commits, giving the permission change a
    -- well-defined linearization point.
    PERFORM pg_advisory_xact_lock(hashtextextended(v_actor_user_id::text || ':' || p_permission, 0));
  END IF;
  v_allowed := v_session_valid AND operator_permission_is_active(v_actor_user_id, p_permission);
  v_denial := CASE WHEN NOT v_session_valid THEN 'session_invalid'
                   WHEN NOT v_allowed THEN 'permission_missing'
                   ELSE NULL END;

  INSERT INTO operator_authorization_audit_events (
    actor_user_id, session_id, permission, decision, denial_reason,
    resource_type, resource_id, request_id, ip
  ) VALUES (
    v_actor_user_id, v_session_id, p_permission,
    CASE WHEN v_allowed THEN 'allowed' ELSE 'denied' END,
    v_denial, p_resource_type, p_resource_id, p_request_id, p_ip
  );
  RETURN v_allowed;
END
$$;

-- Grant/revoke are intentionally database-admin operations, not HTTP routes.
-- The actor identity is the authenticated PostgreSQL login (session_user), not
-- a caller-supplied user/actor field. Every change appends a permanent event.
CREATE FUNCTION operator_grant_permission(
  p_user_id uuid,
  p_permission text,
  p_expires_at timestamptz,
  p_reason text
) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_id bigint; v_actor_user_id uuid;
BEGIN
  PERFORM operator_assert_authorization_ownership();
  IF NOT operator_authz_principal_has_role('veltrixeye_operator_permission_admin')
     OR operator_authz_principal_has_role('veltrixeye_operator_runtime') THEN
    RAISE EXCEPTION 'operator permission administrator is not authorized'
      USING ERRCODE = '42501';
  END IF;
  SELECT user_id INTO v_actor_user_id
    FROM operator_authorization_admin_principals WHERE principal_name = session_user::text;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operator administrator has no trusted human identity mapping'
      USING ERRCODE = '42501';
  END IF;
  IF p_user_id = v_actor_user_id THEN
    RAISE EXCEPTION 'operator administrators cannot grant permissions to themselves'
      USING ERRCODE = '42501';
  END IF;
  IF p_permission NOT IN ('execution.reconciliation.read', 'execution.reconciliation.resolve')
     OR p_reason IS NULL OR char_length(btrim(p_reason)) NOT BETWEEN 1 AND 500
     OR (p_expires_at IS NOT NULL AND p_expires_at <= clock_timestamp()) THEN
    RAISE EXCEPTION 'operator permission grant is invalid' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user_id AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'operator subject is not an active user' USING ERRCODE = 'P0002';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_permission, 0));
  INSERT INTO operator_permission_events(subject_user_id, permission, event, actor_principal, reason, expires_at)
  VALUES (p_user_id, p_permission, 'granted', session_user::text, btrim(p_reason), p_expires_at)
  RETURNING id INTO v_id;
  RETURN v_id;
END
$$;

CREATE FUNCTION operator_revoke_permission(
  p_user_id uuid,
  p_permission text,
  p_reason text
) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_id bigint; v_actor_user_id uuid;
BEGIN
  PERFORM operator_assert_authorization_ownership();
  IF NOT operator_authz_principal_has_role('veltrixeye_operator_permission_admin')
     OR operator_authz_principal_has_role('veltrixeye_operator_runtime') THEN
    RAISE EXCEPTION 'operator permission administrator is not authorized'
      USING ERRCODE = '42501';
  END IF;
  SELECT user_id INTO v_actor_user_id
    FROM operator_authorization_admin_principals WHERE principal_name = session_user::text;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operator administrator has no trusted human identity mapping'
      USING ERRCODE = '42501';
  END IF;
  IF p_permission NOT IN ('execution.reconciliation.read', 'execution.reconciliation.resolve')
     OR p_reason IS NULL OR char_length(btrim(p_reason)) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'operator permission revocation is invalid' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_permission, 0));
  INSERT INTO operator_permission_events(subject_user_id, permission, event, actor_principal, reason)
  VALUES (p_user_id, p_permission, 'revoked', session_user::text, btrim(p_reason))
  RETURNING id INTO v_id;
  RETURN v_id;
END
$$;

REVOKE ALL ON operator_permission_events, operator_authorization_admin_principals, operator_authorization_audit_events FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_authz_principal_has_role(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_assert_authorization_ownership() FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_permission_is_active(uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_authorize_request(text,text,text,text,inet,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_grant_permission(uuid,text,timestamptz,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_revoke_permission(uuid,text,text) FROM PUBLIC;
