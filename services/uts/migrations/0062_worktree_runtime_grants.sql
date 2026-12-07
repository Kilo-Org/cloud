SET LOCAL ROLE uts_owner;

CREATE TABLE uts.worktree_runtime_grants (
  id uuid PRIMARY KEY,
  account_id uts.account_id NOT NULL REFERENCES uts.accounts(id) ON DELETE CASCADE,
  browser_session_id uuid NOT NULL REFERENCES uts.browser_sessions(id) ON DELETE CASCADE,
  org_id uuid,
  subject_issued_at timestamptz NOT NULL,
  subject_kid text NOT NULL,
  destination jsonb NOT NULL,
  binding jsonb NOT NULL,
  issued_at timestamptz NOT NULL,
  deadline timestamptz NOT NULL
);
CREATE UNIQUE INDEX worktree_runtime_grants_destination_idx
  ON uts.worktree_runtime_grants ((destination->>'destinationSessionId'));

CREATE TABLE uts.worktree_runtime_grant_revocations (
  id uuid PRIMARY KEY,
  binding jsonb NOT NULL
);

CREATE FUNCTION uts.check_worktree_browser_source(
  p_account_id text, p_browser_session_id uuid, p_org_id uuid, p_subject_issued_at timestamptz,
  p_subject_kid text
) RETURNS timestamptz
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.expires_at
    FROM uts.browser_sessions AS s
    JOIN uts.accounts AS a ON a.id = s.account_id
    LEFT JOIN uts.org_memberships AS m ON m.account_id = s.account_id AND m.org_id = $3
    LEFT JOIN uts.org_sso_policies AS p ON p.org_id = m.org_id
   WHERE s.id = $2 AND s.account_id = $1
     AND a.status = 'active' AND s.status = 'active'
     AND s.expires_at > now() AND s.idle_expires_at > now()
     AND $4 >= date_trunc('second', s.handle_issued_at)
     AND NOT uts.subject_revoked_since($1, $4)
     AND NOT EXISTS (SELECT 1 FROM uts.runtime_delegation_revoked_keys WHERE kid = $5)
     AND uts.org_requirement_met($3, m.status, p.enforcement, s.handle_amr) IS TRUE
     AND (
       p.enforcement IS DISTINCT FROM 'required' OR EXISTS (
         SELECT 1 FROM uts.sso_connections AS connection
          WHERE connection.org_id = $3 AND connection.status = 'active'
            AND connection.workos_connection_id = s.sso_connection_id
            AND connection.workos_organization_id = s.sso_organization_id
       )
     )
$$;
REVOKE ALL ON FUNCTION uts.check_worktree_browser_source(text, uuid, uuid, timestamptz, text) FROM PUBLIC;

CREATE FUNCTION uts.worktree_runtime_grant(
  p_environment text, p_action text, p_destination jsonb, p_binding jsonb,
  p_browser_session_id uuid, p_subject_issued_at timestamptz, p_subject_kid text
) RETURNS TABLE (browser_session_id uuid, issued_at double precision, deadline double precision)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  grant_id uuid := (p_destination->>'grantId')::uuid;
  owner_id text := p_destination->>'ownerId';
  org_id uuid := (p_destination->>'organizationId')::uuid;
  source_deadline timestamptz;
  stored uts.worktree_runtime_grants;
  at_time timestamptz := date_trunc('second', now());
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('worktree_runtime_grant:' || grant_id::text, 0));
  IF p_action = 'revoke' THEN
    IF NOT EXISTS (
      SELECT FROM uts.worktree_runtime_grants AS g
       WHERE g.id = grant_id AND g.binding IS DISTINCT FROM p_binding
    ) THEN
      INSERT INTO uts.worktree_runtime_grant_revocations (id, binding) VALUES (grant_id, p_binding)
        ON CONFLICT DO NOTHING;
      -- The grant id is every issued bearer's `sid`: receivers refuse it from the feed.
      INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
      VALUES ('workflow_grant', grant_id::text, now() + interval '20 minutes')
        ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING;
    END IF;
    RETURN;
  END IF;
  IF EXISTS (SELECT FROM uts.worktree_runtime_grant_revocations AS r WHERE r.id = grant_id)
  THEN RETURN; END IF;
  PERFORM uts.lock_subject(owner_id);
  IF p_action = 'issue' THEN
    source_deadline := uts.check_worktree_browser_source(
      owner_id, p_browser_session_id, org_id, p_subject_issued_at, p_subject_kid);
    IF source_deadline IS NULL OR source_deadline < at_time + interval '1 second' THEN RETURN; END IF;
    INSERT INTO uts.worktree_runtime_grants (
      id, account_id, browser_session_id, org_id, subject_issued_at, subject_kid,
      destination, binding, issued_at, deadline
    ) VALUES (
      grant_id, owner_id, p_browser_session_id, org_id, p_subject_issued_at, p_subject_kid,
      p_destination, p_binding, at_time, least(date_trunc('second', source_deadline), at_time + interval '24 hours')
    ) ON CONFLICT DO NOTHING;
  END IF;

  SELECT g.* INTO stored FROM uts.worktree_runtime_grants AS g WHERE g.id = grant_id FOR UPDATE;
  IF NOT FOUND OR stored.binding IS DISTINCT FROM p_binding
    OR p_action NOT IN ('issue', 'renew')
    OR stored.deadline <= clock_timestamp()
    OR (p_action = 'issue' AND stored.browser_session_id IS DISTINCT FROM p_browser_session_id)
    OR uts.check_worktree_browser_source(stored.account_id, stored.browser_session_id,
      stored.org_id, stored.subject_issued_at, stored.subject_kid) IS NULL
  THEN RETURN; END IF;

  PERFORM uts.write_audit_event(p_environment, 'ai.kilo.uts.token.issued', 6003, 1, 'success', NULL,
    stored.account_id, jsonb_build_object('grantType', 'worktree_runtime', 'grantId', stored.id,
      'org', stored.org_id, 'destination', stored.destination->>'destinationSessionId',
      'workload', 'cloud-agent-next', 'action', p_action));
  RETURN QUERY SELECT stored.browser_session_id, extract(epoch FROM stored.issued_at)::double precision,
    extract(epoch FROM stored.deadline)::double precision;
END
$$;
REVOKE ALL ON FUNCTION uts.worktree_runtime_grant(text, text, jsonb, jsonb, uuid, timestamptz, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.worktree_runtime_grant(text, text, jsonb, jsonb, uuid, timestamptz, text) TO uts_app;
