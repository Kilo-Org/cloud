SET LOCAL ROLE uts_owner;

CREATE TABLE uts.web_organization_authority_holds (
  intent_id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  predecessor_version bigint NOT NULL CHECK (predecessor_version BETWEEN 0 AND 9007199254740990),
  target_domain text,
  enforcement uts.sso_enforcement NOT NULL,
  batch_digest uts.sha256 NOT NULL,
  effect_digest uts.sha256,
  state text NOT NULL CHECK (state IN ('prepared', 'committed', 'aborted')),
  CHECK ((state = 'committed') = (effect_digest IS NOT NULL))
);
CREATE UNIQUE INDEX web_organization_authority_pending_org
  ON uts.web_organization_authority_holds (org_id) WHERE state = 'prepared';

CREATE TABLE uts.web_organization_authority_domains (
  domain text PRIMARY KEY,
  intent_id uuid NOT NULL REFERENCES uts.web_organization_authority_holds (intent_id)
);
CREATE INDEX web_organization_authority_domains_by_intent
  ON uts.web_organization_authority_domains (intent_id);
REVOKE ALL ON uts.web_organization_authority_holds, uts.web_organization_authority_domains FROM uts_app;

CREATE FUNCTION uts.lock_organization_authority_domains(p_org uuid, p_domains text[]) RETURNS text[]
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  locked text;
  domains text[];
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('uts.organization:' || p_org::text, 0));
  SELECT ARRAY(
    SELECT candidate FROM unnest(p_domains) AS candidate
    UNION
    SELECT domain.domain FROM uts.sso_domains AS domain
    WHERE domain.org_id = p_org AND domain.status = 'verified'
    ORDER BY 1
  ) INTO domains;
  FOREACH locked IN ARRAY domains LOOP
    PERFORM pg_advisory_xact_lock(uts.sso_domain_lock_key(locked));
  END LOOP;
  RETURN domains;
END
$$;

CREATE FUNCTION uts.organization_authority_hold(
  p_environment text, p_workload text, p_request jsonb
) RETURNS TABLE (outcome text, error text, batch_digest text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  action text := p_request->>'action';
  intent uuid := (p_request->>'intent_id')::uuid;
  org uuid := (p_request->>'app_organization_id')::uuid;
  prior bigint := (p_request->>'predecessor_version')::bigint;
  policy jsonb := p_request->'policy';
  domains text[];
  digest bytea;
  saved uts.web_organization_authority_holds%ROWTYPE;
  sync_outcome text;
BEGIN
  PERFORM uts.require_inputs('uts.organization_authority_hold',
    num_nulls(p_environment, p_workload, intent, org, action) = 0
    AND p_workload = 'web' AND action IN ('prepare', 'status', 'abort', 'commit'));
  PERFORM pg_advisory_xact_lock(hashtextextended('uts.organization:' || org::text, 0));
  SELECT hold.* INTO saved FROM uts.web_organization_authority_holds AS hold
  WHERE hold.intent_id = intent;
  IF action = 'prepare' THEN
    PERFORM uts.require_inputs('uts.organization_authority_hold.prepare',
      prior BETWEEN 0 AND 9007199254740990 AND p_request->>'mutation_digest' ~ '^[a-f0-9]{64}$'
      AND jsonb_typeof(p_request->'domains') = 'array' AND jsonb_array_length(p_request->'domains') <= 100);
    digest := sha256(convert_to(p_request::text, 'UTF8'));
    IF saved.intent_id IS NOT NULL THEN
      IF saved.org_id = org AND saved.batch_digest = digest THEN
        RETURN QUERY SELECT saved.state, NULL::text, encode(digest, 'hex');
      ELSE
        RETURN QUERY SELECT 'refused', 'intent_conflict', NULL::text;
      END IF;
      RETURN;
    END IF;
    domains := uts.lock_organization_authority_domains(org,
      ARRAY(SELECT jsonb_array_elements_text(p_request->'domains')));
    IF NOT uts.bulk_import_ready(p_environment, false) THEN
      RETURN QUERY SELECT 'refused', 'heartbeat_stale', NULL::text;
    ELSIF EXISTS (SELECT 1 FROM uts.web_organization_authority_holds AS hold
      WHERE hold.org_id = org AND hold.state = 'prepared') THEN
      RETURN QUERY SELECT 'refused', 'intent_conflict', NULL::text;
    ELSIF EXISTS (SELECT 1 FROM uts.org_sso_policies AS live
      WHERE live.org_id = org AND live.event_version > prior) THEN
      RETURN QUERY SELECT 'refused', 'version_conflict', NULL::text;
    ELSIF EXISTS (SELECT 1 FROM uts.web_organization_authority_domains AS held
      WHERE held.domain = ANY(domains)) THEN
      RETURN QUERY SELECT 'refused', 'scope_conflict', NULL::text;
    ELSE
      BEGIN
        INSERT INTO uts.web_organization_authority_holds
          (intent_id, org_id, predecessor_version, target_domain, enforcement, batch_digest, state)
        VALUES (intent, org, prior, p_request->>'target_domain',
          (p_request->>'enforcement')::uts.sso_enforcement, digest, 'prepared');
        INSERT INTO uts.web_organization_authority_domains (domain, intent_id)
        SELECT domain, intent FROM unnest(domains) AS domain;
        IF NOT uts.bulk_import_ready(p_environment, false) THEN
          RAISE EXCEPTION 'Web readiness expired during organization prepare' USING ERRCODE = 'PBR01';
        END IF;
        RETURN QUERY SELECT 'prepared', NULL::text, encode(digest, 'hex');
      EXCEPTION WHEN SQLSTATE 'PBR01' THEN
        RETURN QUERY SELECT 'refused', 'heartbeat_stale', NULL::text;
      END;
    END IF;
    RETURN;
  END IF;

  IF saved.intent_id IS NULL OR saved.org_id <> org OR (action <> 'status' AND
    saved.batch_digest IS DISTINCT FROM decode(p_request->>'batch_digest', 'hex')) THEN
    RETURN QUERY SELECT 'refused', 'intent_unknown', NULL::text;
    RETURN;
  END IF;
  IF action = 'status' THEN
    RETURN QUERY SELECT saved.state, NULL::text, encode(saved.batch_digest, 'hex');
    RETURN;
  END IF;
  digest := CASE WHEN action = 'commit' THEN sha256(convert_to(policy::text, 'UTF8')) END;
  IF saved.state <> 'prepared' THEN
    IF (action = 'abort' AND saved.state = 'aborted') OR
      (action = 'commit' AND saved.state = 'committed' AND saved.effect_digest = digest) THEN
      RETURN QUERY SELECT saved.state, NULL::text, encode(saved.batch_digest, 'hex');
    ELSE
      RETURN QUERY SELECT 'refused', 'already_resolved', NULL::text;
    END IF;
    RETURN;
  END IF;
  domains := uts.lock_organization_authority_domains(org, ARRAY(
    SELECT held.domain FROM uts.web_organization_authority_domains AS held WHERE held.intent_id = intent
  ));
  IF action = 'commit' THEN
    IF policy->>'enforcement' IS DISTINCT FROM saved.enforcement::text OR
      policy->'verified_domains' IS DISTINCT FROM (CASE
        WHEN saved.target_domain IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(saved.target_domain) END)
    THEN
      RETURN QUERY SELECT 'refused', 'effect_mismatch', NULL::text;
      RETURN;
    END IF;
    SELECT sync.outcome INTO sync_outcome FROM uts.sync_sso_organization_rows(
      p_environment, intent, org, policy->>'workos_organization_id',
      ARRAY(SELECT jsonb_array_elements_text(policy->'workos_connection_ids')),
      ARRAY(SELECT jsonb_array_elements_text(policy->'verified_domains')),
      (policy->>'enforcement')::uts.sso_enforcement, policy->>'actor', p_workload,
      saved.predecessor_version + 1
    ) AS sync;
    IF sync_outcome IS NULL OR sync_outcome NOT IN ('applied', 'already_applied') THEN
      RETURN QUERY SELECT 'refused', 'policy_conflict', NULL::text;
      RETURN;
    END IF;
  END IF;
  UPDATE uts.web_organization_authority_holds AS hold SET
    state = CASE action WHEN 'commit' THEN 'committed' ELSE 'aborted' END,
    effect_digest = digest WHERE hold.intent_id = intent
  RETURNING hold.state INTO saved.state;
  DELETE FROM uts.web_organization_authority_domains AS held WHERE held.intent_id = intent;
  RETURN QUERY SELECT saved.state, NULL::text, encode(saved.batch_digest, 'hex');
END
$$;

CREATE OR REPLACE FUNCTION uts.sync_sso_organization(
  p_environment text, p_operation_id uuid, p_org_id uuid, p_workos_organization_id text,
  p_workos_connection_ids text[], p_domains text[], p_enforcement uts.sso_enforcement,
  p_actor text, p_workload text, p_source_version bigint
) RETURNS TABLE (outcome text, error text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  domains text[] := uts.lock_organization_authority_domains(p_org_id, p_domains);
BEGIN
  IF EXISTS (SELECT 1 FROM uts.web_organization_authority_holds AS hold
    WHERE hold.org_id = p_org_id AND hold.state = 'prepared') OR EXISTS (
      SELECT 1 FROM uts.web_organization_authority_domains AS held WHERE held.domain = ANY(domains)
    ) THEN
    RETURN QUERY SELECT 'retry_later', 'domain_conflict';
    RETURN;
  END IF;
  RETURN QUERY SELECT * FROM uts.sync_sso_organization_rows(p_environment, p_operation_id,
    p_org_id, p_workos_organization_id, p_workos_connection_ids, p_domains, p_enforcement,
    p_actor, p_workload, p_source_version);
END
$$;

CREATE FUNCTION uts.assert_unheld_authority_domain(p_email text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  domain_key text := split_part(p_email, '@', 2);
BEGIN
  PERFORM pg_advisory_xact_lock_shared(uts.sso_domain_lock_key(domain_key));
  IF EXISTS (SELECT 1 FROM uts.web_organization_authority_domains AS held WHERE held.domain = domain_key) THEN
    RAISE EXCEPTION 'Web organization authority is being changed' USING ERRCODE = '40001';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION uts.import_account(
  p_environment text, p_workload text, p_app_user_id text, p_primary_email text,
  p_status uts.account_status, p_identities jsonb, p_sso_authority jsonb, p_passkeys jsonb,
  p_rp_id text, p_source_version bigint
) RETURNS TABLE (outcome text, error text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM uts.lock_subject(p_app_user_id);
  PERFORM uts.assert_unheld_authority_domain(p_primary_email);
  IF EXISTS (SELECT 1 FROM uts.authority_holds AS hold WHERE hold.subject = p_app_user_id AND hold.state = 'prepared') THEN
    RAISE EXCEPTION 'Web authority batch is prepared' USING ERRCODE = '40001';
  END IF;
  RETURN QUERY SELECT * FROM uts.import_account_unheld(p_environment, p_workload, p_app_user_id,
    p_primary_email, p_status, p_identities, p_sso_authority, p_passkeys, p_rp_id, p_source_version);
END
$$;

CREATE FUNCTION uts.prepare_fresh_authority_hold(
  p_environment text, p_workload text, p_intent_id uuid, p_subject text,
  p_predecessor_version bigint, p_mutation_digest text, p_effects jsonb
) RETURNS TABLE (outcome text, error text, batch_digest text, applied_count integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  already_prepared boolean;
BEGIN
  PERFORM uts.lock_subject(p_subject);
  SELECT EXISTS (SELECT 1 FROM uts.authority_holds AS hold
    WHERE hold.intent_id = p_intent_id AND hold.subject = p_subject) INTO already_prepared;
  IF NOT already_prepared AND NOT uts.bulk_import_ready(p_environment, false) THEN
    RETURN QUERY SELECT 'refused', 'heartbeat_stale', NULL::text, NULL::integer;
    RETURN;
  END IF;
  BEGIN
    SELECT prepared.outcome, prepared.error, prepared.batch_digest, prepared.applied_count
    INTO STRICT outcome, error, batch_digest, applied_count
    FROM uts.prepare_authority_hold(p_environment, p_workload, p_intent_id,
      p_subject, p_predecessor_version, p_mutation_digest, p_effects) AS prepared;
    IF NOT already_prepared AND outcome = 'prepared' AND NOT uts.bulk_import_ready(p_environment, false) THEN
      RAISE EXCEPTION 'Web readiness expired during subject prepare' USING ERRCODE = 'PBR01';
    END IF;
    RETURN NEXT;
  EXCEPTION WHEN SQLSTATE 'PBR01' THEN
    RETURN QUERY SELECT 'refused', 'heartbeat_stale', NULL::text, NULL::integer;
  END;
END
$$;

GRANT EXECUTE ON FUNCTION uts.organization_authority_hold(text, text, jsonb),
  uts.prepare_fresh_authority_hold(text, text, uuid, text, bigint, text, jsonb) TO uts_app;
