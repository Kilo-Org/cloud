SET LOCAL ROLE uts_owner;

CREATE OR REPLACE FUNCTION uts.delegated_scopes(p_scope text) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE $1
    WHEN 'kilo-mcp:catalog.read' THEN ARRAY['kilo-api:mcp.read']
    WHEN 'kilo-api:cloud-agent.sessions.write' THEN ARRAY['kilo-gateway:inference']
    ELSE '{}'::text[]
  END
$$;

CREATE TABLE uts.runtime_delegation_pepper_generations (
  environment text PRIMARY KEY CHECK (environment IN ('production', 'development')),
  generation integer NOT NULL CHECK (generation > 0)
);
INSERT INTO uts.runtime_delegation_pepper_generations (environment, generation)
VALUES ('production', 1), ('development', 1);

CREATE FUNCTION uts.advance_runtime_delegation_pepper(p_environment text, p_current_generation integer)
RETURNS integer
LANGUAGE sql
SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE uts.runtime_delegation_pepper_generations SET generation = generation + 1
  WHERE environment = p_environment AND generation = p_current_generation
  RETURNING generation
$$;
REVOKE ALL ON FUNCTION uts.advance_runtime_delegation_pepper(text, integer) FROM PUBLIC;

-- Feed expiry bounds token verification, not renewal of delegations that outlive those tokens.
CREATE TABLE uts.runtime_delegation_revoked_keys (kid text PRIMARY KEY);

CREATE FUNCTION uts.remember_runtime_delegation_revoked_key() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO uts.runtime_delegation_revoked_keys (kid) VALUES (NEW.subject_id)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION uts.remember_runtime_delegation_revoked_key() FROM PUBLIC;

CREATE TRIGGER remember_runtime_delegation_revoked_key
AFTER INSERT OR UPDATE ON uts.revocations
FOR EACH ROW WHEN (NEW.kind = 'kid')
EXECUTE FUNCTION uts.remember_runtime_delegation_revoked_key();

INSERT INTO uts.runtime_delegation_revoked_keys (kid)
SELECT subject_id FROM uts.revocations WHERE kind = 'kid' ON CONFLICT DO NOTHING;

CREATE TABLE uts.runtime_delegations (
  id uuid PRIMARY KEY,
  actor text NOT NULL CHECK (actor = 'cloud-agent-next'),
  environment text NOT NULL,
  account_id text NOT NULL REFERENCES uts.accounts(id) ON DELETE CASCADE,
  grant_id uuid NOT NULL REFERENCES uts.refresh_grants(id) ON DELETE CASCADE,
  client_id text NOT NULL,
  org_id uuid,
  subject_scope text NOT NULL,
  subject_issued_at timestamptz NOT NULL,
  subject_token_id uuid NOT NULL,
  subject_kid text NOT NULL,
  scope text NOT NULL CHECK (scope = 'kilo-gateway:inference'),
  deadline timestamptz NOT NULL,
  pepper_generation integer NOT NULL CHECK (pepper_generation > 0),
  pepper_tag bytea NOT NULL CHECK (octet_length(pepper_tag) = 32)
);
CREATE INDEX runtime_delegations_account_idx ON uts.runtime_delegations (account_id);
CREATE INDEX runtime_delegations_grant_idx ON uts.runtime_delegations (grant_id);
CREATE INDEX runtime_delegations_deadline_idx ON uts.runtime_delegations (deadline);

CREATE FUNCTION uts.create_runtime_delegation(
  p_environment text, p_account_id text, p_client_id text, p_grant_id uuid, p_org_id uuid,
  p_subject_scope text, p_subject_issued_at timestamptz, p_subject_token_id uuid,
  p_subject_kid text, p_scope text, p_actor text, p_lifetime_seconds integer,
  p_id uuid, p_deadline timestamptz, p_pepper_generation integer, p_pepper_tag bytea,
  p_token_expires_at timestamptz
) RETURNS TABLE (outcome text, token_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  effective_deadline timestamptz;
BEGIN
  IF p_actor IS DISTINCT FROM 'cloud-agent-next'
    OR p_scope IS DISTINCT FROM 'kilo-gateway:inference'
    OR NOT coalesce(p_scope = ANY (uts.delegated_scopes(p_subject_scope)), false)
  THEN
    RETURN QUERY SELECT 'invalid_scope'::text, NULL::uuid;
    RETURN;
  END IF;
  PERFORM 1 FROM uts.runtime_delegation_pepper_generations
  WHERE environment = p_environment AND generation = p_pepper_generation FOR SHARE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'pepper_unavailable'::text, NULL::uuid;
    RETURN;
  END IF;
  -- The stored deadline is server-bounded: at most 24 hours from now, and never past the absolute
  -- expiry of the subject's live refresh grant (its device session active), whatever the caller
  -- asked for.
  SELECT least(p_deadline, now() + interval '24 hours', grant_row.expires_at)
  INTO effective_deadline
  FROM uts.refresh_grants AS grant_row
  JOIN uts.device_sessions AS session ON session.id = grant_row.device_session_id
  WHERE grant_row.id = p_grant_id
    AND grant_row.account_id = p_account_id
    AND grant_row.client_id = p_client_id
    AND grant_row.status = 'active' AND grant_row.expires_at > now()
    AND grant_row.idle_expires_at > now() AND session.status = 'active';
  IF effective_deadline IS NULL
    OR p_token_expires_at > effective_deadline
    OR p_token_expires_at <= clock_timestamp()
    OR uts.subject_revoked_since(p_account_id, p_subject_issued_at)
    OR EXISTS (SELECT 1 FROM uts.runtime_delegation_revoked_keys WHERE kid = p_subject_kid)
  THEN
    RETURN QUERY SELECT 'invalid_grant'::text, NULL::uuid;
    RETURN;
  END IF;

  SELECT result.outcome, result.token_id INTO STRICT outcome, token_id
  FROM uts.exchange_delegated_token(
    p_environment, 'first_party', p_account_id, p_client_id, p_grant_id, p_org_id,
    p_subject_scope, p_subject_issued_at, p_subject_token_id, p_subject_kid,
    p_scope, p_actor, p_lifetime_seconds
  ) AS result;
  IF outcome = 'issued' THEN
    INSERT INTO uts.runtime_delegations (
      id, actor, environment, account_id, grant_id, client_id, org_id, subject_scope,
      subject_issued_at, subject_token_id, subject_kid, scope, deadline, pepper_generation, pepper_tag
    ) VALUES (
      p_id, p_actor, p_environment, p_account_id, p_grant_id, p_client_id, p_org_id, p_subject_scope,
      p_subject_issued_at, p_subject_token_id, p_subject_kid, p_scope, effective_deadline,
      p_pepper_generation, p_pepper_tag
    );
  END IF;
  RETURN NEXT;
END
$$;

CREATE FUNCTION uts.renew_runtime_delegation(
  p_environment text, p_actor text, p_id uuid, p_pepper_generation integer, p_pepper_tag bytea,
  p_issued_at timestamptz, p_max_lifetime_seconds integer
) RETURNS TABLE (
  outcome text,
  token_id uuid, account_id text, client_id text, grant_id uuid, org_id uuid,
  lifetime_seconds integer
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  active_generation integer;
  delegation uts.runtime_delegations;
  issuance record;
BEGIN
  SELECT generation INTO active_generation FROM uts.runtime_delegation_pepper_generations
  WHERE environment = p_environment FOR SHARE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT entry.* INTO delegation FROM uts.runtime_delegations AS entry
  WHERE entry.id = p_id AND entry.actor = p_actor AND entry.environment = p_environment
    AND entry.pepper_generation = active_generation
    AND entry.deadline > greatest(now(), p_issued_at)
  FOR UPDATE;
  IF NOT FOUND OR delegation.deadline <= clock_timestamp()
    OR uts.subject_revoked_since(delegation.account_id, delegation.subject_issued_at)
    OR EXISTS (SELECT 1 FROM uts.runtime_delegation_revoked_keys WHERE kid = delegation.subject_kid)
  THEN
    RETURN;
  END IF;

  lifetime_seconds := least(
    p_max_lifetime_seconds, floor(extract(epoch FROM delegation.deadline - p_issued_at))
  )::integer;
  IF lifetime_seconds < 1 THEN
    RETURN;
  END IF;
  IF active_generation IS DISTINCT FROM p_pepper_generation THEN
    -- Check the exchange's first-party grant eligibility without writing a mint audit event.
    IF EXISTS (
      SELECT 1
      FROM uts.refresh_grants AS grant_row
      JOIN uts.device_sessions AS session ON session.id = grant_row.device_session_id
      JOIN uts.accounts AS account ON account.id = grant_row.account_id
      WHERE grant_row.id = delegation.grant_id
        AND grant_row.account_id = delegation.account_id
        AND grant_row.client_id = delegation.client_id
        AND grant_row.org_id IS NOT DISTINCT FROM delegation.org_id
        AND grant_row.status = 'active' AND grant_row.expires_at > now()
        AND grant_row.idle_expires_at > now() AND session.status = 'active'
        AND account.status = 'active'
        AND grant_row.allowed_scopes @> ARRAY[delegation.subject_scope]
        AND delegation.scope = ANY (uts.delegated_scopes(delegation.subject_scope))
    ) THEN
      outcome := 'pepper_unavailable';
      RETURN NEXT;
    END IF;
    RETURN;
  END IF;
  IF delegation.pepper_tag IS DISTINCT FROM p_pepper_tag THEN
    RETURN;
  END IF;

  SELECT * INTO STRICT issuance FROM uts.exchange_delegated_token(
    p_environment, 'first_party', delegation.account_id, delegation.client_id, delegation.grant_id,
    delegation.org_id, delegation.subject_scope, delegation.subject_issued_at,
    delegation.subject_token_id, delegation.subject_kid, delegation.scope, p_actor, lifetime_seconds
  );
  IF issuance.outcome = 'issued' THEN
    outcome := 'issued';
    token_id := issuance.token_id;
    account_id := delegation.account_id;
    client_id := delegation.client_id;
    grant_id := delegation.grant_id;
    org_id := delegation.org_id;
    RETURN NEXT;
  END IF;
END
$$;

CREATE FUNCTION uts.revoke_runtime_delegation(p_environment text, p_actor text, p_id uuid)
RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  DELETE FROM uts.runtime_delegations
  WHERE id = p_id AND actor = p_actor AND environment = p_environment
$$;

REVOKE ALL ON FUNCTION
  uts.create_runtime_delegation(text, text, text, uuid, uuid, text, timestamptz, uuid, text, text, text, integer, uuid, timestamptz, integer, bytea, timestamptz),
  uts.renew_runtime_delegation(text, text, uuid, integer, bytea, timestamptz, integer),
  uts.revoke_runtime_delegation(text, text, uuid)
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  uts.create_runtime_delegation(text, text, text, uuid, uuid, text, timestamptz, uuid, text, text, text, integer, uuid, timestamptz, integer, bytea, timestamptz),
  uts.renew_runtime_delegation(text, text, uuid, integer, bytea, timestamptz, integer),
  uts.revoke_runtime_delegation(text, text, uuid)
TO uts_app;

CREATE FUNCTION uts.maintain_runtime_delegations()
RETURNS TABLE (kind text, deleted integer)
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH removed AS (
    DELETE FROM uts.runtime_delegations WHERE id IN (
      SELECT id FROM uts.runtime_delegations WHERE deadline <= now()
      ORDER BY deadline LIMIT 5000 FOR UPDATE SKIP LOCKED
    ) RETURNING 1
  )
  SELECT 'runtime_delegations'::text, count(*)::integer FROM removed
$$;

REVOKE ALL ON FUNCTION uts.maintain_runtime_delegations() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.maintain_runtime_delegations() TO uts_app;
