-- Durable workflow grants (`@kilocode/uts-contracts`, `workflow-grants.ts`; design 5.3).
--
-- * A workflow grant is the consent a user gives in the browser for an automation that later runs
--   with no browser session: it names the user, the automation's purpose and STS workload, the
--   exact scopes and (optionally) an organization. The web app stores its `grant_id` on the
--   automation's configuration row and revokes it through `POST /account/devices/revoke`.
-- * `POST /account/workflow-grants` (`uts.create_workflow_grant`) is one BFF statement: the
--   `kilo-web` client assertion, the live browser session of its handle, the membership and SSO
--   requirement when an organization is named, the grant row and the audit row.
-- * `POST /internal/workflow-tokens` (`uts.mint_workflow_token`) turns a live grant into one
--   short-lived access token id for the grant's own workload. The statement refuses a grant of
--   another workload, a scope the grant lacks, a blocked account, a grant issued before a
--   subject-wide revocation, and a membership no longer holding a role the scope allows.
-- * Revocation writes one `workflow_grant` feed entry per grant, kept 20 minutes (the longest
--   token lifetime plus margin), so a verifier refuses the tokens already issued. An account
--   deletion cascades; subject-wide revocation and organization removal end the affected grants
--   and publish their SIDs in the same transaction.

SET LOCAL ROLE uts_owner;

ALTER TYPE uts.revocation_kind ADD VALUE 'workflow_grant';

CREATE TABLE uts.workflow_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uts.account_id NOT NULL REFERENCES uts.accounts (id) ON DELETE CASCADE,
  -- The automation's consent: its purpose, its STS workload, its exact scopes and its organization.
  purpose text NOT NULL CHECK (purpose ~ '^[a-z][a-z0-9-]{0,62}$'),
  requesting_workload text NOT NULL CHECK (requesting_workload ~ '^[a-z][a-z0-9-]{0,62}$'),
  client_id text NOT NULL CHECK (client_id = 'kilo-web'),
  allowed_scopes uts.scope_set NOT NULL,
  org_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  status uts.grant_status NOT NULL DEFAULT 'active',
  revoked_at timestamptz,
  CONSTRAINT workflow_grants_status_shape CHECK (
    (status = 'active' AND revoked_at IS NULL)
    OR (status = 'revoked' AND revoked_at IS NOT NULL)
  )
);
CREATE INDEX workflow_grants_account_idx ON uts.workflow_grants (account_id);

CREATE FUNCTION uts.end_workflow_grants_of(p_account_id text, p_org_id uuid) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  WITH ended AS (
    UPDATE uts.workflow_grants AS workflow
    SET status = 'revoked', revoked_at = now()
    WHERE workflow.account_id = p_account_id AND workflow.status = 'active'
      AND (p_org_id IS NULL OR workflow.org_id = p_org_id)
    RETURNING workflow.id
  )
  INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
  SELECT 'workflow_grant', ended.id::text, now() + interval '20 minutes' FROM ended
  ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING;
END
$$;

CREATE FUNCTION uts.end_subject_workflow_grants() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM uts.end_workflow_grants_of(NEW.id, NULL);
  RETURN NULL;
END
$$;

CREATE TRIGGER end_subject_workflow_grants
  AFTER UPDATE OF revoked_before ON uts.accounts
  FOR EACH ROW WHEN (NEW.revoked_before IS NOT NULL AND OLD.revoked_before IS DISTINCT FROM NEW.revoked_before)
  EXECUTE FUNCTION uts.end_subject_workflow_grants();

CREATE FUNCTION uts.end_removed_member_workflow_grants() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM uts.end_workflow_grants_of(NEW.account_id, NEW.org_id);
  RETURN NULL;
END
$$;

CREATE TRIGGER end_removed_member_workflow_grants
  AFTER UPDATE OF status ON uts.org_memberships
  FOR EACH ROW WHEN (OLD.status = 'active' AND NEW.status = 'removed')
  EXECUTE FUNCTION uts.end_removed_member_workflow_grants();

REVOKE EXECUTE ON FUNCTION uts.end_workflow_grants_of(text, uuid),
  uts.end_subject_workflow_grants(), uts.end_removed_member_workflow_grants() FROM PUBLIC;

CREATE TRIGGER workflow_grants_stay_revoked
  BEFORE UPDATE ON uts.workflow_grants
  FOR EACH ROW WHEN (OLD.status = 'revoked' AND NEW.status <> 'revoked')
  EXECUTE FUNCTION uts.refuse_reopening('status');

-- Only the functions below write the table; the app login reads it.
GRANT SELECT ON uts.workflow_grants TO uts_app;

-- POST /account/workflow-grants: the consent transition. `org_denied` when the session's account
-- is not an active member of the named organization in a role the scopes allow, or the
-- organization's SSO policy is not met by the session's sign-in methods. Outcomes: `created`,
-- `invalid_session`, `org_denied`, `assertion_replay`.
CREATE FUNCTION uts.create_workflow_grant(
  p_environment text,
  p_handle_hash bytea,
  p_assertion_jkt bytea,
  p_assertion_jti text,
  p_assertion_expires_at timestamptz,
  p_purpose text,
  p_requesting_workload text,
  p_scopes text[],
  p_org_id uuid
) RETURNS TABLE (outcome text, grant_id uuid)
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
  PERFORM uts.require_inputs('uts.create_workflow_grant',
    p_environment IS NOT NULL AND p_handle_hash IS NOT NULL AND p_assertion_jkt IS NOT NULL
    AND p_assertion_jti IS NOT NULL AND p_assertion_expires_at IS NOT NULL AND p_purpose IS NOT NULL
    AND p_requesting_workload IS NOT NULL AND p_scopes IS NOT NULL);
  IF p_purpose !~ '^[a-z][a-z0-9-]{0,62}$'
    OR p_requesting_workload !~ '^[a-z][a-z0-9-]{0,62}$'
    OR NOT uts.is_scope_set(p_scopes)
  THEN
    RAISE EXCEPTION 'the grant names a malformed purpose, workload or scope set'
      USING ERRCODE = '22023';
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
  PERFORM uts.lock_subject(live.account_id);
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
    OR NOT uts.role_allows_scopes(p_scopes, member_role)
    OR (enforcement = 'required' AND NOT EXISTS (
      SELECT 1 FROM uts.sso_connections AS connection
      WHERE connection.org_id = p_org_id AND connection.status = 'active'
        AND connection.workos_connection_id = live.sso_connection_id
        AND connection.workos_organization_id = live.sso_organization_id
    ))
  THEN
    outcome := 'org_denied';
    RETURN NEXT;
    RETURN;
  END IF;
  grant_id := gen_random_uuid();
  INSERT INTO uts.workflow_grants (
    id, account_id, purpose, requesting_workload, client_id, allowed_scopes, org_id
  ) VALUES (
    grant_id, live.account_id, p_purpose, p_requesting_workload, 'kilo-web', p_scopes, p_org_id
  );
  PERFORM uts.write_audit_event(
    p_environment, 'ai.kilo.uts.workflow_grant.created', 3002, 1, 'success', NULL, live.account_id,
    jsonb_build_object(
      'clientId', 'kilo-web',
      'clientKind', 'confidential_web',
      'grantId', grant_id,
      'purpose', p_purpose,
      'requestingWorkload', p_requesting_workload,
      'scopes', to_jsonb(p_scopes),
      'audiences', to_jsonb(uts.scope_audiences(p_scopes)),
      'sessionId', live.id
    ) || CASE WHEN p_org_id IS NULL THEN '{}'::jsonb
      ELSE jsonb_build_object('org', p_org_id) END
  );
  outcome := 'created';
  RETURN NEXT;
END
$$;

-- POST /internal/workflow-tokens: one live grant, one scope of it, one token id. The statement
-- reads the grant, its account and (when the grant names one) the membership. `p_purposes` is the
-- caller's policy set for this scope: the grant's purpose must be one of them. Outcomes:
-- `issued`, `grant_inactive`, `wrong_workload`, `account_inactive`, `membership_denied`,
-- `scope_not_granted`, `purpose_not_allowed`.
CREATE FUNCTION uts.mint_workflow_token(
  p_environment text,
  p_workload text,
  p_grant_id uuid,
  p_scope text,
  p_purposes text[],
  p_lifetime_seconds integer
) RETURNS TABLE (outcome text, token_id uuid, subject_id text, org_id uuid, purpose text, grant_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  grant_row uts.workflow_grants%ROWTYPE;
  account_state uts.account_status;
  membership_state uts.membership_status;
  member_role uts.org_role;
  attributes jsonb;
  new_event_id uuid := gen_random_uuid();
  audit_type text;
BEGIN
  PERFORM uts.require_inputs('uts.mint_workflow_token',
    num_nulls(p_environment, p_workload, p_grant_id, p_scope, p_purposes, p_lifetime_seconds) = 0);
  IF p_lifetime_seconds NOT BETWEEN 60 AND 300 THEN
    RAISE EXCEPTION 'a workflow token lives 60 to 300 seconds' USING ERRCODE = '22023';
  END IF;
  IF NOT uts.is_scope(p_scope) OR p_workload !~ '^[a-z][a-z0-9-]{0,62}$' THEN
    RAISE EXCEPTION 'the scope or workload is malformed' USING ERRCODE = '22023';
  END IF;

  SELECT workflow.* INTO grant_row FROM uts.workflow_grants AS workflow
  WHERE workflow.id = p_grant_id;
  IF NOT FOUND THEN
    outcome := 'grant_inactive';
  ELSE
    SELECT account.status INTO account_state FROM uts.accounts AS account
    WHERE account.id = grant_row.account_id;
    IF account_state IS DISTINCT FROM 'active' THEN
      outcome := 'account_inactive';
    ELSIF grant_row.status <> 'active'
      OR uts.subject_revoked_since(grant_row.account_id, grant_row.created_at)
    THEN
      outcome := 'grant_inactive';
    ELSIF grant_row.requesting_workload <> p_workload THEN
      outcome := 'wrong_workload';
    ELSIF NOT p_scope = ANY (grant_row.allowed_scopes) THEN
      outcome := 'scope_not_granted';
    ELSIF NOT grant_row.purpose = ANY (p_purposes) THEN
      outcome := 'purpose_not_allowed';
    ELSIF grant_row.org_id IS NOT NULL THEN
      SELECT membership.status, membership.role
      INTO membership_state, member_role
      FROM uts.org_memberships AS membership
      WHERE membership.org_id = grant_row.org_id
        AND membership.account_id = grant_row.account_id;
      IF membership_state IS DISTINCT FROM 'active'
        OR NOT uts.role_allows_scopes(ARRAY[p_scope], member_role)
      THEN
        outcome := 'membership_denied';
      END IF;
    END IF;
    IF outcome IS NULL THEN
      outcome := 'issued';
    END IF;
  END IF;

  attributes := jsonb_build_object(
    'grantType', 'workflow_grant',
    'grantId', p_grant_id,
    'purpose', grant_row.purpose,
    'scopes', to_jsonb(ARRAY[p_scope]),
    'audiences', to_jsonb(uts.scope_audiences(ARRAY[p_scope]))
  ) || CASE WHEN grant_row.org_id IS NULL THEN '{}'::jsonb
    ELSE jsonb_build_object('org', grant_row.org_id) END;
  IF outcome = 'issued' THEN
    token_id := gen_random_uuid();
    subject_id := grant_row.account_id;
    org_id := grant_row.org_id;
    purpose := grant_row.purpose;
    grant_id := grant_row.id;
    audit_type := 'ai.kilo.uts.workflow_token.issued';
    attributes := attributes || jsonb_build_object(
      'tokenRefs', to_jsonb(ARRAY[token_id::text]),
      'tokenLifetimeSeconds', to_jsonb(ARRAY[p_lifetime_seconds::text])
    );
  ELSE
    audit_type := 'ai.kilo.uts.workflow_token.denied';
  END IF;

  INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
  VALUES (new_event_id, audit_type, grant_row.account_id, jsonb_build_object(
    'specversion', '1.0',
    'id', new_event_id,
    'source', 'kilo:uts:' || p_environment,
    'type', audit_type,
    'time', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'datacontenttype', 'application/json',
    'data', jsonb_build_object(
      'classUid', 6003,
      'activityId', 1,
      'outcome', CASE WHEN outcome = 'issued' THEN 'success' ELSE 'denied' END,
      'actor', jsonb_build_object('kind', 'workload', 'id', p_workload),
      'attributes', jsonb_strip_nulls(attributes)
    ) || CASE
      WHEN outcome = 'issued' THEN '{}'::jsonb
      ELSE jsonb_build_object('outcomeDetail', outcome)
    END
  ));
  RETURN NEXT;
END
$$;

-- `uts.revoke_web_device()` as 0024 left it, plus the workflow grant the `sid` names: revoked with
-- its feed entry and audit row, so disabling an automation ends its tokens at once. A repeat finds
-- the entry still in the feed and answers it; a `sid` that names no grant, session or workflow
-- grant changes nothing.
CREATE OR REPLACE FUNCTION uts.revoke_web_device(
  p_environment text,
  p_handle_hash bytea,
  p_assertion_jkt bytea,
  p_assertion_jti text,
  p_assertion_expires_at timestamptz,
  p_sid uuid
) RETURNS TABLE (outcome text, feed_entries jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  caller uts.browser_sessions%ROWTYPE;
  grant_ids uuid[];
  revoked_ids uuid[] := '{}';
  grant_id uuid;
  workflow_ids uuid[];
  named_workflow uuid[];
  written jsonb;
BEGIN
  PERFORM uts.require_inputs('uts.revoke_web_device',
    p_environment IS NOT NULL AND p_handle_hash IS NOT NULL AND p_assertion_jkt IS NOT NULL
    AND p_assertion_jti IS NOT NULL AND p_assertion_expires_at IS NOT NULL AND p_sid IS NOT NULL);
  feed_entries := '[]'::jsonb;
  IF NOT uts.accept_client_assertion(p_assertion_jkt, p_assertion_jti, p_assertion_expires_at) THEN
    outcome := 'assertion_replay';
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT * INTO caller FROM uts.live_web_session(p_handle_hash);
  IF NOT FOUND THEN
    outcome := 'invalid_session';
    RETURN NEXT;
    RETURN;
  END IF;
  grant_ids := ARRAY(
    SELECT grant_row.id FROM uts.refresh_grants AS grant_row
    WHERE grant_row.account_id = caller.account_id
      AND (
        grant_row.id = p_sid
        OR grant_row.device_session_id = p_sid
        OR grant_row.parent_grant_id = p_sid
      )
    ORDER BY grant_row.id
  );
  FOREACH grant_id IN ARRAY grant_ids LOOP
    IF uts.end_grant('first_party', grant_id, 'user_revoke') IS NOT NULL THEN
      revoked_ids := revoked_ids || grant_id;
    END IF;
  END LOOP;
  IF cardinality(revoked_ids) > 0 THEN
    PERFORM uts.write_audit_event(
      p_environment, 'ai.kilo.uts.grant.revoked', 3002, 2, 'success', NULL, caller.account_id,
      jsonb_build_object(
        'clientId', 'kilo-web',
        'clientKind', 'first_party',
        'grantIds', to_jsonb(revoked_ids::text[]),
        'sessionId', caller.id,
        'reason', 'user_revoke'
      )
    );
  END IF;
  -- The `sid`'s workflow grant whether this statement revoked it now or an earlier one did, so a
  -- repeat returns the entry still in the feed.
  named_workflow := ARRAY(
    SELECT workflow.id FROM uts.workflow_grants AS workflow
    WHERE workflow.account_id = caller.account_id AND workflow.id = p_sid
    ORDER BY workflow.id
  );
  WITH ended AS (
    UPDATE uts.workflow_grants AS workflow
    SET status = 'revoked', revoked_at = now()
    WHERE workflow.account_id = caller.account_id AND workflow.id = p_sid
      AND workflow.status = 'active'
    RETURNING workflow.id
  )
  SELECT ARRAY(SELECT ended.id FROM ended) INTO workflow_ids;
  IF cardinality(workflow_ids) > 0 THEN
    INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
    SELECT 'workflow_grant', workflow.id::text, now() + interval '20 minutes'
    FROM unnest(workflow_ids) AS workflow (id)
    ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING;
    PERFORM uts.write_audit_event(
      p_environment, 'ai.kilo.uts.workflow_grant.revoked', 3002, 2, 'success', NULL,
      caller.account_id,
      jsonb_build_object(
        'clientId', 'kilo-web',
        'clientKind', 'confidential_web',
        'grantIds', to_jsonb(workflow_ids::text[]),
        'sessionId', caller.id,
        'reason', 'user_revoke'
      )
    );
  END IF;
  outcome := 'ended';
  written := uts.feed_entries_of_statement();
  feed_entries := CASE
    WHEN written <> '[]'::jsonb THEN written
    ELSE uts.live_feed_entries('grant', grant_ids::text[])
      || uts.live_feed_entries('workflow_grant', named_workflow::text[])
  END;
  RETURN NEXT;
END
$$;

GRANT EXECUTE ON FUNCTION uts.create_workflow_grant(
  text, bytea, bytea, text, timestamptz, text, text, text[], uuid
) TO uts_app;
GRANT EXECUTE ON FUNCTION uts.mint_workflow_token(
  text, text, uuid, text, text[], integer
) TO uts_app;
