SET LOCAL ROLE uts_owner;

CREATE TABLE uts.web_organization_authority_holds (
  intent_id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  predecessor_version bigint NOT NULL CHECK (predecessor_version BETWEEN 0 AND 9007199254740990),
  operation_id uuid NOT NULL UNIQUE,
  effect jsonb,
  batch_digest uts.sha256 NOT NULL,
  state text NOT NULL CHECK (state IN ('prepared', 'committed', 'aborted')),
  CHECK ((state = 'prepared') = (effect IS NOT NULL))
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
  effect jsonb := p_request->'effect';
  domains text[];
  effect_domains text[];
  effect_connections text[];
  reserved_operation_id uuid;
  planned_enforcement uts.sso_enforcement;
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
      AND jsonb_typeof(p_request->'domains') = 'array' AND jsonb_array_length(p_request->'domains') <= 100
      AND jsonb_typeof(effect) = 'object' AND nullif(effect->>'actor', '') IS NOT NULL
      AND CASE effect->>'kind'
        WHEN 'bootstrap' THEN effect - ARRAY['kind', 'actor'] = '{}'::jsonb
        WHEN 'sync' THEN effect->>'enforcement' IN ('off', 'optional', 'required')
          AND nullif(effect->>'workos_organization_id', '') IS NOT NULL
          AND jsonb_typeof(effect->'workos_connection_ids') = 'array'
          AND jsonb_array_length(effect->'workos_connection_ids') <= 16
          AND jsonb_typeof(effect->'verified_domains') = 'array'
          AND jsonb_array_length(effect->'verified_domains') <= 100
        ELSE false END);
    domains := ARRAY(SELECT jsonb_array_elements_text(p_request->'domains'));
    IF effect->>'kind' = 'sync' AND NOT ARRAY(SELECT jsonb_array_elements_text(effect->'verified_domains')) <@ domains THEN
      RETURN QUERY SELECT 'refused', 'effect_mismatch', NULL::text;
      RETURN;
    END IF;
    digest := sha256(convert_to(p_request::text, 'UTF8'));
    IF saved.intent_id IS NOT NULL THEN
      IF saved.org_id = org AND saved.batch_digest = digest THEN
        RETURN QUERY SELECT saved.state, NULL::text, encode(digest, 'hex');
      ELSE
        RETURN QUERY SELECT 'refused', 'intent_conflict', NULL::text;
      END IF;
      RETURN;
    END IF;
    domains := uts.lock_organization_authority_domains(org, domains);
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
    -- A reservation on a domain another organization still verifies would block that
    -- organization's release sync, and the commit would refuse the same domain, so neither
    -- could settle. Refuse before reserving; the caller retries after the release lands.
    ELSIF EXISTS (SELECT 1 FROM uts.sso_domains AS live
      WHERE live.domain = ANY(domains) AND live.org_id <> org AND live.status = 'verified') THEN
      RETURN QUERY SELECT 'refused', 'domain_conflict', NULL::text;
    ELSIF effect->>'kind' = 'bootstrap' AND (
      EXISTS (SELECT 1 FROM uts.sso_domains WHERE org_id = org) OR
      EXISTS (SELECT 1 FROM uts.sso_connections WHERE org_id = org AND status = 'active')
    ) THEN
      RETURN QUERY SELECT 'refused', 'policy_conflict', NULL::text;
    ELSE
      BEGIN
        reserved_operation_id := gen_random_uuid();
        IF EXISTS (SELECT 1 FROM uts.subject_operations AS receipt WHERE receipt.operation_id = reserved_operation_id) THEN
          RETURN QUERY SELECT 'refused', 'intent_conflict', NULL::text;
          RETURN;
        END IF;
        INSERT INTO uts.web_organization_authority_holds
          (intent_id, org_id, predecessor_version, operation_id, effect, batch_digest, state)
        VALUES (intent, org, prior, reserved_operation_id, effect, digest, 'prepared');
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
  IF saved.state <> 'prepared' THEN
    IF (action = 'abort' AND saved.state = 'aborted') OR
      (action = 'commit' AND saved.state = 'committed') THEN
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
    effect := saved.effect;
    IF EXISTS (SELECT 1 FROM uts.subject_operations AS receipt WHERE receipt.operation_id = saved.operation_id) THEN
      RETURN QUERY SELECT 'refused', 'intent_conflict', NULL::text;
      RETURN;
    END IF;
    IF effect->>'kind' = 'bootstrap' THEN
      IF EXISTS (SELECT 1 FROM uts.sso_domains WHERE org_id = org) OR
        EXISTS (SELECT 1 FROM uts.sso_connections WHERE org_id = org AND status = 'active') THEN
        RETURN QUERY SELECT 'refused', 'policy_conflict', NULL::text;
        RETURN;
      END IF;
      planned_enforcement := 'optional';
      effect_domains := ARRAY[]::text[];
      effect_connections := ARRAY[]::text[];
      INSERT INTO uts.org_sso_policies AS live (org_id, enforcement, event_version)
      VALUES (org, 'optional', saved.predecessor_version + 1)
      ON CONFLICT (org_id) DO UPDATE SET enforcement = EXCLUDED.enforcement,
        event_version = EXCLUDED.event_version, updated_at = now()
      WHERE live.event_version <= saved.predecessor_version;
      PERFORM uts.record_operation(saved.operation_id, 'sso_organization_sync', org::text,
        saved.predecessor_version + 1, '[]');
    ELSE
      planned_enforcement := (effect->>'enforcement')::uts.sso_enforcement;
      effect_domains := ARRAY(SELECT jsonb_array_elements_text(effect->'verified_domains'));
      effect_connections := ARRAY(SELECT jsonb_array_elements_text(effect->'workos_connection_ids'));
      SELECT sync.outcome INTO sync_outcome FROM uts.sync_sso_organization_rows(
        p_environment, saved.operation_id, org, effect->>'workos_organization_id',
        effect_connections, effect_domains, planned_enforcement, effect->>'actor', p_workload,
        saved.predecessor_version + 1
      ) AS sync;
      IF sync_outcome IS DISTINCT FROM 'applied' THEN
        RETURN QUERY SELECT 'refused', 'policy_conflict', NULL::text;
        RETURN;
      END IF;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM uts.org_sso_policies AS live WHERE live.org_id = org
      AND live.event_version = saved.predecessor_version + 1 AND live.enforcement = planned_enforcement)
      OR ARRAY(SELECT domain FROM uts.sso_domains WHERE org_id = org AND status = 'verified' ORDER BY domain)
        <> ARRAY(SELECT domain FROM unnest(effect_domains) AS domain ORDER BY domain)
      OR ARRAY(SELECT workos_connection_id FROM uts.sso_connections WHERE org_id = org AND status = 'active'
        AND workos_organization_id = effect->>'workos_organization_id' ORDER BY workos_connection_id)
        <> ARRAY(SELECT connection FROM unnest(effect_connections) AS connection ORDER BY connection)
      OR EXISTS (SELECT 1 FROM uts.sso_connections WHERE org_id = org AND status = 'active'
        AND workos_organization_id IS DISTINCT FROM effect->>'workos_organization_id') THEN
      RAISE EXCEPTION 'The prepared organization policy did not settle exactly' USING ERRCODE = '40001';
    END IF;
  END IF;
  UPDATE uts.web_organization_authority_holds AS hold SET
    state = CASE action WHEN 'commit' THEN 'committed' ELSE 'aborted' END,
    effect = NULL WHERE hold.intent_id = intent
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

-- An enclosing importer can already hold the domain lock. Never wait in reverse
-- order for a prepare that owns the organization and is waiting on that domain.
CREATE FUNCTION uts.organization_authority_unheld(p_org uuid) RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_org IS NULL THEN RETURN true; END IF;
  IF NOT pg_try_advisory_xact_lock_shared(hashtextextended('uts.organization:' || p_org::text, 0)) THEN
    RETURN false;
  END IF;
  RETURN NOT EXISTS (SELECT 1 FROM uts.web_organization_authority_holds AS hold
    WHERE hold.org_id = p_org AND hold.state = 'prepared');
END
$$;

CREATE FUNCTION uts.fence_workos_callback_during_organization_hold() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  organization_id uuid;
BEGIN
  SELECT org_id INTO organization_id FROM uts.sso_connections
    WHERE id = NEW.sso_connection_id FOR SHARE;
  IF NOT uts.organization_authority_unheld(organization_id) THEN
    RAISE EXCEPTION 'Web organization authority is being changed' USING ERRCODE = '40001';
  END IF;
  RETURN NEW;
END
$$;

-- Pin the organization before the callback checks the connection and profile domain.
-- A WorkOS link stores no verified email, so checking only the final method insert is too late.
CREATE TRIGGER sign_in_flows_fence_workos_organization_hold
BEFORE UPDATE OF status ON uts.sign_in_flows FOR EACH ROW
WHEN (OLD.status = 'issued' AND NEW.status = 'consumed' AND NEW.provider = 'workos')
EXECUTE FUNCTION uts.fence_workos_callback_during_organization_hold();

CREATE OR REPLACE FUNCTION uts.guided_sso_connection(
  p_app_org uuid, p_workos_org text, p_domain text
) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_app_org IS NULL OR NOT uts.organization_authority_unheld(p_app_org) THEN RETURN NULL; END IF;
  RETURN (
    SELECT CASE WHEN count(*) = 1 THEN min(connection.workos_connection_id)
      FILTER (WHERE connection.workos_organization_id = p_workos_org) END
    FROM uts.sso_connections AS connection
    JOIN uts.org_sso_policies AS policy ON policy.org_id = connection.org_id
    WHERE connection.org_id = p_app_org AND connection.status = 'active'
      AND policy.enforcement IN ('required', 'optional')
      AND EXISTS (
        SELECT 1 FROM uts.sso_domains AS domain
        WHERE domain.org_id = connection.org_id AND domain.status = 'verified'
          AND (p_domain IS NULL OR domain.domain = p_domain)
      )
  );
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
  IF NOT uts.organization_authority_unheld((p_sso_authority->>'app_organization_id')::uuid) THEN
    RAISE EXCEPTION 'Web organization authority is being changed' USING ERRCODE = '40001';
  END IF;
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
