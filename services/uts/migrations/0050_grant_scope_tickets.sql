-- A one-time ticket minted from a first-party refresh grant for an audience that the ticket
-- mapping (`UTS_TICKET_SCOPE_MAPPING`) names, such as `cloud-agent-stream`. Such an audience is
-- not a scope audience, so `uts.issue_ticket` refuses it. The Worker admits only a client the
-- mapping's `grant` entry lists, and this function requires the grant to hold that entry's
-- ordinary registered scope (`p_scope`), which already reads the object the ticket opens.
--
-- * The statement admits exactly one tuple, whatever the caller passes: the `kilo-mobile` client,
--   the `cloud-agent-stream` audience with the `stream` purpose, and the
--   `kilo-api:cloud-agent.sessions.read` scope. Any other answers `invalid_target` before a read.
-- * The grant, its device session and the account must be live, the DPoP key must be the grant's
--   and the proof's `jti` new, exactly as in `uts.issue_ticket`. A widget grant mints nothing.
-- * `p_scope` must be one of the grant's own scopes.
-- * The ticket's organization is the grant's own when the grant is bound to one, and otherwise the
--   requested `p_org_id`: the account must be an active member, meet the organization's SSO rule
--   with the grant's sign-in and hold a role the scope allows, as `uts.issue_web_session_ticket`
--   checks. A grant bound to one organization mints nothing for another.
-- * The ticket expires after 60 seconds, or earlier at the grant's idle or absolute deadline.
-- Redemption is `uts.redeem_ticket` unchanged: a grant-backed ticket is live while its grant and
-- the organization rule it was minted under are.

SET LOCAL ROLE uts_owner;

CREATE FUNCTION uts.issue_grant_scope_ticket(
  p_environment text,
  p_token_hash bytea,
  p_grant_id uuid,
  p_client_id text,
  p_dpop_jkt bytea,
  p_dpop_jti text,
  p_ticket_hash bytea,
  p_purpose uts.ticket_purpose,
  p_audience text,
  p_resource text,
  p_scope text,
  p_org_id uuid
) RETURNS TABLE (outcome text, ticket_expires_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  grant_row record;
  ticket_org uuid;
  membership_state uts.membership_status;
  member_role uts.org_role;
  enforcement uts.sso_enforcement;
BEGIN
  PERFORM uts.require_inputs(
    'uts.issue_grant_scope_ticket',
    p_environment IS NOT NULL AND p_token_hash IS NOT NULL AND p_grant_id IS NOT NULL
      AND p_client_id IS NOT NULL AND p_dpop_jkt IS NOT NULL AND p_dpop_jti IS NOT NULL
      AND p_ticket_hash IS NOT NULL AND p_purpose IS NOT NULL AND p_audience IS NOT NULL
      AND p_scope IS NOT NULL
  );
  IF p_client_id IS DISTINCT FROM 'kilo-mobile'
    OR p_audience IS DISTINCT FROM 'cloud-agent-stream'
    OR p_purpose IS DISTINCT FROM 'stream'
    OR p_scope IS DISTINCT FROM 'kilo-api:cloud-agent.sessions.read'
  THEN
    outcome := 'invalid_target';
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT * INTO grant_row FROM uts.read_refresh_grant(p_token_hash);
  IF NOT FOUND
    OR grant_row.id IS DISTINCT FROM p_grant_id
    OR grant_row.client_id IS DISTINCT FROM p_client_id
    OR grant_row.grant_status IS DISTINCT FROM 'active'
    OR grant_row.session_status IS DISTINCT FROM 'active'
    OR grant_row.account_status IS DISTINCT FROM 'active'
    OR NOT coalesce(grant_row.expires_at > now(), false)
    OR NOT coalesce(grant_row.idle_expires_at > now(), false)
    OR EXISTS (
      SELECT 1 FROM uts.refresh_grants AS widget
      WHERE widget.id = grant_row.id AND widget.parent_grant_id IS NOT NULL
    )
  THEN
    outcome := 'invalid_grant';
    RETURN NEXT;
    RETURN;
  END IF;
  IF grant_row.dpop_jkt IS DISTINCT FROM p_dpop_jkt THEN
    IF uts.claim_denied_audit('first_party', grant_row.id) THEN
      PERFORM uts.write_audit_event(
        p_environment, 'ai.kilo.uts.ticket.denied', 6003, 1, 'denied', 'dpop key mismatch',
        grant_row.account_id,
        jsonb_build_object('clientId', uts.audit_client_id(grant_row.client_id), 'grantId', grant_row.id)
      );
    END IF;
    outcome := 'dpop_mismatch';
    RETURN NEXT;
    RETURN;
  END IF;
  INSERT INTO uts.dpop_proofs (jkt, jti, expires_at)
  VALUES (grant_row.dpop_jkt, p_dpop_jti, now() + interval '121 seconds')
  ON CONFLICT ON CONSTRAINT dpop_proofs_pkey DO NOTHING;
  IF NOT FOUND THEN
    outcome := 'dpop_replay';
    RETURN NEXT;
    RETURN;
  END IF;
  IF NOT coalesce(p_scope = ANY (grant_row.allowed_scopes), false) THEN
    outcome := 'invalid_target';
    RETURN NEXT;
    RETURN;
  END IF;
  IF grant_row.org_id IS NOT NULL AND p_org_id IS DISTINCT FROM grant_row.org_id
    AND p_org_id IS NOT NULL
  THEN
    outcome := 'org_denied';
    RETURN NEXT;
    RETURN;
  END IF;
  ticket_org := coalesce(grant_row.org_id, p_org_id);
  IF ticket_org IS NOT NULL THEN
    SELECT membership.status, membership.role, policy.enforcement
    INTO membership_state, member_role, enforcement
    FROM uts.org_memberships AS membership
    LEFT JOIN uts.org_sso_policies AS policy ON policy.org_id = membership.org_id
    WHERE membership.org_id = ticket_org AND membership.account_id = grant_row.account_id;
  END IF;
  IF uts.org_requirement_met(ticket_org, membership_state, enforcement, grant_row.amr) IS NOT TRUE
    OR NOT uts.role_allows_scopes(ARRAY[p_scope], member_role)
  THEN
    outcome := 'org_denied';
    RETURN NEXT;
    RETURN;
  END IF;

  INSERT INTO uts.tickets (
    ticket_hash, purpose, audience, account_id, resource, expires_at, grant_id, client_id, org_id
  ) VALUES (
    p_ticket_hash, p_purpose, p_audience, grant_row.account_id, p_resource,
    least(now() + interval '60 seconds', grant_row.idle_expires_at, grant_row.expires_at),
    grant_row.id, grant_row.client_id, ticket_org
  ) RETURNING uts.tickets.expires_at INTO ticket_expires_at;
  PERFORM uts.write_audit_event(
    p_environment, 'ai.kilo.uts.ticket.issued', 6003, 1, 'success', NULL, grant_row.account_id,
    jsonb_build_object(
      'ticketRef', uts.credential_reference(p_ticket_hash),
      'purpose', p_purpose,
      'audience', p_audience,
      'clientId', uts.audit_client_id(grant_row.client_id),
      'grantId', grant_row.id,
      'org', ticket_org
    )
  );
  outcome := 'issued';
  RETURN NEXT;
END
$$;

GRANT EXECUTE ON FUNCTION
  uts.issue_grant_scope_ticket(
    text, bytea, uuid, text, bytea, text, bytea, uts.ticket_purpose, text, text, text, uuid
  )
TO uts_app;
