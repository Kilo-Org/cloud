SET LOCAL ROLE uts_owner;

CREATE TABLE uts.preview_sessions (
  ticket_hash bytea PRIMARY KEY REFERENCES uts.tickets(ticket_hash) ON DELETE CASCADE,
  credential_hash bytea NOT NULL UNIQUE CHECK (octet_length(credential_hash) = 32),
  binding jsonb NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE FUNCTION uts.preview_session_parent_deadline(p_ticket uts.tickets) RETURNS timestamptz
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT least(session.expires_at, session.idle_expires_at)
  FROM uts.browser_sessions AS session
  JOIN uts.accounts AS account ON account.id = session.account_id
  LEFT JOIN uts.org_memberships AS membership
    ON membership.org_id = p_ticket.org_id AND membership.account_id = p_ticket.account_id
  LEFT JOIN uts.org_sso_policies AS policy ON policy.org_id = p_ticket.org_id
  WHERE session.id = p_ticket.web_session_id
    AND session.account_id = p_ticket.account_id
    AND session.status = 'active'
    AND session.handle_hash IS NOT NULL
    AND account.status = 'active'
    AND NOT uts.subject_revoked_since(session.account_id, session.handle_issued_at)
    AND uts.org_requirement_met(
      p_ticket.org_id, membership.status, policy.enforcement, session.handle_amr
    )
    AND uts.role_allows_scopes(ARRAY['cloud-agent-next:sessions.preview'], membership.role);
$$;

CREATE FUNCTION uts.inspect_preview_entry(p_hash bytea, p_resource text) RETURNS jsonb
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object('userId', ticket.account_id, 'organizationId', ticket.org_id))
  FROM uts.tickets AS ticket
  WHERE ticket.ticket_hash = p_hash AND ticket.resource = p_resource
    AND ticket.status = 'issued' AND ticket.expires_at > statement_timestamp()
    AND ticket.purpose = 'preview' AND ticket.audience = 'cloud-agent-preview'
    AND ticket.client_id = 'kilo-web'
    AND uts.preview_session_parent_deadline(ticket) > statement_timestamp();
$$;

CREATE FUNCTION uts.issue_preview_session(
  p_environment text, p_ticket_hash bytea, p_hash bytea, p_resource text, p_binding jsonb
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  ticket uts.tickets%ROWTYPE;
  deadline timestamptz;
  live_until timestamptz;
BEGIN
  SELECT * INTO ticket FROM uts.tickets AS stored WHERE stored.ticket_hash = p_ticket_hash
  FOR UPDATE;
  IF NOT FOUND OR ticket.status <> 'issued' OR ticket.expires_at <= statement_timestamp()
    OR ticket.purpose <> 'preview' OR ticket.audience <> 'cloud-agent-preview'
    OR ticket.resource IS DISTINCT FROM p_resource OR ticket.web_session_id IS NULL
    OR ticket.client_id IS DISTINCT FROM 'kilo-web' THEN
    RETURN NULL;
  END IF;
  live_until := uts.preview_session_parent_deadline(ticket);
  IF live_until IS NULL THEN
    RETURN NULL;
  END IF;
  deadline := date_trunc('second', least(live_until, statement_timestamp() + interval '1 hour'));
  IF deadline <= statement_timestamp() THEN
    RETURN NULL;
  END IF;
  PERFORM 1 FROM uts.redeem_ticket(p_environment, p_ticket_hash, 'cloud-agent-preview', 'preview', p_resource)
  WHERE outcome = 'redeemed';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  INSERT INTO uts.preview_sessions (ticket_hash, credential_hash, binding, expires_at)
  VALUES (ticket.ticket_hash, p_hash, p_binding, deadline);
  PERFORM uts.write_system_audit_event(
    p_environment, 'ai.kilo.uts.preview_session.issued', 6003, 1, ticket.account_id,
    jsonb_build_object('ticketRef', uts.credential_reference(p_ticket_hash),
      'sessionId', ticket.web_session_id, 'org', ticket.org_id, 'workload', 'cloud-agent-next')
  );
  RETURN extract(epoch FROM deadline)::integer;
END
$$;

CREATE FUNCTION uts.verify_preview_session(p_hash bytea, p_host text) RETURNS jsonb
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT preview.binding || jsonb_strip_nulls(jsonb_build_object(
    'expiresAt', extract(epoch FROM preview.expires_at)::integer,
    'userId', ticket.account_id, 'organizationId', ticket.org_id
  ))
  FROM uts.preview_sessions AS preview
  JOIN uts.tickets AS ticket ON ticket.ticket_hash = preview.ticket_hash
  WHERE preview.credential_hash = p_hash AND preview.binding ->> 'host' = p_host
    AND preview.expires_at > statement_timestamp()
    AND uts.preview_session_parent_deadline(ticket) > statement_timestamp();
$$;

REVOKE ALL ON FUNCTION
  uts.preview_session_parent_deadline(uts.tickets),
  uts.inspect_preview_entry(bytea, text),
  uts.issue_preview_session(text, bytea, bytea, text, jsonb),
  uts.verify_preview_session(bytea, text)
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  uts.inspect_preview_entry(bytea, text),
  uts.issue_preview_session(text, bytea, bytea, text, jsonb),
  uts.verify_preview_session(bytea, text)
TO uts_app;
