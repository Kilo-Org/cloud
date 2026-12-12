-- Contract C3 (G4Fix): a one-time ticket minted from a live browser session instead of a
-- first-party refresh grant, for the cloud-agent stream, terminal and preview routes.
--
-- * `uts.tickets` gains the browser session the ticket was minted from. A ticket names exactly one
--   source: the grant it was minted from (`grant_id`, the `/tickets` path) or the browser session
--   (`web_session_id`, the BFF path). Redemption checks the same source is live, so ending the
--   session (or the grant) ends the ticket.
-- * `uts.issue_web_session_ticket` mints the ticket from the live session, recording the client
--   assertion's `jti` and, for an organization ticket, the same membership, SSO and role checks
--   `uts.mint_web_session_token` makes. Outcomes: `issued`, `invalid_session`, `org_denied`,
--   `assertion_replay`.
-- * `uts.redeem_ticket` (the five-argument form of 0020) now accepts either source. Its answer is
--   unchanged: a browser-session ticket answers its session id as `ticket_grant`, so the redeemer's
--   `sid` is the session it opens.

SET LOCAL ROLE uts_owner;

ALTER TABLE uts.tickets
  ALTER COLUMN grant_id DROP NOT NULL,
  ADD COLUMN web_session_id uuid,
  ADD CONSTRAINT tickets_source_shape CHECK (num_nonnulls(grant_id, web_session_id) = 1);

CREATE FUNCTION uts.issue_web_session_ticket(
  p_environment text,
  p_handle_hash bytea,
  p_assertion_jkt bytea,
  p_assertion_jti text,
  p_assertion_expires_at timestamptz,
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
  live uts.browser_sessions%ROWTYPE;
  membership_state uts.membership_status;
  member_role uts.org_role;
  enforcement uts.sso_enforcement;
BEGIN
  PERFORM uts.require_inputs(
    'uts.issue_web_session_ticket',
    p_environment IS NOT NULL AND p_handle_hash IS NOT NULL AND p_assertion_jkt IS NOT NULL
      AND p_assertion_jti IS NOT NULL AND p_assertion_expires_at IS NOT NULL
      AND p_ticket_hash IS NOT NULL AND p_purpose IS NOT NULL AND p_audience IS NOT NULL
      AND p_scope IS NOT NULL
  );
  IF p_purpose = 'sign_in' THEN
    RAISE EXCEPTION 'a sign-in ticket is not minted from a browser session' USING ERRCODE = '22023';
  END IF;
  IF NOT uts.accept_client_assertion(p_assertion_jkt, p_assertion_jti, p_assertion_expires_at) THEN
    outcome := 'assertion_replay';
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT * INTO live FROM uts.live_web_session(p_handle_hash);
  IF NOT FOUND THEN
    outcome := 'invalid_session';
    RETURN NEXT;
    RETURN;
  END IF;
  IF p_org_id IS NOT NULL THEN
    SELECT membership.status, membership.role, policy.enforcement
    INTO membership_state, member_role, enforcement
    FROM uts.org_memberships AS membership
    LEFT JOIN uts.org_sso_policies AS policy ON policy.org_id = membership.org_id
    WHERE membership.org_id = p_org_id AND membership.account_id = live.account_id;
  END IF;
  IF uts.org_requirement_met(p_org_id, membership_state, enforcement, live.handle_amr) IS NOT TRUE
    OR NOT uts.role_allows_scopes(ARRAY[p_scope], member_role)
  THEN
    outcome := 'org_denied';
    RETURN NEXT;
    RETURN;
  END IF;
  -- No idle refresh here: updating the session row after `uts.live_web_session` read it would take
  -- the session lock after the account read that subject revocation takes first (0021). The
  -- ticket lives at most 60 seconds and cannot outlive the session's idle or absolute deadline.
  INSERT INTO uts.tickets (
    ticket_hash, purpose, audience, account_id, resource, expires_at, grant_id, client_id, org_id,
    web_session_id
  ) VALUES (
    p_ticket_hash, p_purpose, p_audience, live.account_id, p_resource,
    least(now() + interval '60 seconds', live.idle_expires_at, live.expires_at),
    NULL, 'kilo-web', p_org_id, live.id
  ) RETURNING uts.tickets.expires_at INTO ticket_expires_at;
  PERFORM uts.write_audit_event(
    p_environment, 'ai.kilo.uts.ticket.issued', 6003, 1, 'success', NULL, live.account_id,
    jsonb_build_object(
      'grantType', 'browser_session',
      'ticketRef', uts.credential_reference(p_ticket_hash),
      'purpose', p_purpose,
      'audience', p_audience,
      'clientId', 'kilo-web',
      'sessionId', live.id,
      'org', p_org_id
    )
  );
  outcome := 'issued';
  RETURN NEXT;
END
$$;

-- `uts.redeem_ticket()` of 0020, with the ticket's source generalized: a grant-backed ticket is
-- live while its grant, device session and account are; a browser-session ticket is live while its
-- session and account are. An organization ticket keeps the membership and SSO rule it was minted
-- under. Every other answer is `unknown`, and the audit rows are as before.
CREATE OR REPLACE FUNCTION uts.redeem_ticket(
  p_environment text,
  p_ticket_hash bytea,
  p_audience text,
  p_purpose uts.ticket_purpose,
  p_resource text
)
RETURNS TABLE (
  outcome text,
  ticket_account text,
  ticket_purpose uts.ticket_purpose,
  ticket_resource text,
  ticket_org uuid,
  ticket_grant uuid,
  ticket_client text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  ticket uts.tickets%ROWTYPE;
  live boolean;
BEGIN
  PERFORM uts.require_inputs(
    'uts.redeem_ticket',
    p_environment IS NOT NULL AND p_ticket_hash IS NOT NULL AND p_audience IS NOT NULL
      AND p_purpose IS NOT NULL
  );
  SELECT * INTO ticket FROM uts.tickets AS stored WHERE stored.ticket_hash = p_ticket_hash
  FOR UPDATE;
  IF NOT FOUND THEN
    outcome := 'unknown';
    RETURN NEXT;
    RETURN;
  END IF;
  IF ticket.status = 'consumed' THEN
    UPDATE uts.tickets AS stored SET denied_audited_at = now()
    -- The first use after the consumption writes the row; a wrong-audience row before it does not
    -- count.
    WHERE stored.ticket_hash = p_ticket_hash
      AND (stored.denied_audited_at IS NULL OR stored.denied_audited_at < stored.consumed_at);
    IF FOUND THEN
      PERFORM uts.write_audit_event(
        p_environment, 'ai.kilo.uts.ticket.reused', 6003, 2, 'denied', 'ticket used before',
        ticket.account_id,
        jsonb_build_object(
          'ticketRef', uts.credential_reference(p_ticket_hash),
          'purpose', ticket.purpose,
          'audience', ticket.audience,
          'grantId', coalesce(ticket.grant_id, ticket.web_session_id)
        )
      );
    END IF;
    outcome := 'unknown';
    RETURN NEXT;
    RETURN;
  END IF;
  IF NOT ticket.expires_at > now() THEN
    outcome := 'unknown';
    RETURN NEXT;
    RETURN;
  END IF;
  IF ticket.audience IS DISTINCT FROM p_audience
    OR ticket.purpose IS DISTINCT FROM p_purpose
    OR ticket.resource IS DISTINCT FROM p_resource
  THEN
    UPDATE uts.tickets AS stored SET denied_audited_at = now()
    WHERE stored.ticket_hash = p_ticket_hash
      AND (stored.denied_audited_at IS NULL OR stored.denied_audited_at <= now() - interval '1 minute');
    IF FOUND THEN
      PERFORM uts.write_audit_event(
        p_environment, 'ai.kilo.uts.ticket.denied', 6003, 2, 'denied',
        CASE
          WHEN ticket.audience IS DISTINCT FROM p_audience THEN 'audience mismatch'
          WHEN ticket.purpose IS DISTINCT FROM p_purpose THEN 'purpose mismatch'
          ELSE 'resource mismatch'
        END,
        ticket.account_id,
        jsonb_build_object(
          'ticketRef', uts.credential_reference(p_ticket_hash),
          'purpose', ticket.purpose,
          'audience', ticket.audience,
          'grantId', coalesce(ticket.grant_id, ticket.web_session_id)
        )
      );
    END IF;
    outcome := 'unknown';
    RETURN NEXT;
    RETURN;
  END IF;
  IF ticket.grant_id IS NOT NULL THEN
    -- The grant, its device session and the account must be live, and an organization ticket
    -- needs the membership and SSO requirement it was minted under (design 5.8).
    SELECT true INTO live
    FROM uts.refresh_grants AS grant_row
    JOIN uts.device_sessions AS session ON session.id = grant_row.device_session_id
    JOIN uts.accounts AS account ON account.id = grant_row.account_id
    LEFT JOIN uts.org_memberships AS membership
      ON membership.org_id = ticket.org_id AND membership.account_id = ticket.account_id
    LEFT JOIN uts.org_sso_policies AS policy ON policy.org_id = ticket.org_id
    WHERE grant_row.id = ticket.grant_id
      AND grant_row.status = 'active'
      AND grant_row.expires_at > now()
      AND grant_row.idle_expires_at > now()
      AND session.status = 'active'
      AND account.status = 'active'
      AND uts.org_requirement_met(ticket.org_id, membership.status, policy.enforcement, session.amr);
  ELSE
    -- A browser-session ticket is live while its session and account are, under the same
    -- organization rule its handle's sign-in met at mint.
    SELECT true INTO live
    FROM uts.browser_sessions AS session
    JOIN uts.accounts AS account ON account.id = session.account_id
    LEFT JOIN uts.org_memberships AS membership
      ON membership.org_id = ticket.org_id AND membership.account_id = ticket.account_id
    LEFT JOIN uts.org_sso_policies AS policy ON policy.org_id = ticket.org_id
    WHERE session.id = ticket.web_session_id
      AND session.status = 'active'
      AND session.idle_expires_at > now()
      AND session.expires_at > now()
      AND session.handle_hash IS NOT NULL
      AND account.status = 'active'
      AND NOT uts.subject_revoked_since(session.account_id, session.handle_issued_at)
      AND uts.org_requirement_met(
        ticket.org_id, membership.status, policy.enforcement, session.handle_amr
      );
  END IF;
  IF live IS NULL THEN
    outcome := 'unknown';
    RETURN NEXT;
    RETURN;
  END IF;

  UPDATE uts.tickets AS stored SET status = 'consumed', consumed_at = now()
  WHERE stored.ticket_hash = p_ticket_hash;
  PERFORM uts.write_audit_event(
    p_environment, 'ai.kilo.uts.ticket.redeemed', 6003, 2, 'success', NULL, ticket.account_id,
    jsonb_build_object(
      'ticketRef', uts.credential_reference(p_ticket_hash),
      'purpose', ticket.purpose,
      'audience', ticket.audience,
      'grantId', coalesce(ticket.grant_id, ticket.web_session_id)
    )
  );
  outcome := 'redeemed';
  ticket_account := ticket.account_id;
  ticket_purpose := ticket.purpose;
  ticket_resource := ticket.resource;
  ticket_org := ticket.org_id;
  ticket_grant := coalesce(ticket.grant_id, ticket.web_session_id);
  ticket_client := ticket.client_id;
  RETURN NEXT;
END
$$;

GRANT EXECUTE ON FUNCTION
  uts.issue_web_session_ticket(
    text, bytea, bytea, text, timestamptz, bytea, uts.ticket_purpose, text, text, text, uuid
  ),
  uts.redeem_ticket(text, bytea, text, uts.ticket_purpose, text)
TO uts_app;
