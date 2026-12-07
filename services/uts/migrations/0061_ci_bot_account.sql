SET LOCAL ROLE uts_owner;

CREATE FUNCTION uts.ensure_ci_bot_account(p_org_id uuid) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  bot_id text := 'bot-ci-' || p_org_id::text;
  bot_email text := 'ci-bot-' || p_org_id::text || '@kilocode.internal';
  account uts.accounts%ROWTYPE;
  membership uts.org_memberships%ROWTYPE;
BEGIN
  PERFORM uts.require_inputs('uts.ensure_ci_bot_account', p_org_id IS NOT NULL);
  PERFORM uts.lock_subject(bot_id);
  IF EXISTS (SELECT 1 FROM uts.subject_tombstones WHERE subject = bot_id)
    OR EXISTS (SELECT 1 FROM uts.revocations WHERE kind = 'subject' AND subject_id = bot_id)
  THEN
    RETURN false;
  END IF;

  INSERT INTO uts.accounts (id, primary_email) VALUES (bot_id, bot_email)
    ON CONFLICT (id) DO NOTHING;
  SELECT * INTO STRICT account FROM uts.accounts WHERE id = bot_id FOR UPDATE;
  IF account.status <> 'active' OR account.primary_email <> bot_email THEN
    RETURN false;
  END IF;
  SELECT * INTO membership FROM uts.org_memberships
    WHERE org_id = p_org_id AND account_id = bot_id FOR UPDATE;
  IF FOUND THEN
    RETURN membership.status = 'active' AND membership.role = 'member';
  END IF;
  INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
    VALUES (p_org_id, bot_id, 'member', 0);
  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION uts.ensure_ci_bot_account(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.ensure_ci_bot_account(uuid) TO uts_app;

CREATE OR REPLACE FUNCTION uts.mint_bot_token(
  p_environment text,
  p_workload text,
  p_account_id text,
  p_org_id uuid,
  p_scope text,
  p_lifetime_seconds integer
) RETURNS TABLE (outcome text, token_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  account_state uts.account_status;
  membership_state uts.membership_status;
  member_role uts.org_role;
  attributes jsonb;
  new_event_id uuid := gen_random_uuid();
  audit_type text;
BEGIN
  PERFORM uts.require_inputs(
    'uts.mint_bot_token',
    num_nulls(p_environment, p_workload, p_account_id, p_org_id, p_scope, p_lifetime_seconds) = 0
  );
  IF p_lifetime_seconds NOT BETWEEN 60 AND 3600 THEN
    RAISE EXCEPTION 'a bot token lives 60 to 3600 seconds' USING ERRCODE = '22023';
  END IF;
  IF NOT uts.is_scope(p_scope) THEN
    RAISE EXCEPTION 'the scope is malformed' USING ERRCODE = '22023';
  END IF;
  IF p_account_id !~ '^(?:bot-internal-[a-z0-9][a-z0-9-]{0,40}|bot-(?:webhook|ci)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$' THEN
    RAISE EXCEPTION 'not a bot account id' USING ERRCODE = '22023';
  END IF;
  IF p_workload !~ '^[a-z][a-z0-9-]{0,62}$' THEN
    RAISE EXCEPTION 'the workload name is malformed' USING ERRCODE = '22023';
  END IF;

  IF p_account_id LIKE 'bot-ci-%' THEN
    PERFORM uts.lock_subject(p_account_id);
  END IF;

  -- One probe of `accounts_pkey` and one of `org_memberships_pkey`.
  SELECT account.status, membership.status, membership.role
  INTO account_state, membership_state, member_role
  FROM uts.accounts AS account
  LEFT JOIN uts.org_memberships AS membership
    ON membership.org_id = p_org_id AND membership.account_id = account.id
  WHERE account.id = p_account_id;

  outcome := CASE
    WHEN account_state IS DISTINCT FROM 'active'
      OR (p_account_id LIKE 'bot-ci-%' AND (
        EXISTS (SELECT 1 FROM uts.subject_tombstones WHERE subject = p_account_id)
        OR EXISTS (SELECT 1 FROM uts.revocations WHERE kind = 'subject' AND subject_id = p_account_id)
      ))
    THEN 'account_inactive'
    WHEN (p_account_id LIKE 'bot-ci-%' AND
        (p_account_id <> 'bot-ci-' || p_org_id::text OR member_role IS DISTINCT FROM 'member'))
      OR membership_state IS DISTINCT FROM 'active'
      OR member_role IS NULL
      OR member_role NOT IN ('owner', 'member')
      OR NOT uts.role_allows_scopes(ARRAY[p_scope], member_role)
    THEN 'membership_denied'
    ELSE 'issued'
  END;

  attributes := jsonb_build_object(
    'grantType', 'bot_token',
    'org', p_org_id,
    'orgRole', member_role,
    'scopes', to_jsonb(ARRAY[p_scope]),
    'audiences', to_jsonb(uts.scope_audiences(ARRAY[p_scope]))
  );
  IF outcome = 'issued' THEN
    token_id := gen_random_uuid();
    audit_type := 'ai.kilo.uts.bot_token.issued';
    attributes := attributes || jsonb_build_object(
      'tokenRefs', to_jsonb(ARRAY[token_id::text]),
      'tokenLifetimeSeconds', to_jsonb(ARRAY[p_lifetime_seconds::text])
    );
  ELSE
    audit_type := 'ai.kilo.uts.bot_token.denied';
  END IF;

  INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
  VALUES (new_event_id, audit_type, p_account_id, jsonb_build_object(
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
