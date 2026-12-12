-- A Web authority batch has one admission barrier. The subject lock orders its prepare,
-- effects and resolution with the existing import and lifecycle statements.
SET LOCAL ROLE uts_owner;

CREATE TABLE uts.authority_holds (
  intent_id uuid PRIMARY KEY,
  subject uts.account_id NOT NULL,
  predecessor_version bigint NOT NULL CHECK (predecessor_version >= 0),
  last_version bigint NOT NULL CHECK (last_version BETWEEN predecessor_version + 1 AND 9007199254740991),
  batch_digest uts.sha256 NOT NULL,
  state text NOT NULL CHECK (state IN ('prepared', 'committed', 'aborted')),
  applied_count integer NOT NULL DEFAULT 0 CHECK (applied_count BETWEEN 0 AND last_version - predecessor_version),
  saved_status uts.account_status,
  saved_blocked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CHECK ((state = 'prepared') = (resolved_at IS NULL))
);
CREATE UNIQUE INDEX authority_holds_pending_subject_key ON uts.authority_holds (subject) WHERE state = 'prepared';
CREATE INDEX authority_holds_committed_versions_idx ON uts.authority_holds (subject, last_version DESC) WHERE state = 'committed';

CREATE TABLE uts.authority_hold_effects (
  operation_id uuid PRIMARY KEY,
  intent_id uuid NOT NULL REFERENCES uts.authority_holds (intent_id),
  position integer NOT NULL CHECK (position BETWEEN 1 AND 64),
  effect_kind text NOT NULL,
  effect_digest uts.sha256 NOT NULL,
  settled_result jsonb,
  UNIQUE (intent_id, position)
);

CREATE FUNCTION uts.authority_effect_digest(p_kind text, p_body jsonb) RETURNS bytea
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
RETURN sha256(convert_to(jsonb_build_object('kind', p_kind, 'body', p_body)::text, 'UTF8'));

-- Present a pending account as unavailable to all existing active-account admission checks,
-- including PAT lookups, without publishing a permanent access block or changing its version.
-- The real account status remains in the pending hold. The exact effect can update it inside
-- its own transaction; other transactions see the masked status until resolution commits.
CREATE FUNCTION uts.mask_held_account(p_subject text, p_intent_id uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE uts.authority_holds AS hold
  SET saved_status = account.status, saved_blocked_at = account.blocked_at
  FROM uts.accounts AS account WHERE hold.intent_id = p_intent_id AND account.id = p_subject;
  UPDATE uts.accounts SET status = 'blocked', blocked_at = coalesce(blocked_at, now())
  WHERE id = p_subject;
END
$$;

CREATE FUNCTION uts.restore_held_account(p_subject text, p_intent_id uuid) RETURNS void
LANGUAGE sql SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE uts.accounts AS account SET status = hold.saved_status, blocked_at = hold.saved_blocked_at
  FROM uts.authority_holds AS hold
  WHERE hold.intent_id = $2 AND hold.saved_status IS NOT NULL AND account.id = $1
$$;

CREATE FUNCTION uts.prepare_authority_hold(
  p_environment text, p_workload text, p_intent_id uuid, p_subject text,
  p_predecessor_version bigint, p_mutation_digest text, p_effects jsonb
) RETURNS TABLE (outcome text, error text, batch_digest text, applied_count integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held uts.authority_holds%ROWTYPE;
  digest_value bytea;
  previous_version bigint;
  count_effects integer;
  account_exists boolean;
BEGIN
  PERFORM uts.require_inputs('uts.prepare_authority_hold',
    num_nulls(p_environment, p_workload, p_intent_id, p_subject, p_predecessor_version, p_mutation_digest, p_effects) = 0
    AND p_workload = 'web' AND length(p_subject) BETWEEN 1 AND 255 AND p_subject !~ '^uts_'
    AND p_mutation_digest ~ '^[0-9a-f]{64}$'
    AND jsonb_typeof(p_effects) = 'array');
  count_effects := jsonb_array_length(p_effects);
  PERFORM uts.require_inputs('uts.prepare_authority_hold',
    count_effects BETWEEN 1 AND 64 AND p_predecessor_version BETWEEN 0 AND 9007199254740991 - count_effects
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_effects) WITH ORDINALITY AS effect(value, seq)
      WHERE effect.value #>> '{body,subject}' IS DISTINCT FROM p_subject
        OR (effect.value #>> '{body,source_version}')::bigint IS DISTINCT FROM p_predecessor_version + effect.seq
        OR effect.value #>> '{body,operation_id}' IS NULL
    ));
  digest_value := sha256(convert_to(jsonb_build_object('intent_id', p_intent_id, 'subject', p_subject,
    'predecessor_version', p_predecessor_version, 'mutation_digest', p_mutation_digest, 'effects', p_effects)::text, 'UTF8'));
  PERFORM uts.lock_subject(p_subject);
  SELECT * INTO held FROM uts.authority_holds AS hold WHERE hold.intent_id = p_intent_id;
  IF FOUND THEN
    IF held.subject <> p_subject OR held.batch_digest <> digest_value THEN
      RETURN QUERY SELECT 'refused'::text, 'intent_conflict'::text, NULL::text, NULL::integer;
    ELSE
      RETURN QUERY SELECT held.state, NULL::text, encode(held.batch_digest, 'hex'), held.applied_count;
    END IF;
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM uts.authority_holds AS hold WHERE hold.subject = p_subject AND hold.state = 'prepared')
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_effects) AS effect
      WHERE EXISTS (SELECT 1 FROM uts.authority_hold_effects AS saved WHERE saved.operation_id = (effect #>> '{body,operation_id}')::uuid)
        OR EXISTS (SELECT 1 FROM uts.subject_operations AS stored WHERE stored.operation_id = (effect #>> '{body,operation_id}')::uuid)
    )
  THEN
    RETURN QUERY SELECT 'refused'::text, 'intent_conflict'::text, NULL::text, NULL::integer;
    RETURN;
  END IF;
  SELECT max(hold.last_version) INTO previous_version
    FROM uts.authority_holds AS hold WHERE hold.subject = p_subject AND hold.state = 'committed';
  IF (previous_version IS NOT NULL AND previous_version <> p_predecessor_version)
    OR EXISTS (
      SELECT 1 FROM uts.accounts AS account WHERE account.id = p_subject
      AND greatest(account.status_version, account.email_version, account.credential_import_version) > p_predecessor_version
    )
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_effects) AS effect
      JOIN uts.org_memberships AS membership
        ON membership.org_id = (effect #>> '{body,app_organization_id}')::uuid
        AND membership.account_id = p_subject
      WHERE effect ->> 'kind' = 'membership' AND membership.event_version > p_predecessor_version
    )
  THEN
    RETURN QUERY SELECT 'refused'::text, 'version_conflict'::text, NULL::text, NULL::integer;
    RETURN;
  END IF;
  PERFORM 1 FROM uts.accounts AS account WHERE account.id = p_subject FOR UPDATE;
  account_exists := FOUND;
  IF NOT account_exists AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_effects) AS effect WHERE effect ->> 'kind' = 'membership'
  ) THEN
    RETURN QUERY SELECT 'refused'::text, 'membership_not_ready'::text, NULL::text, NULL::integer;
    RETURN;
  END IF;
  INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version, batch_digest, state)
  VALUES (p_intent_id, p_subject, p_predecessor_version, p_predecessor_version + count_effects, digest_value, 'prepared');
  INSERT INTO uts.authority_hold_effects (operation_id, intent_id, position, effect_kind, effect_digest)
  SELECT (effect.value #>> '{body,operation_id}')::uuid, p_intent_id, effect.seq::integer, effect.value ->> 'kind',
    uts.authority_effect_digest(effect.value ->> 'kind', effect.value -> 'body')
  FROM jsonb_array_elements(p_effects) WITH ORDINALITY AS effect(value, seq);
  IF account_exists THEN
    PERFORM uts.mask_held_account(p_subject, p_intent_id);
  END IF;
  PERFORM uts.write_workload_audit_event(p_environment, 'ai.kilo.uts.authority_hold.prepared',
    3001, 99, p_subject, p_workload, jsonb_build_object('intentId', p_intent_id, 'sourceVersion', p_predecessor_version + count_effects));
  RETURN QUERY SELECT 'prepared'::text, NULL::text, encode(digest_value, 'hex'), 0;
END
$$;

CREATE FUNCTION uts.resolve_authority_hold(
  p_environment text, p_workload text, p_action text, p_intent_id uuid, p_subject text, p_digest text
) RETURNS TABLE (outcome text, error text, batch_digest text, applied_count integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held uts.authority_holds%ROWTYPE;
BEGIN
  PERFORM uts.require_inputs('uts.resolve_authority_hold',
    num_nulls(p_environment, p_workload, p_action, p_intent_id, p_subject, p_digest) = 0
    AND p_workload = 'web' AND p_action IN ('status', 'commit', 'abort') AND p_digest ~ '^[a-f0-9]{64}$');
  PERFORM uts.lock_subject(p_subject);
  SELECT * INTO held FROM uts.authority_holds AS hold WHERE hold.intent_id = p_intent_id AND hold.subject = p_subject;
  IF NOT FOUND OR held.batch_digest <> decode(p_digest, 'hex') THEN
    RETURN QUERY SELECT 'refused'::text, 'intent_unknown'::text, NULL::text, NULL::integer;
    RETURN;
  END IF;
  IF p_action <> 'status' AND held.state <> 'prepared' THEN
    IF (held.state = 'committed') <> (p_action = 'commit') THEN
      RETURN QUERY SELECT 'refused'::text, 'already_resolved'::text, NULL::text, NULL::integer;
      RETURN;
    END IF;
  ELSIF p_action <> 'status' THEN
    IF p_action = 'commit' AND held.applied_count <> held.last_version - held.predecessor_version THEN
      RETURN QUERY SELECT 'refused'::text, 'effects_pending'::text, NULL::text, NULL::integer;
      RETURN;
    ELSIF p_action = 'abort' AND held.applied_count <> 0 THEN
      RETURN QUERY SELECT 'refused'::text, 'effects_started'::text, NULL::text, NULL::integer;
      RETURN;
    END IF;
    IF p_action = 'commit' AND held.saved_status = 'active' AND EXISTS (
      SELECT 1 FROM uts.accounts AS account WHERE account.id = p_subject AND account.credential_import_version IS NOT NULL
    ) AND EXISTS (
      SELECT 1 FROM uts.authority_hold_effects AS effect
      WHERE effect.intent_id = p_intent_id AND effect.effect_kind IN ('email', 'credential-removal')
    ) AND NOT EXISTS (
      SELECT 1 FROM uts.sign_in_methods AS method WHERE method.account_id = p_subject
      UNION ALL SELECT 1 FROM uts.passkey_credentials AS key WHERE key.account_id = p_subject
    ) THEN
      RETURN QUERY SELECT 'refused'::text, 'credential_recovery_required'::text, NULL::text, NULL::integer;
      RETURN;
    END IF;
    held.state := CASE p_action WHEN 'commit' THEN 'committed' ELSE 'aborted' END;
    PERFORM uts.restore_held_account(p_subject, p_intent_id);
    UPDATE uts.authority_holds AS hold SET state = held.state, resolved_at = now(),
      saved_status = NULL, saved_blocked_at = NULL WHERE hold.intent_id = p_intent_id;
    UPDATE uts.authority_hold_effects AS effect
      SET settled_result = effect.settled_result - 'feed_entries'
      WHERE effect.intent_id = p_intent_id AND effect.settled_result IS NOT NULL;
    PERFORM uts.write_workload_audit_event(p_environment, 'ai.kilo.uts.authority_hold.' || held.state,
      3001, 99, p_subject, p_workload, jsonb_build_object('intentId', p_intent_id, 'sourceVersion', held.last_version));
  END IF;
  RETURN QUERY SELECT held.state, NULL::text, encode(held.batch_digest, 'hex'), held.applied_count;
END
$$;

-- Transfer the former function grants to the guarded entrypoints below. An active hold accepts
-- only its prepared bodies, via the same HTTP scopes as before; prepare itself cannot apply them.
ALTER FUNCTION uts.apply_subject_operation(text, uuid, uts.subject_operation, text, text, text, text, bigint) RENAME TO apply_subject_operation_unheld;
ALTER FUNCTION uts.sync_primary_email(text, uuid, text, text, text, text, bigint, boolean) RENAME TO sync_primary_email_unheld;
ALTER FUNCTION uts.sync_org_membership(text, uuid, text, uuid, uts.org_role, text, text, bigint) RENAME TO sync_org_membership_unheld;
ALTER FUNCTION uts.sync_credential_removal(text, uuid, text, jsonb, text, text, bigint) RENAME TO sync_credential_removal_unheld;
ALTER FUNCTION uts.import_account(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint) RENAME TO import_account_unheld;
REVOKE EXECUTE ON FUNCTION
  uts.apply_subject_operation_unheld(text, uuid, uts.subject_operation, text, text, text, text, bigint),
  uts.sync_primary_email_unheld(text, uuid, text, text, text, text, bigint, boolean),
  uts.sync_org_membership_unheld(text, uuid, text, uuid, uts.org_role, text, text, bigint),
  uts.sync_credential_removal_unheld(text, uuid, text, jsonb, text, text, bigint),
  uts.import_account_unheld(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint)
FROM uts_app;

CREATE FUNCTION uts.apply_authority_hold_effect(
  p_environment text, p_workload text, p_kind text, p_body jsonb, p_revoke_email_access boolean DEFAULT false
) RETURNS TABLE (outcome text, error text, retry_after_seconds integer, feed_entries jsonb)
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  subject_value text := p_body ->> 'subject';
  op uuid := (p_body ->> 'operation_id')::uuid;
  version_value bigint := (p_body ->> 'source_version')::bigint;
  actor text := p_body ->> 'actor';
  primary_address text;
  requested_address text;
  email_lock text;
  membership_org uuid;
  membership_role uts.org_role;
  held uts.authority_holds%ROWTYPE;
  planned uts.authority_hold_effects%ROWTYPE;
  result record;
BEGIN
  PERFORM uts.lock_subject(subject_value);
  SELECT * INTO planned FROM uts.authority_hold_effects AS effect WHERE effect.operation_id = op;
  IF FOUND THEN
    SELECT * INTO held FROM uts.authority_holds AS hold WHERE hold.intent_id = planned.intent_id;
    IF held.subject <> subject_value OR p_workload <> 'web'
      OR planned.effect_digest IS DISTINCT FROM uts.authority_effect_digest(p_kind, p_body)
      OR held.state = 'aborted'
    THEN
      RAISE EXCEPTION 'effect does not match a prepared authority batch' USING ERRCODE = '22023';
    END IF;
    IF planned.settled_result IS NOT NULL THEN
      outcome := CASE WHEN planned.settled_result ->> 'outcome' = 'applied' THEN 'already_applied'
        ELSE planned.settled_result ->> 'outcome' END;
      error := planned.settled_result ->> 'error';
      feed_entries := coalesce(planned.settled_result -> 'feed_entries', '[]');
      RETURN NEXT;
      RETURN;
    END IF;
    IF held.state <> 'prepared' OR planned.position <> held.applied_count + 1 THEN
      RAISE EXCEPTION 'authority batch effect not due' USING ERRCODE = '40001';
    END IF;
    -- Restore takes the account row lock; take the domain and address locks first, as the
    -- canonical effects do, so unknown-method sign-in can finish its refusal audit.
    IF p_kind IN ('email', 'credential-removal') THEN
      SELECT account.primary_email INTO primary_address FROM uts.accounts AS account
      WHERE account.id = subject_value;
      IF p_kind = 'credential-removal' THEN
        PERFORM pg_advisory_xact_lock_shared(uts.sso_domain_lock_key(split_part(primary_address, '@', 2)));
      ELSE
        requested_address := p_body ->> 'primary_email';
      END IF;
      FOR email_lock IN
        SELECT DISTINCT address FROM unnest(ARRAY[primary_address, requested_address]) AS item(address)
        WHERE address IS NOT NULL ORDER BY address
      LOOP
        PERFORM pg_advisory_xact_lock(hashtextextended('uts.primary_email:' || email_lock, 0));
      END LOOP;
    END IF;
    PERFORM uts.restore_held_account(subject_value, held.intent_id);
  ELSIF EXISTS (SELECT 1 FROM uts.authority_holds AS hold WHERE hold.subject = subject_value AND hold.state = 'prepared')
    OR (p_workload = 'web' AND EXISTS (
      SELECT 1 FROM uts.authority_holds AS hold WHERE hold.subject = subject_value AND hold.state = 'committed'
    ))
  THEN
    RAISE EXCEPTION 'effect must belong to a prepared authority batch' USING ERRCODE = '40001';
  END IF;

  CASE p_kind
    WHEN 'email' THEN
      IF planned.intent_id IS NOT NULL AND p_revoke_email_access IS NOT TRUE THEN
        RAISE EXCEPTION 'held email revocation is paused' USING ERRCODE = '40001';
      END IF;
      SELECT * INTO result FROM uts.sync_primary_email_unheld(p_environment, op, subject_value,
        p_body ->> 'primary_email', actor, p_workload, version_value, p_revoke_email_access);
      outcome := result.outcome;
      error := result.error;
      feed_entries := result.feed_entries;
    WHEN 'membership' THEN
      membership_org := (p_body ->> 'app_organization_id')::uuid;
      membership_role := (p_body ->> 'role')::uts.org_role;
      IF planned.intent_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM uts.org_memberships AS membership
        WHERE membership.org_id = membership_org AND membership.account_id = subject_value
          AND membership.event_version >= version_value
      ) THEN
        RAISE EXCEPTION 'held membership version is stale' USING ERRCODE = '40001';
      END IF;
      SELECT * INTO result FROM uts.sync_org_membership_unheld(p_environment, op, subject_value,
        membership_org, membership_role, actor, p_workload, version_value);
      IF planned.intent_id IS NOT NULL AND result.outcome <> 'no_subject' AND NOT EXISTS (
        SELECT 1 FROM uts.org_memberships AS membership
        WHERE membership.org_id = membership_org AND membership.account_id = subject_value
          AND membership.event_version = version_value
          AND ((membership_role IS NULL AND membership.status = 'removed') OR
            (membership_role IS NOT NULL AND membership.role = membership_role AND membership.status = 'active'))
      ) THEN
        RAISE EXCEPTION 'held membership did not settle at its exact version' USING ERRCODE = '40001';
      END IF;
      outcome := result.outcome;
      feed_entries := result.feed_entries;
    WHEN 'credential-removal' THEN
      SELECT * INTO result FROM uts.sync_credential_removal_unheld(p_environment, op, subject_value,
        p_body -> 'credential', actor, p_workload, version_value);
      outcome := result.outcome;
      error := result.error;
      feed_entries := result.feed_entries;
    ELSE
      SELECT * INTO result FROM uts.apply_subject_operation_unheld(p_environment, op,
        replace(p_kind, '-', '_')::uts.subject_operation, subject_value, p_body ->> 'reason', actor, p_workload, version_value);
      outcome := result.outcome;
      error := result.error;
      feed_entries := result.feed_entries;
      retry_after_seconds := result.retry_after_seconds;
  END CASE;
  feed_entries := coalesce(feed_entries, '[]');

  IF planned.intent_id IS NOT NULL THEN
    PERFORM uts.mask_held_account(subject_value, planned.intent_id);
    -- In these cases the exact negative fact was persisted, including the credential
    -- recovery refusal. A membership receipt for a missing account proves no such fact.
    IF outcome IN ('applied', 'already_applied') OR (outcome = 'no_subject' AND p_kind <> 'membership')
      OR (outcome = 'refused' AND error IN ('credential_recovery_required', 'account_deleted'))
    THEN
      UPDATE uts.authority_hold_effects AS effect SET settled_result = jsonb_build_object(
        'outcome', outcome, 'error', error, 'feed_entries', feed_entries) WHERE effect.operation_id = op;
      UPDATE uts.authority_holds AS hold SET applied_count = planned.position WHERE hold.intent_id = planned.intent_id;
    END IF;
  END IF;
  RETURN NEXT;
END
$$;

CREATE FUNCTION uts.apply_subject_operation(
  p_environment text, p_operation_id uuid, p_operation uts.subject_operation, p_subject text,
  p_reason text, p_actor text, p_workload text, p_source_version bigint
) RETURNS TABLE (outcome text, error text, retry_after_seconds integer, feed_entries jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT * FROM uts.apply_authority_hold_effect($1, $7, replace($3::text, '_', '-'),
    jsonb_build_object('operation_id', $2, 'subject', $4, 'reason', $5, 'actor', $6, 'source_version', $8))
$$;

CREATE FUNCTION uts.sync_primary_email(
  p_environment text, p_operation_id uuid, p_subject text, p_primary_email text,
  p_actor text, p_workload text, p_source_version bigint, p_revoke_email_access boolean DEFAULT false
) RETURNS TABLE (outcome text, error text, feed_entries jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT effect.outcome, effect.error, effect.feed_entries FROM uts.apply_authority_hold_effect($1, $6, 'email',
    jsonb_build_object('operation_id', $2, 'subject', $3, 'primary_email', $4, 'actor', $5, 'source_version', $7), $8) AS effect
$$;

CREATE FUNCTION uts.sync_org_membership(
  p_environment text, p_operation_id uuid, p_subject text, p_org_id uuid,
  p_role uts.org_role, p_actor text, p_workload text, p_source_version bigint
) RETURNS TABLE (outcome text, feed_entries jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT effect.outcome, effect.feed_entries FROM uts.apply_authority_hold_effect($1, $7, 'membership',
    jsonb_build_object('operation_id', $2, 'subject', $3, 'app_organization_id', $4, 'role', $5, 'actor', $6, 'source_version', $8)) AS effect
$$;

CREATE FUNCTION uts.sync_credential_removal(
  p_environment text, p_operation_id uuid, p_subject text, p_credential jsonb,
  p_actor text, p_workload text, p_source_version bigint
) RETURNS TABLE (outcome text, error text, feed_entries jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT effect.outcome, effect.error, effect.feed_entries FROM uts.apply_authority_hold_effect($1, $6, 'credential-removal',
    jsonb_build_object('operation_id', $2, 'subject', $3, 'credential', $4, 'actor', $5, 'source_version', $7,
      'assurance', jsonb_build_object('kind', 'not_attested'))) AS effect
$$;

CREATE FUNCTION uts.import_account(
  p_environment text, p_workload text, p_app_user_id text, p_primary_email text,
  p_status uts.account_status, p_identities jsonb, p_sso_authority jsonb, p_passkeys jsonb,
  p_rp_id text, p_source_version bigint
) RETURNS TABLE (outcome text, error text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM uts.lock_subject(p_app_user_id);
  IF EXISTS (SELECT 1 FROM uts.authority_holds AS hold WHERE hold.subject = p_app_user_id AND hold.state = 'prepared') THEN
    RAISE EXCEPTION 'Web authority batch is prepared' USING ERRCODE = '40001';
  END IF;
  RETURN QUERY SELECT * FROM uts.import_account_unheld(p_environment, p_workload, p_app_user_id,
    p_primary_email, p_status, p_identities, p_sso_authority, p_passkeys, p_rp_id, p_source_version);
END
$$;

GRANT EXECUTE ON FUNCTION
  uts.prepare_authority_hold(text, text, uuid, text, bigint, text, jsonb),
  uts.resolve_authority_hold(text, text, text, uuid, text, text),
  uts.apply_subject_operation(text, uuid, uts.subject_operation, text, text, text, text, bigint),
  uts.sync_primary_email(text, uuid, text, text, text, text, bigint, boolean),
  uts.sync_org_membership(text, uuid, text, uuid, uts.org_role, text, text, bigint),
  uts.sync_credential_removal(text, uuid, text, jsonb, text, text, bigint),
  uts.import_account(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint)
TO uts_app;
