-- The home-widget grant's issuer-authenticated provenance, and a revocation entry that lasts
-- through its deadline (the 20-minute default would let a revoked registration become eligible
-- again while its push binding is still stored).
--
-- * `uts.exchange_home_widget_grant` and `uts.refresh_first_party` gain `grant_created_at` and
--   `grant_expires_at`; the mint signs them as `grant_rev` (the grant's immutable creation time)
--   and `grant_exp` (its deadline) on home-widget access tokens. The return types change, so both
--   functions are dropped and recreated with the same bodies.
-- * `uts.end_grant` keeps a widget grant's revocation entry at least until that grant's deadline.

SET LOCAL ROLE uts_owner;

DROP FUNCTION uts.refresh_first_party(text, bytea, uuid, text, bytea, text, text[], text[]);

CREATE FUNCTION uts.refresh_first_party(
  p_environment text,
  p_token_hash bytea,
  p_grant_id uuid,
  p_client_id text,
  p_dpop_jkt bytea,
  p_dpop_jti text,
  p_scopes text[],
  p_resources text[]
) RETURNS TABLE (
  outcome text,
  subject_id text,
  bound_org_id uuid,
  signed_in_at timestamptz,
  sign_in_methods text[],
  token_ids uuid[],
  token_scopes text[],
  org_role uts.org_role,
  grant_created_at timestamptz,
  grant_expires_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  grant_row record;
  chosen record;
BEGIN
  PERFORM uts.require_inputs('uts.refresh_first_party',
    p_environment IS NOT NULL AND p_token_hash IS NOT NULL AND p_grant_id IS NOT NULL
    AND p_client_id IS NOT NULL AND p_dpop_jkt IS NOT NULL AND p_dpop_jti IS NOT NULL);
  SELECT * INTO grant_row FROM uts.read_refresh_grant(p_token_hash);
  IF NOT FOUND
    OR grant_row.id IS DISTINCT FROM p_grant_id
    OR grant_row.client_id IS DISTINCT FROM p_client_id
    OR grant_row.grant_status IS DISTINCT FROM 'active'
    OR grant_row.session_status IS DISTINCT FROM 'active'
    OR grant_row.account_status IS DISTINCT FROM 'active'
    OR grant_row.expires_at <= now()
    OR grant_row.idle_expires_at <= now()
  THEN
    outcome := 'invalid_grant';
    RETURN NEXT;
    RETURN;
  END IF;

  IF grant_row.dpop_jkt IS DISTINCT FROM p_dpop_jkt THEN
    IF uts.claim_denied_audit('first_party', grant_row.id) THEN
      PERFORM uts.write_audit_event(
        p_environment, 'ai.kilo.uts.token.denied', 6003, 1, 'denied', 'dpop key mismatch',
        grant_row.account_id,
        jsonb_build_object(
          'grantType', 'refresh_token',
          'clientId', uts.audit_client_id(grant_row.client_id),
          'grantId', grant_row.id
        )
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

  IF uts.org_requirement_met(
    grant_row.org_id, grant_row.membership_status, grant_row.sso_enforcement, grant_row.amr
  ) IS NOT TRUE THEN
    outcome := 'invalid_grant';
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT * INTO chosen FROM uts.select_token_scopes(grant_row.allowed_scopes, p_scopes, p_resources);
  IF chosen.outcome <> 'ok' THEN
    outcome := chosen.outcome;
    RETURN NEXT;
    RETURN;
  END IF;
  IF NOT uts.role_allows_scopes(chosen.scopes, grant_row.membership_role) THEN
    outcome := 'invalid_scope';
    RETURN NEXT;
    RETURN;
  END IF;

  -- At most once per grant per hour (fillfactor 90 keeps the update on its page).
  IF grant_row.last_used_at < now() - interval '1 hour' THEN
    UPDATE uts.refresh_grants AS stored
    SET last_used_at = now(),
      idle_expires_at = least(
        stored.expires_at,
        now() + CASE stored.client_class WHEN 'desktop' THEN interval '30 days' ELSE interval '60 days' END
      )
    WHERE stored.id = grant_row.id AND stored.last_used_at < now() - interval '1 hour';
    UPDATE uts.device_sessions AS session
    SET last_seen_at = now()
    WHERE session.id = grant_row.device_session_id;
  END IF;

  token_ids := ARRAY(SELECT gen_random_uuid() FROM generate_series(1, cardinality(chosen.scopes)));
  PERFORM uts.write_audit_event(
    p_environment, 'ai.kilo.uts.token.issued', 6003, 1, 'success', NULL, grant_row.account_id,
    jsonb_build_object(
      'grantType', 'refresh_token',
      'clientId', uts.audit_client_id(grant_row.client_id),
      'clientKind', 'first_party',
      'grantId', grant_row.id,
      'tokenRefs', to_jsonb(token_ids::text[]),
      'scopes', to_jsonb(chosen.scopes),
      'audiences', to_jsonb(uts.scope_audiences(chosen.scopes)),
      'tokenLifetimeSeconds', uts.token_lifetimes(chosen.scopes),
      'org', grant_row.org_id
    )
  );
  outcome := 'issued';
  subject_id := grant_row.account_id;
  bound_org_id := grant_row.org_id;
  signed_in_at := grant_row.auth_time;
  sign_in_methods := grant_row.amr::text[];
  token_scopes := chosen.scopes;
  org_role := grant_row.membership_role;
  grant_created_at := grant_row.created_at;
  grant_expires_at := grant_row.expires_at;
  RETURN NEXT;
END
$$;

DROP FUNCTION uts.exchange_home_widget_grant(
  text, bytea, uuid, text, bytea, text, uuid, bytea, text, uuid
);

CREATE FUNCTION uts.exchange_home_widget_grant(
  p_environment text,
  p_parent_token_hash bytea,
  p_parent_grant_id uuid,
  p_client_id text,
  p_dpop_jkt bytea,
  p_dpop_jti text,
  p_widget_grant_id uuid,
  p_widget_token_hash bytea,
  p_scope text,
  p_org_id uuid
) RETURNS TABLE (
  outcome text,
  subject_id text,
  bound_org_id uuid,
  signed_in_at timestamptz,
  sign_in_methods text[],
  token_ids uuid[],
  token_scopes text[],
  refresh_expires_at timestamptz,
  org_role uts.org_role,
  retry_after_seconds integer,
  grant_created_at timestamptz,
  grant_expires_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  parent record;
  widget_org uuid;
  member_state uts.membership_status;
  member_role uts.org_role;
  enforcement uts.sso_enforcement;
  created_in_hour integer;
  oldest_in_hour timestamptz;
  replaced_id uuid;
  located record;
  widget_created_at timestamptz;
  widget_expires_at timestamptz;
BEGIN
  PERFORM uts.require_inputs('uts.exchange_home_widget_grant',
    p_environment IS NOT NULL AND p_parent_token_hash IS NOT NULL AND p_parent_grant_id IS NOT NULL
    AND p_client_id IS NOT NULL AND p_dpop_jkt IS NOT NULL AND p_dpop_jti IS NOT NULL
    AND p_widget_grant_id IS NOT NULL AND p_widget_token_hash IS NOT NULL AND p_scope IS NOT NULL);
  -- Locks in the order account, membership, app grant (see the header). The app grant's account
  -- and organization come first, read without a lock; every check below runs on the row read
  -- under the app grant's lock, since the grant may change before that lock is taken.
  SELECT grant_row.account_id, grant_row.org_id INTO located
  FROM uts.refresh_grants AS grant_row WHERE grant_row.token_hash = p_parent_token_hash;
  IF NOT FOUND THEN
    outcome := 'invalid_grant';
    RETURN NEXT;
    RETURN;
  END IF;
  PERFORM 1 FROM uts.accounts AS account WHERE account.id = located.account_id FOR KEY SHARE;
  IF located.org_id IS NULL AND p_org_id IS NOT NULL THEN
    PERFORM 1 FROM uts.org_memberships AS membership
    WHERE membership.org_id = p_org_id AND membership.account_id = located.account_id
    FOR SHARE;
  END IF;
  SELECT grant_row.id, grant_row.account_id, grant_row.device_session_id, grant_row.client_id,
    grant_row.client_class, grant_row.dpop_jkt, grant_row.allowed_scopes, grant_row.org_id,
    grant_row.idle_expires_at, grant_row.expires_at, grant_row.status AS grant_status,
    grant_row.parent_grant_id, session.status AS session_status, session.auth_time, session.amr,
    account.status AS account_status, membership.status AS membership_status,
    policy.enforcement AS sso_enforcement, membership.role AS membership_role
  INTO parent
  FROM uts.refresh_grants AS grant_row
  JOIN uts.device_sessions AS session ON session.id = grant_row.device_session_id
  JOIN uts.accounts AS account ON account.id = grant_row.account_id
  LEFT JOIN uts.org_memberships AS membership
    ON membership.org_id = grant_row.org_id AND membership.account_id = grant_row.account_id
  LEFT JOIN uts.org_sso_policies AS policy ON policy.org_id = grant_row.org_id
  WHERE grant_row.token_hash = p_parent_token_hash
  FOR NO KEY UPDATE OF grant_row;
  IF NOT FOUND
    OR parent.id IS DISTINCT FROM p_parent_grant_id
    OR parent.client_id IS DISTINCT FROM p_client_id
    OR parent.client_id IS DISTINCT FROM 'kilo-mobile'
    OR parent.client_class IS DISTINCT FROM 'mobile'
    OR parent.parent_grant_id IS NOT NULL
    OR parent.grant_status IS DISTINCT FROM 'active'
    OR parent.session_status IS DISTINCT FROM 'active'
    OR parent.account_status IS DISTINCT FROM 'active'
    OR NOT coalesce(parent.expires_at > now(), false)
    OR NOT coalesce(parent.idle_expires_at > now(), false)
  THEN
    outcome := 'invalid_grant';
    RETURN NEXT;
    RETURN;
  END IF;

  IF parent.dpop_jkt IS DISTINCT FROM p_dpop_jkt THEN
    IF uts.claim_denied_audit('first_party', parent.id) THEN
      PERFORM uts.write_audit_event(
        p_environment, 'ai.kilo.uts.token.denied', 6003, 1, 'denied', 'dpop key mismatch',
        parent.account_id,
        jsonb_build_object(
          'grantType', 'token_exchange',
          'clientId', uts.audit_client_id(parent.client_id),
          'grantId', parent.id
        )
      );
    END IF;
    outcome := 'dpop_mismatch';
    RETURN NEXT;
    RETURN;
  END IF;

  INSERT INTO uts.dpop_proofs (jkt, jti, expires_at)
  VALUES (parent.dpop_jkt, p_dpop_jti, now() + interval '121 seconds')
  ON CONFLICT ON CONSTRAINT dpop_proofs_pkey DO NOTHING;
  IF NOT FOUND THEN
    outcome := 'dpop_replay';
    RETURN NEXT;
    RETURN;
  END IF;

  IF uts.org_requirement_met(
    parent.org_id, parent.membership_status, parent.sso_enforcement, parent.amr
  ) IS NOT TRUE THEN
    outcome := 'invalid_grant';
    RETURN NEXT;
    RETURN;
  END IF;

  IF p_scope IS DISTINCT FROM 'kilo-api:home-widget.use'
    OR NOT coalesce(p_scope = ANY (parent.allowed_scopes), false)
  THEN
    outcome := 'invalid_scope';
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT count(*)::integer, min(widget.created_at) INTO created_in_hour, oldest_in_hour
  FROM uts.refresh_grants AS widget
  WHERE widget.parent_grant_id = parent.id AND widget.created_at > now() - interval '1 hour';
  IF created_in_hour >= 10 THEN
    outcome := 'rate_limited';
    retry_after_seconds := greatest(
      1, ceil(extract(epoch FROM oldest_in_hour + interval '1 hour' - now()))::integer
    );
    RETURN NEXT;
    RETURN;
  END IF;

  IF parent.org_id IS NOT NULL THEN
    IF p_org_id IS NOT NULL AND p_org_id IS DISTINCT FROM parent.org_id THEN
      outcome := 'org_denied';
      RETURN NEXT;
      RETURN;
    END IF;
    widget_org := parent.org_id;
    member_role := parent.membership_role;
  ELSIF p_org_id IS NOT NULL THEN
    SELECT membership.status, membership.role, policy.enforcement
    INTO member_state, member_role, enforcement
    FROM uts.org_memberships AS membership
    LEFT JOIN uts.org_sso_policies AS policy ON policy.org_id = membership.org_id
    WHERE membership.org_id = p_org_id AND membership.account_id = parent.account_id
    FOR SHARE OF membership;
    IF uts.org_requirement_met(p_org_id, member_state, enforcement, parent.amr) IS NOT TRUE THEN
      outcome := 'org_denied';
      RETURN NEXT;
      RETURN;
    END IF;
    widget_org := p_org_id;
  END IF;
  IF NOT uts.role_allows_scopes(ARRAY[p_scope], member_role) THEN
    outcome := 'invalid_scope';
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT widget.id INTO replaced_id
  FROM uts.refresh_grants AS widget
  WHERE widget.parent_grant_id = parent.id AND widget.status = 'active';
  IF FOUND THEN
    IF uts.end_grant('first_party', replaced_id, 'replaced') IS NOT NULL THEN
      PERFORM uts.write_audit_event(
        p_environment, 'ai.kilo.uts.grant.revoked', 3002, 2, 'success', NULL, parent.account_id,
        jsonb_build_object(
          'clientId', uts.audit_client_id(parent.client_id),
          'clientKind', 'first_party',
          'grantId', replaced_id,
          'parentGrantId', parent.id,
          'reason', 'replaced'
        )
      );
    END IF;
  END IF;

  INSERT INTO uts.refresh_grants (
    id, account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
    allowed_scopes, org_id, idle_expires_at, expires_at, parent_grant_id, audit_environment
  ) VALUES (
    p_widget_grant_id, parent.account_id, parent.device_session_id, parent.client_id, 'mobile',
    p_widget_token_hash, parent.dpop_jkt, ARRAY[p_scope], widget_org, parent.idle_expires_at,
    parent.idle_expires_at, parent.id, p_environment
  )
  RETURNING created_at, expires_at INTO widget_created_at, widget_expires_at;

  token_ids := ARRAY[gen_random_uuid()];
  PERFORM uts.write_audit_event(
    p_environment, 'ai.kilo.uts.grant.created', 3002, 1, 'success', NULL, parent.account_id,
    jsonb_build_object(
      'grantType', 'token_exchange',
      'clientId', uts.audit_client_id(parent.client_id),
      'clientKind', 'first_party',
      'grantId', p_widget_grant_id,
      'parentGrantId', parent.id,
      'parentRefreshRef', uts.credential_reference(p_parent_token_hash),
      'refreshRef', uts.credential_reference(p_widget_token_hash),
      'tokenRefs', to_jsonb(token_ids::text[]),
      'scopes', to_jsonb(ARRAY[p_scope]),
      'audiences', to_jsonb(uts.scope_audiences(ARRAY[p_scope])),
      'tokenLifetimeSeconds', uts.token_lifetimes(ARRAY[p_scope]),
      'org', widget_org
    )
  );
  outcome := 'issued';
  subject_id := parent.account_id;
  bound_org_id := widget_org;
  signed_in_at := parent.auth_time;
  sign_in_methods := parent.amr::text[];
  token_scopes := ARRAY[p_scope];
  refresh_expires_at := parent.idle_expires_at;
  org_role := member_role;
  grant_created_at := widget_created_at;
  grant_expires_at := widget_expires_at;
  RETURN NEXT;
END
$$;

CREATE OR REPLACE FUNCTION uts.end_grant(
  p_kind uts.client_kind,
  p_grant_id uuid,
  p_reason uts.revoke_reason
) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  revoked_account text;
  session_id uuid;
  app_grant_id uuid;
  widget record;
  grant_parent uuid;
  grant_deadline timestamptz;
BEGIN
  IF p_kind = 'first_party' THEN
    SELECT grant_row.parent_grant_id INTO app_grant_id
    FROM uts.refresh_grants AS grant_row WHERE grant_row.id = p_grant_id;
    IF app_grant_id IS NOT NULL THEN
      PERFORM 1 FROM uts.refresh_grants AS app_grant
      WHERE app_grant.id = app_grant_id
      FOR NO KEY UPDATE;
    END IF;
    SELECT grant_row.parent_grant_id, grant_row.expires_at
    INTO grant_parent, grant_deadline
    FROM uts.refresh_grants AS grant_row WHERE grant_row.id = p_grant_id;
    UPDATE uts.refresh_grants AS grant_row
    SET status = 'revoked', revoked_at = now(), revoke_reason = p_reason
    WHERE grant_row.id = p_grant_id AND grant_row.status = 'active'
    RETURNING grant_row.account_id, grant_row.device_session_id INTO revoked_account, session_id;
    IF NOT FOUND THEN
      RETURN NULL;
    END IF;
    SELECT widget_row.id, widget_row.account_id, widget_row.client_id, widget_row.audit_environment
    INTO widget
    FROM uts.refresh_grants AS widget_row
    WHERE widget_row.parent_grant_id = p_grant_id AND widget_row.status = 'active';
    IF FOUND THEN
      IF uts.end_grant('first_party', widget.id, p_reason) IS NOT NULL THEN
        PERFORM uts.write_system_audit_event(
          widget.audit_environment, 'ai.kilo.uts.grant.revoked', 3002, 2, widget.account_id,
          jsonb_build_object(
            'clientId', uts.audit_client_id(widget.client_id),
            'clientKind', 'first_party',
            'grantId', widget.id,
            'parentGrantId', p_grant_id,
            'reason', p_reason
          )
        );
      END IF;
    END IF;
    UPDATE uts.device_sessions AS session
    SET status = 'revoked', revoked_at = now(), revoke_reason = p_reason
    WHERE session.id = session_id
      AND session.status = 'active'
      AND NOT EXISTS (
        SELECT 1 FROM uts.refresh_grants AS other
        WHERE other.device_session_id = session_id AND other.status = 'active'
      );
    -- A widget grant's entry lasts through its deadline: a registration that outlives the
    -- 20-minute window must never become eligible again.
    INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
    VALUES (
      'grant', p_grant_id::text,
      CASE WHEN grant_parent IS NOT NULL
        THEN greatest(now() + interval '20 minutes', grant_deadline)
        ELSE now() + interval '20 minutes'
      END
    )
    ON CONFLICT (kind, subject_id) DO NOTHING;
  ELSE
    UPDATE uts.third_party_grant_families AS family
    SET status = 'revoked', revoked_at = now(), revoke_reason = p_reason
    WHERE family.id = p_grant_id AND family.status = 'active'
    RETURNING family.account_id INTO revoked_account;
    IF NOT FOUND THEN
      RETURN NULL;
    END IF;
    INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
    VALUES ('third_party_family', p_grant_id::text, now() + interval '20 minutes')
    ON CONFLICT (kind, subject_id) DO NOTHING;
  END IF;
  RETURN revoked_account;
END
$$;


GRANT EXECUTE ON FUNCTION uts.refresh_first_party(
  text, bytea, uuid, text, bytea, text, text[], text[]
) TO uts_app;

GRANT EXECUTE ON FUNCTION uts.exchange_home_widget_grant(
  text, bytea, uuid, text, bytea, text, uuid, bytea, text, uuid
) TO uts_app;
