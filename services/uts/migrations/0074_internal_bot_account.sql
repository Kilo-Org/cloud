SET LOCAL ROLE uts_owner;

-- Ensure only the fixed internal bots. A revoked, blocked or conflicting account or
-- membership is never changed. Each admitted attempt is audited in the same transaction.
CREATE FUNCTION uts.ensure_internal_bot_account(p_environment text, p_bot text)
RETURNS TABLE (outcome text, account_created boolean, membership_created boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org constant uuid := '9d278969-5453-4ae3-a51f-a8d2274a7b56';
  bot_id text;
  bot_email text;
  account uts.accounts%ROWTYPE;
  membership uts.org_memberships%ROWTYPE;
  new_event_id uuid := gen_random_uuid();
  audit_type text;
BEGIN
  PERFORM uts.require_inputs(
    'uts.ensure_internal_bot_account',
    num_nulls(p_environment, p_bot) = 0
  );
  CASE p_bot
    WHEN 'bouncer-watch' THEN
      bot_id := 'bot-internal-bouncer-watch';
      bot_email := 'bouncer-watch-internal-bot@kilocode.internal';
    WHEN 'benchmark' THEN
      bot_id := 'bot-internal-benchmark';
      bot_email := 'benchmark-internal-bot@kilocode.internal';
    ELSE
      RAISE EXCEPTION 'not an ensurable internal bot' USING ERRCODE = '22023';
  END CASE;

  PERFORM uts.lock_subject(bot_id);
  account_created := false;
  membership_created := false;
  outcome := 'ensured';

  IF EXISTS (SELECT 1 FROM uts.subject_tombstones WHERE subject = bot_id)
    OR EXISTS (SELECT 1 FROM uts.revocations WHERE kind = 'subject' AND subject_id = bot_id)
  THEN
    outcome := 'conflict';
  ELSE
    INSERT INTO uts.accounts (id, primary_email) VALUES (bot_id, bot_email)
      ON CONFLICT (id) DO NOTHING;
    account_created := FOUND;
    SELECT * INTO STRICT account FROM uts.accounts WHERE id = bot_id FOR UPDATE;
    IF account.status <> 'active' OR account.primary_email <> bot_email THEN
      outcome := 'conflict';
    ELSE
      SELECT * INTO membership FROM uts.org_memberships
        WHERE org_memberships.org_id = v_org
          AND account_id = bot_id
        FOR UPDATE;
      IF FOUND THEN
        IF membership.status <> 'active' OR membership.role <> 'member' THEN
          outcome := 'conflict';
        END IF;
      ELSE
        INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
          VALUES (v_org, bot_id, 'member', 0);
        membership_created := true;
      END IF;
    END IF;
  END IF;

  audit_type := CASE WHEN outcome = 'ensured'
    THEN 'ai.kilo.uts.internal_bot_account.ensured'
    ELSE 'ai.kilo.uts.internal_bot_account.denied'
  END;
  INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
  VALUES (new_event_id, audit_type, bot_id, jsonb_build_object(
    'specversion', '1.0',
    'id', new_event_id,
    'source', 'kilo:uts:' || p_environment,
    'type', audit_type,
    'time', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'datacontenttype', 'application/json',
    'data', jsonb_build_object(
      'classUid', 3001,
      'activityId', 1,
      'outcome', CASE WHEN outcome = 'ensured' THEN 'success' ELSE 'denied' END,
      'actor', jsonb_build_object('kind', 'workload', 'id', 'web'),
      'attributes', jsonb_build_object(
        'bot', p_bot,
        'org', v_org,
        'orgRole', 'member',
        'accountCreated', account_created,
        'membershipCreated', membership_created
      )
    )
  ));
  RETURN NEXT;
END
$$;

REVOKE ALL ON FUNCTION uts.ensure_internal_bot_account(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.ensure_internal_bot_account(text, text) TO uts_app;
