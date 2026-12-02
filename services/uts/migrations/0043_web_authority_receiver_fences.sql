SET LOCAL ROLE uts_owner;

CREATE TABLE uts.web_authority_cancellations (
  intent_id uuid PRIMARY KEY,
  scope_kind text NOT NULL CHECK (scope_kind IN ('user', 'organization')),
  subject uts.account_id NOT NULL
);

CREATE TABLE uts.authority_hold_plans (
  intent_id uuid PRIMARY KEY,
  subject uts.account_id NOT NULL,
  predecessor_version bigint NOT NULL,
  total_effects integer NOT NULL CHECK (total_effects BETWEEN 65 AND 4096),
  mutation_digest uts.sha256 NOT NULL,
  plan_digest uts.sha256 NOT NULL,
  next_offset integer NOT NULL DEFAULT 0 CHECK (next_offset BETWEEN 0 AND total_effects),
  CHECK (predecessor_version BETWEEN 0 AND 9007199254740991 - total_effects)
);
CREATE UNIQUE INDEX authority_hold_plans_staging_subject ON uts.authority_hold_plans (subject)
  WHERE next_offset < total_effects;

CREATE TABLE uts.authority_hold_chunks (
  intent_id uuid NOT NULL REFERENCES uts.authority_hold_plans (intent_id) ON DELETE CASCADE,
  effect_offset integer NOT NULL CHECK (effect_offset BETWEEN 0 AND 4032 AND effect_offset % 64 = 0),
  chunk_digest uts.sha256 NOT NULL,
  effects_json text CHECK (octet_length(effects_json) <= 131072),
  PRIMARY KEY (intent_id, effect_offset)
);

-- The widened effect bound is applied by 0044 in its own transaction. This
-- migration must never hold the effects and readiness exclusive locks at once:
-- a fresh prepare takes those relations in the opposite order. See 0044.

CREATE FUNCTION uts.lock_web_authority_intent(p_intent uuid) RETURNS void
LANGUAGE sql SET search_path = pg_catalog, pg_temp
RETURN pg_advisory_xact_lock(hashtextextended('uts.web_authority_intent:' || p_intent::text, 0));

CREATE FUNCTION uts.prepare_authority_hold_plan(
  p_environment text, p_workload text, p_intent_id uuid, p_subject text,
  p_predecessor_version bigint, p_mutation_digest text, p_effects jsonb,
  p_chunked boolean, p_fresh boolean
) RETURNS TABLE (outcome text, error text, batch_digest text, applied_count integer)
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  canceled uts.web_authority_cancellations%ROWTYPE;
  held uts.authority_holds%ROWTYPE;
  digest_value bytea;
  previous_version bigint;
  count_effects integer;
  account_exists boolean;
BEGIN
  PERFORM uts.require_inputs('uts.prepare_authority_hold',
    num_nulls(p_environment, p_workload, p_intent_id, p_subject, p_predecessor_version, p_mutation_digest, p_effects) = 0
    AND p_workload = 'web' AND length(p_subject) BETWEEN 1 AND 255 AND p_subject !~ '^uts_'
    AND p_mutation_digest ~ '^[0-9a-f]{64}$' AND jsonb_typeof(p_effects) = 'array');
  PERFORM uts.lock_web_authority_intent(p_intent_id);
  PERFORM uts.lock_subject(p_subject);
  SELECT * INTO canceled FROM uts.web_authority_cancellations WHERE intent_id = p_intent_id;
  IF FOUND THEN
    RETURN QUERY SELECT 'refused', CASE WHEN canceled.scope_kind = 'user' AND canceled.subject = p_subject
      THEN 'already_resolved' ELSE 'intent_conflict' END, NULL::text, NULL::integer;
    RETURN;
  END IF;

  count_effects := jsonb_array_length(p_effects);
  PERFORM uts.require_inputs('uts.prepare_authority_hold',
    count_effects BETWEEN 1 AND CASE WHEN p_chunked THEN 4096 ELSE 64 END
    AND p_predecessor_version BETWEEN 0 AND 9007199254740991 - count_effects
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_effects) WITH ORDINALITY AS effect(value, seq)
      WHERE effect.value #>> '{body,subject}' IS DISTINCT FROM p_subject
        OR (effect.value #>> '{body,source_version}')::bigint IS DISTINCT FROM p_predecessor_version + effect.seq
        OR effect.value #>> '{body,operation_id}' IS NULL
    ));
  digest_value := sha256(convert_to(jsonb_build_object('intent_id', p_intent_id, 'subject', p_subject,
    'predecessor_version', p_predecessor_version, 'mutation_digest', p_mutation_digest, 'effects', p_effects)::text, 'UTF8'));
  SELECT * INTO held FROM uts.authority_holds AS hold WHERE hold.intent_id = p_intent_id;
  IF FOUND THEN
    IF held.subject <> p_subject OR held.batch_digest <> digest_value THEN
      RETURN QUERY SELECT 'refused'::text, 'intent_conflict'::text, NULL::text, NULL::integer;
    ELSE
      RETURN QUERY SELECT held.state, NULL::text, encode(held.batch_digest, 'hex'), held.applied_count;
    END IF;
    RETURN;
  END IF;
  IF p_fresh AND NOT uts.bulk_import_ready(p_environment, false) THEN
    RETURN QUERY SELECT 'refused'::text, 'heartbeat_stale'::text, NULL::text, NULL::integer;
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM uts.web_organization_authority_holds AS hold WHERE hold.intent_id = p_intent_id)
    OR EXISTS (SELECT 1 FROM uts.authority_hold_plans AS plan
      WHERE (plan.intent_id = p_intent_id OR (plan.subject = p_subject AND plan.next_offset < plan.total_effects))
        AND NOT (p_chunked AND plan.intent_id = p_intent_id))
    OR EXISTS (SELECT 1 FROM uts.authority_holds AS hold WHERE hold.subject = p_subject AND hold.state = 'prepared')
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_effects) AS effect
      WHERE EXISTS (SELECT 1 FROM uts.authority_hold_effects AS saved WHERE saved.operation_id = (effect #>> '{body,operation_id}')::uuid)
        OR EXISTS (SELECT 1 FROM uts.subject_operations AS stored WHERE stored.operation_id = (effect #>> '{body,operation_id}')::uuid)
    ) OR (SELECT count(DISTINCT (effect #>> '{body,operation_id}')::uuid) FROM jsonb_array_elements(p_effects) AS effect) <> count_effects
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

  BEGIN
    INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version, batch_digest, state)
    VALUES (p_intent_id, p_subject, p_predecessor_version, p_predecessor_version + count_effects, digest_value, 'prepared');
    INSERT INTO uts.authority_hold_effects (operation_id, intent_id, position, effect_kind, effect_digest)
    SELECT (effect.value #>> '{body,operation_id}')::uuid, p_intent_id, effect.seq::integer, effect.value ->> 'kind',
      uts.authority_effect_digest(effect.value ->> 'kind', effect.value -> 'body')
    FROM jsonb_array_elements(p_effects) WITH ORDINALITY AS effect(value, seq);
    IF account_exists THEN PERFORM uts.mask_held_account(p_subject, p_intent_id); END IF;
    PERFORM uts.write_workload_audit_event(p_environment, 'ai.kilo.uts.authority_hold.prepared',
      3001, 99, p_subject, p_workload, jsonb_build_object('intentId', p_intent_id, 'sourceVersion', p_predecessor_version + count_effects));
    IF p_fresh AND NOT uts.bulk_import_ready(p_environment, false) THEN
      RAISE EXCEPTION 'Web readiness expired during subject prepare' USING ERRCODE = 'PBR01';
    END IF;
    RETURN QUERY SELECT 'prepared'::text, NULL::text, encode(digest_value, 'hex'), 0;
  EXCEPTION WHEN SQLSTATE 'PBR01' THEN
    RETURN QUERY SELECT 'refused'::text, 'heartbeat_stale'::text, NULL::text, NULL::integer;
  END;
END
$$;

CREATE OR REPLACE FUNCTION uts.prepare_authority_hold(
  p_environment text, p_workload text, p_intent_id uuid, p_subject text,
  p_predecessor_version bigint, p_mutation_digest text, p_effects jsonb
) RETURNS TABLE (outcome text, error text, batch_digest text, applied_count integer)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT * FROM uts.prepare_authority_hold_plan($1, $2, $3, $4, $5, $6, $7, false, false)
$$;

CREATE OR REPLACE FUNCTION uts.prepare_fresh_authority_hold(
  p_environment text, p_workload text, p_intent_id uuid, p_subject text,
  p_predecessor_version bigint, p_mutation_digest text, p_effects jsonb
) RETURNS TABLE (outcome text, error text, batch_digest text, applied_count integer)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT * FROM uts.prepare_authority_hold_plan($1, $2, $3, $4, $5, $6, $7, false, true)
$$;

ALTER FUNCTION uts.organization_authority_hold(text, text, jsonb) RENAME TO organization_authority_hold_locked;
REVOKE EXECUTE ON FUNCTION uts.organization_authority_hold_locked(text, text, jsonb) FROM PUBLIC, uts_app;

CREATE FUNCTION uts.organization_authority_hold(p_environment text, p_workload text, p_request jsonb)
RETURNS TABLE (outcome text, error text, batch_digest text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  intent uuid := (p_request->>'intent_id')::uuid;
  org uuid := (p_request->>'app_organization_id')::uuid;
  canceled uts.web_authority_cancellations%ROWTYPE;
BEGIN
  IF p_request->>'action' = 'cancel' THEN
    RETURN QUERY SELECT receipt.outcome, receipt.error, receipt.batch_digest
    FROM uts.cancel_web_authority_hold(p_environment, p_workload, 'organization', org::text, intent) AS receipt;
    RETURN;
  ELSIF p_request->>'action' = 'prepare' THEN
    PERFORM uts.require_inputs('uts.organization_authority_hold',
      num_nulls(p_environment, p_workload, intent, org) = 0 AND p_workload = 'web');
    PERFORM uts.lock_web_authority_intent(intent);
    PERFORM pg_advisory_xact_lock(hashtextextended('uts.organization:' || org::text, 0));
    SELECT * INTO canceled FROM uts.web_authority_cancellations WHERE intent_id = intent;
    IF FOUND THEN
      RETURN QUERY SELECT 'refused', CASE WHEN canceled.scope_kind = 'organization' AND canceled.subject = org::text
        THEN 'already_resolved' ELSE 'intent_conflict' END, NULL::text;
      RETURN;
    END IF;
    IF EXISTS (SELECT 1 FROM uts.authority_holds WHERE intent_id = intent)
      OR EXISTS (SELECT 1 FROM uts.authority_hold_plans WHERE intent_id = intent) THEN
      RETURN QUERY SELECT 'refused'::text, 'intent_conflict'::text, NULL::text;
      RETURN;
    END IF;
  END IF;
  RETURN QUERY SELECT * FROM uts.organization_authority_hold_locked(p_environment, p_workload, p_request);
END
$$;

CREATE FUNCTION uts.cancel_web_authority_hold(
  p_environment text, p_workload text, p_scope text, p_subject text, p_intent uuid
) RETURNS TABLE (outcome text, error text, batch_digest text, applied_count integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  canceled uts.web_authority_cancellations%ROWTYPE;
  user_hold uts.authority_holds%ROWTYPE;
  organization_hold uts.web_organization_authority_holds%ROWTYPE;
  plan uts.authority_hold_plans%ROWTYPE;
BEGIN
  PERFORM uts.require_inputs('uts.cancel_web_authority_hold',
    num_nulls(p_environment, p_workload, p_scope, p_subject, p_intent) = 0
    AND p_workload = 'web' AND p_scope IN ('user', 'organization')
    AND length(p_subject) BETWEEN 1 AND 255 AND p_subject !~ '^uts_');
  PERFORM uts.lock_web_authority_intent(p_intent);
  IF p_scope = 'user' THEN
    PERFORM uts.lock_subject(p_subject);
  ELSE
    p_subject := (p_subject::uuid)::text;
    PERFORM pg_advisory_xact_lock(hashtextextended('uts.organization:' || p_subject, 0));
  END IF;
  SELECT * INTO canceled FROM uts.web_authority_cancellations WHERE intent_id = p_intent;
  IF FOUND THEN
    IF canceled.scope_kind = p_scope AND canceled.subject = p_subject THEN
      RETURN QUERY SELECT 'canceled'::text, NULL::text, NULL::text, NULL::integer;
    ELSE
      RETURN QUERY SELECT 'refused'::text, 'intent_conflict'::text, NULL::text, NULL::integer;
    END IF;
    RETURN;
  END IF;

  SELECT * INTO user_hold FROM uts.authority_holds WHERE intent_id = p_intent;
  SELECT * INTO organization_hold FROM uts.web_organization_authority_holds WHERE intent_id = p_intent;
  SELECT * INTO plan FROM uts.authority_hold_plans WHERE intent_id = p_intent;
  IF (user_hold.intent_id IS NOT NULL AND (p_scope <> 'user' OR user_hold.subject <> p_subject))
    OR (organization_hold.intent_id IS NOT NULL AND (p_scope <> 'organization' OR organization_hold.org_id::text <> p_subject))
    OR (plan.intent_id IS NOT NULL AND (p_scope <> 'user' OR plan.subject <> p_subject)) THEN
    RETURN QUERY SELECT 'refused'::text, 'intent_conflict'::text, NULL::text, NULL::integer;
    RETURN;
  END IF;
  IF user_hold.intent_id IS NOT NULL THEN
    IF user_hold.state = 'prepared' AND user_hold.applied_count = 0 THEN
      RETURN QUERY SELECT * FROM uts.resolve_authority_hold(p_environment, p_workload, 'abort',
        p_intent, p_subject, encode(user_hold.batch_digest, 'hex'));
    ELSE
      RETURN QUERY SELECT user_hold.state, NULL::text, encode(user_hold.batch_digest, 'hex'), user_hold.applied_count;
    END IF;
    RETURN;
  END IF;
  IF organization_hold.intent_id IS NOT NULL THEN
    IF organization_hold.state = 'prepared' AND NOT EXISTS (SELECT 1 FROM uts.subject_operations
      WHERE operation_id = organization_hold.operation_id) THEN
      RETURN QUERY SELECT receipt.outcome, receipt.error, receipt.batch_digest, NULL::integer
      FROM uts.organization_authority_hold_locked(p_environment, p_workload, jsonb_build_object(
        'action', 'abort', 'intent_id', p_intent, 'app_organization_id', p_subject,
        'batch_digest', encode(organization_hold.batch_digest, 'hex'))) AS receipt;
    ELSE
      RETURN QUERY SELECT organization_hold.state, NULL::text, encode(organization_hold.batch_digest, 'hex'), NULL::integer;
    END IF;
    RETURN;
  END IF;
  DELETE FROM uts.authority_hold_plans WHERE intent_id = p_intent;
  INSERT INTO uts.web_authority_cancellations (intent_id, scope_kind, subject) VALUES (p_intent, p_scope, p_subject);
  RETURN QUERY SELECT 'canceled'::text, NULL::text, NULL::text, NULL::integer;
END
$$;

CREATE FUNCTION uts.stage_authority_hold_chunk(p_environment text, p_workload text, p_request jsonb)
RETURNS TABLE (outcome text, error text, batch_digest text, applied_count integer, next_offset integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  intent uuid := (p_request->>'intent_id')::uuid;
  target text := p_request->>'subject';
  predecessor bigint := (p_request->>'predecessor_version')::bigint;
  mutation_digest text := p_request->>'mutation_digest';
  plan_digest bytea := decode(p_request->>'plan_digest', 'hex');
  total integer := (p_request->>'total_effects')::integer;
  start_at integer := (p_request->>'offset')::integer;
  chunk_text text := p_request->>'effects_json';
  chunk jsonb := chunk_text::jsonb;
  chunk_digest bytea := sha256(convert_to(chunk_text, 'UTF8'));
  plan uts.authority_hold_plans%ROWTYPE;
  saved_chunk uts.authority_hold_chunks%ROWTYPE;
  held uts.authority_holds%ROWTYPE;
  complete_digest bytea;
  effects jsonb;
BEGIN
  PERFORM uts.require_inputs('uts.stage_authority_hold_chunk',
    num_nulls(p_environment, p_workload, intent, target, predecessor, mutation_digest, plan_digest, total, start_at, chunk) = 0
    AND p_workload = 'web' AND length(target) BETWEEN 1 AND 255 AND target !~ '^uts_'
    AND total BETWEEN 65 AND 4096 AND start_at >= 0 AND start_at < total AND start_at % 64 = 0
    AND predecessor BETWEEN 0 AND 9007199254740991 - total
    AND mutation_digest ~ '^[0-9a-f]{64}$' AND octet_length(plan_digest) = 32
    AND octet_length(chunk_text) <= 131072 AND jsonb_typeof(chunk) = 'array');
  PERFORM uts.lock_web_authority_intent(intent);
  PERFORM uts.lock_subject(target);
  IF EXISTS (SELECT 1 FROM uts.web_authority_cancellations WHERE intent_id = intent) THEN
    RETURN QUERY SELECT 'refused', CASE WHEN EXISTS (SELECT 1 FROM uts.web_authority_cancellations
      WHERE intent_id = intent AND scope_kind = 'user' AND subject = target) THEN 'already_resolved' ELSE 'intent_conflict' END,
      NULL::text, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  PERFORM uts.require_inputs('uts.stage_authority_hold_chunk',
    jsonb_array_length(chunk) = least(64, total - start_at) AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(chunk) WITH ORDINALITY AS effect(value, seq)
      WHERE effect.value->>'kind' IS DISTINCT FROM 'membership'
        OR effect.value #> '{body,role}' IS DISTINCT FROM 'null'::jsonb
        OR effect.value #>> '{body,subject}' IS DISTINCT FROM target
        OR (effect.value #>> '{body,source_version}')::bigint IS DISTINCT FROM predecessor + start_at + effect.seq
        OR effect.value #>> '{body,operation_id}' IS NULL
        OR effect.value #>> '{body,app_organization_id}' IS NULL
    ));
  SELECT * INTO plan FROM uts.authority_hold_plans WHERE intent_id = intent;
  IF FOUND THEN
    IF plan.subject <> target OR plan.predecessor_version <> predecessor OR plan.total_effects <> total
      OR plan.mutation_digest <> decode(mutation_digest, 'hex') OR plan.plan_digest <> plan_digest THEN
      RETURN QUERY SELECT 'refused'::text, 'intent_conflict'::text, NULL::text, NULL::integer, NULL::integer;
      RETURN;
    END IF;
    SELECT * INTO saved_chunk FROM uts.authority_hold_chunks WHERE intent_id = intent AND effect_offset = start_at;
    IF FOUND THEN
      IF saved_chunk.chunk_digest <> chunk_digest THEN
        RETURN QUERY SELECT 'refused'::text, 'intent_conflict'::text, NULL::text, NULL::integer, NULL::integer;
      ELSIF plan.next_offset = total THEN
        SELECT * INTO STRICT held FROM uts.authority_holds WHERE intent_id = intent;
        RETURN QUERY SELECT held.state, NULL::text, encode(held.batch_digest, 'hex'), held.applied_count, NULL::integer;
      ELSE
        RETURN QUERY SELECT 'staged'::text, NULL::text, NULL::text, NULL::integer, plan.next_offset;
      END IF;
      RETURN;
    END IF;
    IF plan.next_offset <> start_at THEN
      RETURN QUERY SELECT 'refused'::text, 'intent_conflict'::text, NULL::text, NULL::integer, NULL::integer;
      RETURN;
    END IF;
  ELSIF start_at <> 0 OR EXISTS (SELECT 1 FROM uts.authority_holds
    WHERE intent_id = intent OR (subject = target AND state = 'prepared'))
    OR EXISTS (SELECT 1 FROM uts.web_organization_authority_holds WHERE intent_id = intent)
    OR EXISTS (SELECT 1 FROM uts.authority_hold_plans AS other WHERE other.subject = target AND other.next_offset < other.total_effects) THEN
    RETURN QUERY SELECT 'refused'::text, 'intent_conflict'::text, NULL::text, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  IF NOT uts.bulk_import_ready(p_environment, false) THEN
    RETURN QUERY SELECT 'refused'::text, 'heartbeat_stale'::text, NULL::text, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  IF plan.intent_id IS NULL THEN
    INSERT INTO uts.authority_hold_plans (intent_id, subject, predecessor_version, total_effects, mutation_digest, plan_digest)
    VALUES (intent, target, predecessor, total, decode(mutation_digest, 'hex'), plan_digest);
  END IF;
  IF start_at + jsonb_array_length(chunk) < total THEN
    INSERT INTO uts.authority_hold_chunks (intent_id, effect_offset, chunk_digest, effects_json)
    VALUES (intent, start_at, chunk_digest, chunk_text);
    UPDATE uts.authority_hold_plans AS current SET next_offset = start_at + 64 WHERE current.intent_id = intent;
    RETURN QUERY SELECT 'staged'::text, NULL::text, NULL::text, NULL::integer, start_at + 64;
    RETURN;
  END IF;

  SELECT sha256(convert_to(string_agg(part.effects_json, E'\n' ORDER BY part.effect_offset) || E'\n' || chunk_text, 'UTF8'))
  INTO complete_digest FROM uts.authority_hold_chunks AS part WHERE part.intent_id = intent;
  IF complete_digest IS DISTINCT FROM plan_digest THEN
    RETURN QUERY SELECT 'refused'::text, 'intent_conflict'::text, NULL::text, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  SELECT jsonb_agg(effect.value ORDER BY part.effect_offset, effect.seq) || chunk INTO effects
  FROM uts.authority_hold_chunks AS part
  CROSS JOIN LATERAL jsonb_array_elements(part.effects_json::jsonb) WITH ORDINALITY AS effect(value, seq)
  WHERE part.intent_id = intent;
  SELECT prepared.outcome, prepared.error, prepared.batch_digest, prepared.applied_count
  INTO STRICT outcome, error, batch_digest, applied_count
  FROM uts.prepare_authority_hold_plan(p_environment, p_workload, intent, target, predecessor,
    mutation_digest, effects, true, true) AS prepared;
  IF outcome = 'prepared' THEN
    UPDATE uts.authority_hold_plans AS current SET next_offset = total WHERE current.intent_id = intent;
    UPDATE uts.authority_hold_chunks AS part SET effects_json = NULL WHERE part.intent_id = intent;
    INSERT INTO uts.authority_hold_chunks (intent_id, effect_offset, chunk_digest)
    VALUES (intent, start_at, chunk_digest);
  END IF;
  RETURN NEXT;
END
$$;

ALTER FUNCTION uts.apply_authority_hold_effect(text, text, text, jsonb, boolean) RENAME TO apply_held_authority_effect;
CREATE FUNCTION uts.apply_authority_hold_effect(
  p_environment text, p_workload text, p_kind text, p_body jsonb, p_revoke_email_access boolean DEFAULT false
) RETURNS TABLE (outcome text, error text, retry_after_seconds integer, feed_entries jsonb)
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE target text := p_body->>'subject';
BEGIN
  PERFORM uts.lock_subject(target);
  IF EXISTS (SELECT 1 FROM uts.authority_hold_plans AS plan WHERE plan.subject = target AND plan.next_offset < plan.total_effects) THEN
    RAISE EXCEPTION 'authority hold plan is incomplete' USING ERRCODE = '40001';
  END IF;
  RETURN QUERY SELECT * FROM uts.apply_held_authority_effect(p_environment, p_workload, p_kind, p_body, p_revoke_email_access);
END
$$;

REVOKE ALL ON TABLE uts.web_authority_cancellations, uts.authority_hold_plans, uts.authority_hold_chunks FROM PUBLIC, uts_app;
REVOKE ALL ON FUNCTION uts.lock_web_authority_intent(uuid),
  uts.prepare_authority_hold_plan(text, text, uuid, text, bigint, text, jsonb, boolean, boolean),
  uts.apply_held_authority_effect(text, text, text, jsonb, boolean), uts.apply_authority_hold_effect(text, text, text, jsonb, boolean)
FROM PUBLIC, uts_app;
REVOKE ALL ON FUNCTION uts.cancel_web_authority_hold(text, text, text, text, uuid),
  uts.stage_authority_hold_chunk(text, text, jsonb), uts.organization_authority_hold(text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.cancel_web_authority_hold(text, text, text, text, uuid),
  uts.stage_authority_hold_chunk(text, text, jsonb), uts.organization_authority_hold(text, text, jsonb) TO uts_app;

CREATE TABLE uts.web_authority_import_admissions (
  environment text NOT NULL CHECK (environment IN ('production', 'staging')),
  subject uts.account_id NOT NULL,
  epoch uuid NOT NULL,
  source_version bigint NOT NULL CHECK (source_version BETWEEN 0 AND 9007199254740991),
  request_id uuid NOT NULL,
  receipt_digest uts.sha256 NOT NULL,
  snapshot_digest uts.sha256,
  expires_at timestamptz,
  applied boolean NOT NULL DEFAULT false,
  CHECK ((snapshot_digest IS NULL) = (expires_at IS NULL)),
  CHECK (NOT applied OR snapshot_digest IS NOT NULL),
  PRIMARY KEY (environment, subject)
);
REVOKE ALL ON TABLE uts.web_authority_import_admissions FROM PUBLIC, uts_app;

CREATE FUNCTION uts.finalize_enrolled_bulk_import(
  p_environment text, p_workload text, p_subject text, p_epoch uuid,
  p_source_version bigint, p_request_id uuid, p_receipt_digest text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  admission uts.web_authority_import_admissions%ROWTYPE;
  digest bytea := decode(p_receipt_digest, 'hex');
BEGIN
  PERFORM uts.require_inputs('uts.finalize_enrolled_bulk_import',
    num_nulls(p_environment, p_workload, p_subject, p_epoch, p_source_version, p_request_id, digest) = 0
    AND p_environment IN ('production', 'staging') AND p_workload = 'web'
    AND length(p_subject) BETWEEN 1 AND 255 AND p_subject !~ '^uts_'
    AND p_source_version BETWEEN 0 AND 9007199254740991 AND octet_length(digest) = 32);
  PERFORM uts.lock_subject(p_subject);
  SELECT * INTO admission FROM uts.web_authority_import_admissions
  WHERE environment = p_environment AND subject = p_subject;
  IF admission.epoch = p_epoch AND admission.source_version = p_source_version
    AND admission.request_id = p_request_id AND admission.receipt_digest = digest THEN RETURN true; END IF;
  IF admission.applied OR EXISTS (SELECT 1 FROM uts.accounts WHERE id = p_subject)
    OR EXISTS (SELECT 1 FROM uts.subject_tombstones WHERE subject = p_subject
      AND (reason = 'account_deleted' OR source_version >= p_source_version))
    OR NOT EXISTS (SELECT 1 FROM uts.web_authority_bootstrap_receipts AS receipt
      WHERE receipt.environment = p_environment AND receipt.subject = p_subject AND receipt.epoch = p_epoch
        AND receipt.source_version = p_source_version AND receipt.request_id = p_request_id
        AND receipt.receipt_digest = digest AND receipt.expires_at > clock_timestamp()
        AND receipt.membership_digest = sha256(convert_to('[]', 'UTF8')))
  THEN RETURN false; END IF;
  INSERT INTO uts.web_authority_import_admissions (environment, subject, epoch, source_version, request_id, receipt_digest)
  VALUES (p_environment, p_subject, p_epoch, p_source_version, p_request_id, digest)
  ON CONFLICT (environment, subject) DO UPDATE SET epoch = excluded.epoch,
    source_version = excluded.source_version, request_id = excluded.request_id,
    receipt_digest = excluded.receipt_digest, snapshot_digest = NULL, expires_at = NULL;
  RETURN true;
END
$$;

CREATE FUNCTION uts.reserve_enrolled_bulk_import(
  p_environment text, p_workload text, p_subject text, p_epoch uuid,
  p_source_version bigint, p_snapshot_digest text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  admission uts.web_authority_import_admissions%ROWTYPE;
  digest bytea := decode(p_snapshot_digest, 'hex');
BEGIN
  PERFORM uts.require_inputs('uts.reserve_enrolled_bulk_import',
    num_nulls(p_environment, p_workload, p_subject, p_epoch, p_source_version, digest) = 0
    AND p_environment IN ('production', 'staging') AND p_workload = 'web'
    AND length(p_subject) BETWEEN 1 AND 255 AND p_subject !~ '^uts_'
    AND p_source_version BETWEEN 0 AND 9007199254740991 AND octet_length(digest) = 32);
  PERFORM uts.lock_subject(p_subject);
  IF NOT uts.bulk_import_ready(p_environment, false)
    OR EXISTS (SELECT 1 FROM uts.subject_tombstones WHERE subject = p_subject
      AND (reason = 'account_deleted' OR source_version >= p_source_version))
    OR EXISTS (SELECT 1 FROM uts.pending_mailbox_moves WHERE subject = p_subject)
    OR EXISTS (SELECT 1 FROM uts.authority_holds WHERE subject = p_subject AND state = 'prepared')
    OR EXISTS (SELECT 1 FROM uts.authority_hold_plans WHERE subject = p_subject AND next_offset < total_effects)
  THEN RETURN false; END IF;
  SELECT * INTO admission FROM uts.web_authority_import_admissions
  WHERE environment = p_environment AND subject = p_subject;
  IF NOT FOUND OR admission.epoch <> p_epoch OR admission.source_version <> p_source_version
    OR ((admission.applied OR admission.expires_at > clock_timestamp()) AND admission.snapshot_digest <> digest)
  THEN RETURN false; END IF;
  UPDATE uts.web_authority_import_admissions SET snapshot_digest = digest, expires_at = clock_timestamp() + interval '15 seconds'
  WHERE environment = p_environment AND subject = p_subject;
  RETURN true;
END
$$;

CREATE FUNCTION uts.import_enrolled_bulk_account(
  p_environment text, p_workload text, p_app_user_id text, p_primary_email text,
  p_status uts.account_status, p_identities jsonb, p_sso_authority jsonb, p_passkeys jsonb,
  p_rp_id text, p_source_version bigint, p_additional_providers text[], p_epoch uuid, p_snapshot_digest text
) RETURNS TABLE (outcome text, error text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE admission uts.web_authority_import_admissions%ROWTYPE;
BEGIN
  PERFORM uts.require_inputs('uts.import_enrolled_bulk_account', p_workload = 'web' AND p_app_user_id IS NOT NULL);
  PERFORM uts.lock_subject(p_app_user_id);
  SELECT * INTO admission FROM uts.web_authority_import_admissions AS slot
  WHERE slot.environment = p_environment AND slot.subject = p_app_user_id AND slot.epoch = p_epoch
    AND slot.source_version = p_source_version AND slot.snapshot_digest = decode(p_snapshot_digest, 'hex')
    AND slot.expires_at > clock_timestamp();
  IF NOT FOUND OR p_status IS DISTINCT FROM 'active'
    OR EXISTS (SELECT 1 FROM uts.authority_hold_plans WHERE subject = p_app_user_id AND next_offset < total_effects) THEN
    RETURN QUERY SELECT 'refused'::text, 'enrollment_not_admitted'::text;
    RETURN;
  END IF;
  BEGIN
    SELECT result.outcome, result.error INTO STRICT outcome, error
    FROM uts.import_bulk_account(p_environment, p_workload, p_app_user_id, p_primary_email, p_status,
      p_identities, p_sso_authority, p_passkeys, p_rp_id, p_source_version, p_additional_providers) AS result;
    IF outcome IN ('imported', 'already_imported') AND admission.expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'Web import admission expired during import' USING ERRCODE = 'PBR03';
    END IF;
    IF outcome = 'already_imported' AND (NOT admission.applied OR NOT EXISTS (
      SELECT 1 FROM uts.accounts AS account WHERE account.id = p_app_user_id AND account.status = 'active'
        AND account.imported_at IS NOT NULL AND NOT account.credential_recovery_required
        AND account.primary_email = p_primary_email AND account.status_version = p_source_version
        AND account.email_version = p_source_version AND account.credential_import_version = p_source_version
    ) OR EXISTS (SELECT 1 FROM uts.authority_holds WHERE subject = p_app_user_id AND state = 'committed'
      AND last_version > p_source_version)) THEN
      outcome := 'refused';
      error := 'stale';
    ELSIF outcome = 'imported' THEN
      UPDATE uts.web_authority_import_admissions SET applied = true
      WHERE environment = p_environment AND subject = p_app_user_id;
    END IF;
    RETURN NEXT;
  EXCEPTION WHEN SQLSTATE 'PBR03' THEN
    RETURN QUERY SELECT 'refused'::text, 'enrollment_not_admitted'::text;
  END;
END
$$;

CREATE FUNCTION uts.clear_deleted_web_import_admission() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  DELETE FROM uts.web_authority_import_admissions WHERE subject = NEW.subject;
  RETURN NULL;
END
$$;
CREATE TRIGGER subject_tombstones_clear_web_import_admission
AFTER INSERT ON uts.subject_tombstones FOR EACH ROW WHEN (NEW.reason = 'account_deleted')
EXECUTE FUNCTION uts.clear_deleted_web_import_admission();

ALTER TABLE uts.subject_operations ADD COLUMN policy_digest uts.sha256;

CREATE FUNCTION uts.sync_sso_organization_exact(
  p_environment text, p_operation_id uuid, p_org_id uuid, p_workos_organization_id text,
  p_workos_connection_ids text[], p_domains text[], p_enforcement uts.sso_enforcement,
  p_actor text, p_workload text, p_source_version bigint
) RETURNS TABLE (outcome text, error text, exact boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  stored_version bigint;
  normalized_policy bytea := sha256(convert_to(jsonb_build_object(
    'org', p_org_id,
    'workos_organization_id', p_workos_organization_id,
    'workos_connection_ids', to_jsonb(ARRAY(SELECT id FROM unnest(p_workos_connection_ids) AS id ORDER BY id COLLATE "C")),
    'domains', to_jsonb(ARRAY(SELECT id FROM unnest(p_domains) AS id ORDER BY id COLLATE "C")),
    'enforcement', p_enforcement::text)::text, 'UTF8'));
BEGIN
  PERFORM uts.lock_organization_authority_domains(p_org_id, p_domains);
  IF EXISTS (SELECT 1 FROM uts.web_organization_authority_holds AS hold WHERE hold.org_id = p_org_id AND hold.state = 'prepared') THEN
    RETURN QUERY SELECT 'retry_later', 'domain_conflict', false;
    RETURN;
  END IF;
  SELECT policy.event_version INTO stored_version FROM uts.org_sso_policies AS policy WHERE policy.org_id = p_org_id;
  IF stored_version >= p_source_version THEN
    outcome := 'already_applied';
  ELSE
    SELECT result.outcome, result.error INTO STRICT outcome, error
    FROM uts.sync_sso_organization(p_environment, p_operation_id, p_org_id, p_workos_organization_id,
      p_workos_connection_ids, p_domains, p_enforcement, p_actor, p_workload, p_source_version) AS result;
  END IF;
  -- A freshly applied operation binds the policy it carried, in the same
  -- transaction. A replay must match the stored receipt: rewriting the digest
  -- would let a changed policy or a cleared receipt read as exact.
  IF outcome = 'applied' THEN
    UPDATE uts.subject_operations AS receipt SET policy_digest = normalized_policy
    WHERE receipt.operation_id = p_operation_id AND receipt.operation = 'sso_organization_sync'
      AND receipt.target = p_org_id::text AND receipt.source_version = p_source_version;
  END IF;
  exact := outcome IN ('applied', 'already_applied') AND EXISTS (
    SELECT 1 FROM uts.subject_operations AS receipt WHERE receipt.operation_id = p_operation_id
      AND receipt.operation = 'sso_organization_sync' AND receipt.target = p_org_id::text
      AND receipt.source_version = p_source_version AND receipt.policy_digest = normalized_policy
  ) AND EXISTS (
    SELECT 1 FROM uts.org_sso_policies AS policy WHERE policy.org_id = p_org_id
      AND policy.event_version = p_source_version AND policy.enforcement = p_enforcement
  ) AND ARRAY(SELECT connection.workos_connection_id FROM uts.sso_connections AS connection
    WHERE connection.org_id = p_org_id AND connection.status = 'active'
    ORDER BY connection.workos_connection_id COLLATE "C") = ARRAY(SELECT id FROM unnest(p_workos_connection_ids) AS id ORDER BY id COLLATE "C")
  AND NOT EXISTS (SELECT 1 FROM uts.sso_connections AS connection
    WHERE connection.org_id = p_org_id AND connection.status = 'active'
      AND connection.workos_organization_id IS DISTINCT FROM p_workos_organization_id)
  AND ARRAY(SELECT domain.domain FROM uts.sso_domains AS domain WHERE domain.org_id = p_org_id AND domain.status = 'verified'
    ORDER BY domain.domain COLLATE "C") = ARRAY(SELECT id FROM unnest(p_domains) AS id ORDER BY id COLLATE "C");
  RETURN NEXT;
END
$$;

REVOKE ALL ON FUNCTION uts.clear_deleted_web_import_admission() FROM PUBLIC, uts_app;
REVOKE ALL ON FUNCTION uts.finalize_enrolled_bulk_import(text, text, text, uuid, bigint, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.finalize_enrolled_bulk_import(text, text, text, uuid, bigint, uuid, text) TO uts_app;
REVOKE ALL ON FUNCTION uts.reserve_enrolled_bulk_import(text, text, text, uuid, bigint, text),
  uts.import_enrolled_bulk_account(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint, text[], uuid, text),
  uts.sync_sso_organization_exact(text, uuid, uuid, text, text[], text[], uts.sso_enforcement, text, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.reserve_enrolled_bulk_import(text, text, text, uuid, bigint, text),
  uts.import_enrolled_bulk_account(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint, text[], uuid, text),
  uts.sync_sso_organization_exact(text, uuid, uuid, text, text[], text[], uts.sso_enforcement, text, text, bigint) TO uts_app;

ALTER TABLE uts.web_authority_readiness ADD COLUMN generation bigint NOT NULL DEFAULT 0
  CHECK (generation BETWEEN 0 AND 9007199254740991);

CREATE FUNCTION uts.renew_web_authority_readiness(p_environment text, p_accept_by bigint, p_generation bigint)
RETURNS TABLE (ready boolean, generation bigint, fresh_until_ms bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  prior uts.web_authority_readiness%ROWTYPE;
  cutoff timestamptz;
BEGIN
  PERFORM uts.require_inputs('uts.renew_web_authority_readiness',
    num_nulls(p_environment, p_accept_by, p_generation) = 0
    AND p_environment IN ('development', 'staging', 'production')
    AND p_accept_by BETWEEN 1 AND 9007199254740991 AND p_generation BETWEEN 1 AND 9007199254740991);
  cutoff := to_timestamp(p_accept_by / 1000.0);
  INSERT INTO uts.web_authority_readiness (environment, fresh_until) VALUES (p_environment, '-infinity')
  ON CONFLICT (environment) DO NOTHING;
  SELECT * INTO STRICT prior FROM uts.web_authority_readiness WHERE environment = p_environment FOR UPDATE;
  IF cutoff <= clock_timestamp() OR cutoff > clock_timestamp() + interval '15250 milliseconds'
    OR p_generation < prior.generation THEN
    RETURN QUERY SELECT false, prior.generation,
      floor(extract(epoch FROM prior.fresh_until) * 1000)::bigint;
    RETURN;
  END IF;
  IF p_generation = prior.generation THEN
    RETURN QUERY SELECT prior.fresh_until = cutoff, prior.generation,
      floor(extract(epoch FROM prior.fresh_until) * 1000)::bigint;
    RETURN;
  END IF;
  -- A transaction stalled after this update can commit late, but cannot extend freshness past the cutoff.
  UPDATE uts.web_authority_readiness SET fresh_until = cutoff, generation = p_generation
  WHERE environment = p_environment;
  RETURN QUERY SELECT true, p_generation, p_accept_by;
END
$$;
REVOKE ALL ON FUNCTION uts.renew_web_authority_readiness(text, bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.renew_web_authority_readiness(text, bigint, bigint) TO uts_app;

-- The committed state a heartbeat answer must be judged by, read after the
-- renewal transaction committed. `fresh` is false once the stored cutoff has
-- passed, whatever the answering process's clock said.
CREATE FUNCTION uts.web_authority_readiness_state(p_environment text, p_generation bigint)
RETURNS TABLE (fresh boolean, generation bigint, fresh_until_ms bigint)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT ready.fresh_until > clock_timestamp(), ready.generation,
    floor(extract(epoch FROM ready.fresh_until) * 1000)::bigint
  FROM uts.web_authority_readiness AS ready
  WHERE ready.environment = p_environment AND ready.generation = p_generation
$$;
REVOKE ALL ON FUNCTION uts.web_authority_readiness_state(text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.web_authority_readiness_state(text, bigint) TO uts_app;

-- The legacy heartbeat writer published 150 seconds of freshness with no
-- generation check. It is retired with this cutover, and any freshness an
-- in-flight legacy call already published is invalidated.
CREATE OR REPLACE FUNCTION uts.bulk_import_ready(p_environment text, p_heartbeat boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_heartbeat THEN
    RAISE EXCEPTION 'the legacy readiness writer is retired' USING ERRCODE = '42501';
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM uts.web_authority_readiness AS ready
    WHERE ready.environment = p_environment AND ready.fresh_until > clock_timestamp()
  );
END
$$;
REVOKE ALL ON FUNCTION uts.bulk_import_ready(text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.bulk_import_ready(text, boolean) TO uts_app;

UPDATE uts.web_authority_readiness SET fresh_until = '-infinity';

-- The enrollment reservation is the permit for an enrolled import. Check it
-- before provider continuity I/O, so a batch item without a live reservation is
-- refused without reading sign-in secrets; the import transaction rechecks it.
CREATE FUNCTION uts.web_authority_import_permit(
  p_environment text, p_subject text, p_epoch uuid, p_source_version bigint
) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM uts.web_authority_import_admissions AS slot
    WHERE slot.environment = p_environment AND slot.subject = p_subject
      AND slot.epoch = p_epoch AND slot.source_version = p_source_version
      AND slot.expires_at > clock_timestamp()
  )
$$;
REVOKE ALL ON FUNCTION uts.web_authority_import_permit(text, text, uuid, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.web_authority_import_permit(text, text, uuid, bigint) TO uts_app;

-- A staged multipart plan must fence the common importer too: chunk zero can be
-- staged for an absent subject before the rest of the plan arrives.
CREATE OR REPLACE FUNCTION uts.import_account(
  p_environment text, p_workload text, p_app_user_id text, p_primary_email text,
  p_status uts.account_status, p_identities jsonb, p_sso_authority jsonb, p_passkeys jsonb,
  p_rp_id text, p_source_version bigint
) RETURNS TABLE (outcome text, error text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM uts.lock_subject(p_app_user_id);
  IF NOT uts.organization_authority_unheld((p_sso_authority->>'app_organization_id')::uuid) THEN
    RAISE EXCEPTION 'Web organization authority is being changed' USING ERRCODE = '40001';
  END IF;
  PERFORM uts.assert_unheld_authority_domain(p_primary_email);
  IF EXISTS (SELECT 1 FROM uts.authority_holds AS hold WHERE hold.subject = p_app_user_id AND hold.state = 'prepared')
    OR EXISTS (SELECT 1 FROM uts.authority_hold_plans AS plan
      WHERE plan.subject = p_app_user_id AND plan.next_offset < plan.total_effects)
  THEN
    RAISE EXCEPTION 'Web authority batch is prepared' USING ERRCODE = '40001';
  END IF;
  RETURN QUERY SELECT * FROM uts.import_account_unheld(p_environment, p_workload, p_app_user_id,
    p_primary_email, p_status, p_identities, p_sso_authority, p_passkeys, p_rp_id, p_source_version);
END
$$;
REVOKE ALL ON FUNCTION uts.import_account(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.import_account(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint) TO uts_app;
