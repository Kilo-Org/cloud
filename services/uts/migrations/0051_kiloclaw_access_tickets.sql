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
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_org IS NULL OR EXISTS (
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

-- This table and function are exclusive to the KiloClaw gateway/browser-access purpose. The
-- tuple check is in the same atomic UPDATE as consumption, so a mismatch does not burn the ticket.
CREATE FUNCTION uts.consume_kiloclaw_access_ticket(
  p_environment text, p_ticket_hash bytea, p_instance uuid, p_host text, p_org uuid, p_account text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE uts.kiloclaw_access_tickets AS ticket SET consumed_at = now()
  WHERE ticket.ticket_hash = p_ticket_hash AND ticket.environment = p_environment
    AND ticket.instance_id = p_instance AND ticket.host = p_host
    AND ticket.org_id IS NOT DISTINCT FROM p_org
    AND ticket.consumed_at IS NULL AND ticket.expires_at > now()
    AND EXISTS (
      SELECT FROM uts.browser_sessions AS session
      JOIN uts.accounts AS account ON account.id = session.account_id
      WHERE session.id = ticket.session_id AND session.account_id = p_account
        AND session.status = 'active' AND account.status = 'active'
        AND session.expires_at > now() AND session.idle_expires_at > now()
        AND NOT uts.subject_revoked_since(session.account_id, ticket.created_at)
        AND uts.kiloclaw_access_org_allowed(ticket.org_id, session)
    );
  IF NOT FOUND THEN
    RETURN false;
  END IF;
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
