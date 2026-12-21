SET LOCAL ROLE uts_owner;

CREATE TABLE uts.runtime_handles (
  sandbox_grant_id uuid PRIMARY KEY REFERENCES uts.sandbox_grants(id) ON DELETE CASCADE,
  credential_hash bytea NOT NULL UNIQUE CHECK (octet_length(credential_hash) = 32),
  binding jsonb NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE FUNCTION uts.issue_runtime_handle(
  p_environment text, p_hash bytea, p_previous bytea, p_binding jsonb
) RETURNS TABLE (claims jsonb, reused boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  authority uts.sandbox_grants%ROWTYPE;
  held uts.runtime_handles%ROWTYPE;
  checked jsonb;
  deadline timestamptz;
  issued_at timestamptz;
  request_time timestamptz := statement_timestamp();
BEGIN
  SELECT * INTO authority FROM uts.sandbox_grants AS grant_row
  -- The reserved key is `<sessionId>:<generation>` with the binding's own routing session id.
  WHERE grant_row.sandbox_session_id = p_binding ->> 'sandboxSessionKey'
    AND p_binding ->> 'sandboxSessionKey' ~ '^.+:(0|[1-9][0-9]*)$'
    AND regexp_replace(p_binding ->> 'sandboxSessionKey', ':(0|[1-9][0-9]*)$', '')
      = p_binding ->> 'sessionId'
    AND grant_row.authorization_id = p_binding ->> 'authorizationId'
    AND grant_row.allocation_id = p_binding ->> 'allocationId'
  FOR UPDATE;
  IF NOT FOUND OR authority.status <> 'active' OR authority.expires_at <= request_time THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT FROM uts.accounts AS account
    WHERE account.id = authority.account_id AND account.status = 'active'
      AND NOT uts.subject_revoked_since(account.id, authority.created_at)
  ) OR (authority.org_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM uts.org_memberships AS membership
    WHERE membership.org_id = authority.org_id AND membership.account_id = authority.account_id
      AND membership.status = 'active'
  )) THEN
    RETURN;
  END IF;

  issued_at := to_timestamp((p_binding ->> 'iat')::double precision);
  deadline := least(
    to_timestamp((p_binding ->> 'exp')::double precision),
    date_trunc('second', authority.expires_at),
    issued_at + interval '24 hours'
  );
  IF issued_at > request_time + interval '1 minute' OR deadline <= greatest(request_time, issued_at) THEN
    RETURN;
  END IF;

  SELECT * INTO held FROM uts.runtime_handles AS handle WHERE handle.sandbox_grant_id = authority.id;
  IF FOUND THEN
    IF held.expires_at <= request_time OR (
      (held.binding - 'exp') #- '{fence,connectionId}' #- '{fence,connectionOrdinal}'
    ) IS DISTINCT FROM ((p_binding - 'exp') #- '{fence,connectionId}' #- '{fence,connectionOrdinal}') THEN
      RETURN;
    END IF;
    deadline := least(deadline, held.expires_at);
    IF (held.binding -> 'fence') IS DISTINCT FROM (p_binding -> 'fence') AND (
      held.binding #>> '{fence,connectionId}' = p_binding #>> '{fence,connectionId}'
      OR coalesce((p_binding #>> '{fence,connectionOrdinal}')::bigint, -1)
         <= coalesce((held.binding #>> '{fence,connectionOrdinal}')::bigint, -1)
    ) THEN
      RETURN;
    END IF;
  END IF;
  checked := jsonb_set(p_binding, '{exp}', to_jsonb(extract(epoch FROM deadline)::bigint));
  reused := coalesce(held.credential_hash = p_previous AND held.binding = checked, false);
  IF NOT reused THEN
    INSERT INTO uts.runtime_handles (sandbox_grant_id, credential_hash, binding, expires_at)
    VALUES (authority.id, p_hash, checked, deadline)
    ON CONFLICT (sandbox_grant_id) DO UPDATE SET
      credential_hash = excluded.credential_hash, binding = excluded.binding,
      expires_at = excluded.expires_at;
  END IF;
  PERFORM uts.write_system_audit_event(
    p_environment, 'ai.kilo.uts.runtime_handle.issued', 6003,
    CASE WHEN held.sandbox_grant_id IS NULL THEN 1 ELSE 2 END, authority.account_id,
    jsonb_build_object('grantId', authority.id, 'runtimeGrantId', checked ->> 'grantId',
      'workload', 'cloud-agent-next', 'org', authority.org_id)
  );
  claims := checked || jsonb_strip_nulls(jsonb_build_object(
    'aud', 'cloud-agent-next:runtime-credential-proxy',
    'userId', authority.account_id, 'orgId', authority.org_id
  ));
  RETURN NEXT;
END
$$;

CREATE FUNCTION uts.verify_runtime_handle(p_hash bytea, p_expiry_only boolean) RETURNS jsonb
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT handle.binding || jsonb_strip_nulls(jsonb_build_object(
    'aud', 'cloud-agent-next:runtime-credential-proxy',
    'userId', grant_row.account_id, 'orgId', grant_row.org_id
  ))
  FROM uts.runtime_handles AS handle
  JOIN uts.sandbox_grants AS grant_row ON grant_row.id = handle.sandbox_grant_id
  JOIN uts.accounts AS account ON account.id = grant_row.account_id
  WHERE handle.credential_hash = p_hash AND (
    p_expiry_only OR (
      handle.expires_at > statement_timestamp()
      AND grant_row.expires_at > statement_timestamp()
      AND grant_row.status = 'active'
      AND account.status = 'active'
      AND NOT uts.subject_revoked_since(account.id, grant_row.created_at)
      AND (grant_row.org_id IS NULL OR EXISTS (
        SELECT FROM uts.org_memberships AS membership
        WHERE membership.account_id = grant_row.account_id AND membership.org_id = grant_row.org_id
          AND membership.status = 'active'
      ))
    )
  );
$$;

REVOKE ALL ON FUNCTION
  uts.issue_runtime_handle(text, bytea, bytea, jsonb),
  uts.verify_runtime_handle(bytea, boolean)
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  uts.issue_runtime_handle(text, bytea, bytea, jsonb),
  uts.verify_runtime_handle(bytea, boolean)
TO uts_app;
