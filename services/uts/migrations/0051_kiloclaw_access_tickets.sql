SET LOCAL ROLE uts_owner;

CREATE TABLE uts.kiloclaw_access_tickets (
  ticket_hash uts.sha256 PRIMARY KEY,
  environment text NOT NULL CHECK (environment IN ('production', 'staging', 'development')),
  session_id uuid NOT NULL REFERENCES uts.browser_sessions (id) ON DELETE CASCADE,
  org_id uuid,
  instance_id uuid NOT NULL,
  host text NOT NULL CHECK (length(host) BETWEEN 1 AND 253),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '60 seconds',
  consumed_at timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '60 seconds')
);
CREATE INDEX kiloclaw_access_tickets_expiry_idx ON uts.kiloclaw_access_tickets (expires_at);
CREATE INDEX kiloclaw_access_tickets_session_idx ON uts.kiloclaw_access_tickets (session_id);

CREATE FUNCTION uts.kiloclaw_access_org_allowed(p_org uuid, p_session uts.browser_sessions)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_org IS NULL THEN RETURN true; END IF;
  IF NOT uts.organization_authority_unheld(p_org) THEN RETURN false; END IF;
  RETURN EXISTS (
    SELECT FROM uts.org_memberships AS member
    LEFT JOIN uts.org_sso_policies AS policy ON policy.org_id = member.org_id
    WHERE member.org_id = p_org AND member.account_id = (p_session).account_id
      AND member.status = 'active'
      AND (policy.enforcement IS DISTINCT FROM 'required' OR EXISTS (
        SELECT FROM uts.sso_connections AS connection
        WHERE connection.org_id = p_org AND connection.status = 'active'
          AND connection.workos_connection_id = (p_session).sso_connection_id
          AND connection.workos_organization_id = (p_session).sso_organization_id
          AND 'sso' = ANY((p_session).handle_amr)
      ))
  );
END
$$;

-- Only the Web BFF may supply the instance/host after resolving the instance from its registry.
-- The session supplies the authorizer; the KiloClaw gateway independently resolves its owner.
CREATE FUNCTION uts.issue_kiloclaw_access_ticket(
  p_environment text, p_handle_hash bytea, p_assertion_jkt bytea, p_assertion_jti text,
  p_assertion_expires_at timestamptz, p_ticket_hash bytea, p_instance uuid, p_host text, p_org uuid
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  live uts.browser_sessions%ROWTYPE;
BEGIN
  IF NOT uts.accept_client_assertion(p_assertion_jkt, p_assertion_jti, p_assertion_expires_at) THEN
    RETURN 'assertion_replay';
  END IF;
  SELECT * INTO live FROM uts.live_web_session(p_handle_hash);
  IF NOT FOUND THEN
    RETURN 'invalid_session';
  END IF;
  IF NOT uts.kiloclaw_access_org_allowed(p_org, live) THEN
    RETURN 'org_denied';
  END IF;
  INSERT INTO uts.kiloclaw_access_tickets (ticket_hash, environment, session_id, org_id, instance_id, host)
  VALUES (p_ticket_hash, p_environment, live.id, p_org, p_instance, p_host);
  PERFORM uts.write_audit_event(
    p_environment, 'ai.kilo.uts.ticket.issued', 6003, 1, 'success', NULL, live.account_id,
    jsonb_strip_nulls(jsonb_build_object(
      'ticketRef', uts.credential_reference(p_ticket_hash), 'purpose', 'browser-access',
      'audience', 'kiloclaw-gateway', 'clientId', 'kilo-web', 'org', p_org
    ))
  );
  RETURN 'issued';
END
$$;

-- This function is exclusive to the KiloClaw gateway/browser-access purpose. A mismatch never
-- spends a ticket, and a concurrent redeemer must recheck expiry after acquiring the row lock.
CREATE FUNCTION uts.consume_kiloclaw_access_ticket(
  p_environment text, p_ticket_hash bytea, p_instance uuid, p_host text, p_org uuid, p_account text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  candidate uts.kiloclaw_access_tickets%ROWTYPE;
BEGIN
  SELECT ticket.* INTO candidate FROM uts.kiloclaw_access_tickets AS ticket
  WHERE ticket.ticket_hash = p_ticket_hash AND ticket.environment = p_environment
    AND ticket.instance_id = p_instance AND ticket.host = p_host
    AND ticket.org_id IS NOT DISTINCT FROM p_org AND ticket.consumed_at IS NULL
  FOR UPDATE;
  IF NOT FOUND OR candidate.expires_at <= clock_timestamp() THEN RETURN false; END IF;

  IF NOT EXISTS (
    SELECT FROM uts.browser_sessions AS session
    JOIN uts.accounts AS account ON account.id = session.account_id
    WHERE session.id = candidate.session_id AND session.account_id = p_account
      AND session.status = 'active' AND account.status = 'active'
      AND session.expires_at > clock_timestamp() AND session.idle_expires_at > clock_timestamp()
      AND NOT uts.subject_revoked_since(session.account_id, candidate.created_at)
      AND uts.kiloclaw_access_org_allowed(candidate.org_id, session)
  ) THEN RETURN false; END IF;
  UPDATE uts.kiloclaw_access_tickets AS ticket SET consumed_at = clock_timestamp()
  WHERE ticket.ticket_hash = candidate.ticket_hash AND ticket.expires_at > clock_timestamp();
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM uts.write_audit_event(
    p_environment, 'ai.kilo.uts.ticket.redeemed', 6003, 2, 'success', NULL, p_account,
    jsonb_strip_nulls(jsonb_build_object(
      'ticketRef', uts.credential_reference(p_ticket_hash), 'purpose', 'browser-access',
      'audience', 'kiloclaw-gateway', 'org', p_org
    ))
  );
  RETURN true;
END
$$;

CREATE FUNCTION uts.maintain_kiloclaw_access_tickets() RETURNS TABLE (kind text, deleted integer)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH expired AS (
    SELECT ticket_hash FROM uts.kiloclaw_access_tickets WHERE expires_at <= now()
    ORDER BY expires_at LIMIT 5000 FOR UPDATE SKIP LOCKED
  ), cleared AS (
    DELETE FROM uts.kiloclaw_access_tickets AS ticket USING expired
    WHERE ticket.ticket_hash = expired.ticket_hash RETURNING 1
  )
  SELECT 'kiloclaw_access_tickets'::text, count(*)::integer FROM cleared;
$$;

REVOKE ALL ON FUNCTION
  uts.kiloclaw_access_org_allowed(uuid, uts.browser_sessions),
  uts.issue_kiloclaw_access_ticket(text, bytea, bytea, text, timestamptz, bytea, uuid, text, uuid),
  uts.consume_kiloclaw_access_ticket(text, bytea, uuid, text, uuid, text),
  uts.maintain_kiloclaw_access_tickets()
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  uts.issue_kiloclaw_access_ticket(text, bytea, bytea, text, timestamptz, bytea, uuid, text, uuid),
  uts.consume_kiloclaw_access_ticket(text, bytea, uuid, text, uuid, text),
  uts.maintain_kiloclaw_access_tickets()
TO uts_app;
