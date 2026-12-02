SET LOCAL ROLE uts_owner;

-- Separate from 0043 so the exclusive lock on subject_operations is never held
-- while another relation's exclusive lock is held. See the note in 0045.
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
REVOKE ALL ON FUNCTION uts.sync_sso_organization_exact(text, uuid, uuid, text, text[], text[], uts.sso_enforcement, text, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.sync_sso_organization_exact(text, uuid, uuid, text, text[], text[], uts.sso_enforcement, text, text, bigint) TO uts_app;
