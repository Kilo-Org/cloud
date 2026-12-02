SET LOCAL ROLE uts_owner;

CREATE INDEX sso_connections_active_workos_org_idx ON uts.sso_connections (workos_organization_id)
  WHERE status = 'active';

CREATE FUNCTION uts.web_authority_subject_is_staged(p_subject text) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE staged boolean;
BEGIN
  -- The pending import flow ships separately. Its table, when installed, always takes precedence.
  IF to_regclass('uts.pending_accounts') IS NULL THEN RETURN false; END IF;
  EXECUTE 'SELECT EXISTS (SELECT 1 FROM uts.pending_accounts WHERE app_user_id = $1)'
    INTO STRICT staged USING p_subject;
  RETURN staged;
END
$$;

CREATE FUNCTION uts.web_authority_enrollment_policies(p_domain text, p_orgs uuid[]) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_array(org.id, policy.event_version, connections.workos_org,
    policy.enforcement, connections.ids, domains.ids) ORDER BY org.id), '[]')
  FROM unnest(p_orgs) AS org(id)
  LEFT JOIN uts.org_sso_policies AS policy ON policy.org_id = org.id
  CROSS JOIN LATERAL (
    SELECT count(*) AS size, min(connection.workos_organization_id) AS workos_org,
      count(DISTINCT connection.workos_organization_id) = 1 AND bool_and(connection.workos_organization_id IS NOT NULL) AS unambiguous,
      coalesce(array_agg(connection.workos_connection_id ORDER BY connection.workos_connection_id COLLATE "C"), '{}') AS ids
    FROM (SELECT workos_connection_id, workos_organization_id FROM uts.sso_connections AS connection
      WHERE connection.org_id = org.id AND connection.status = 'active' LIMIT 17) AS connection
  ) AS connections
  CROSS JOIN LATERAL (
    SELECT count(*) AS size, coalesce(array_agg(domain.domain ORDER BY domain.domain COLLATE "C"), '{}') AS ids
    FROM (SELECT domain FROM uts.sso_domains AS domain WHERE domain.org_id = org.id
      AND domain.status = 'verified' LIMIT 101) AS domain
  ) AS domains
  HAVING NOT EXISTS (SELECT 1 FROM uts.web_organization_authority_domains WHERE domain = p_domain)
    AND NOT EXISTS (SELECT 1 FROM uts.web_organization_authority_holds WHERE org_id = ANY(p_orgs) AND state = 'prepared')
    AND NOT EXISTS (SELECT 1 FROM uts.sso_domains WHERE domain = p_domain AND status = 'verified' AND NOT (org_id = ANY(p_orgs)))
    AND coalesce(bool_and((policy.event_version BETWEEN 0 AND 9007199254740991
      AND (connections.size = 0 OR (connections.size <= 16 AND connections.unambiguous))
      AND domains.size <= 100
      AND (policy.enforcement <> 'required' OR (domains.size > 0 AND connections.size > 0))
      AND NOT EXISTS (SELECT 1 FROM uts.sso_connections AS other WHERE other.status = 'active'
        AND other.workos_organization_id = connections.workos_org AND other.org_id <> org.id)
    ) IS TRUE), true)
$$;

-- One primary MVCC snapshot; no row/advisory locks, state changes, or calls to a writer.
-- This is evidence of an exact existing import, NOT evidence of authority for an absent account.
CREATE FUNCTION uts.web_authority_enrollment_checkpoint(p_subject text, p_source_version bigint)
RETURNS TABLE (subject text, source_version bigint, mailbox_domain text, memberships jsonb, policies jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  anchor record;
  roster record;
BEGIN
  IF pg_is_in_recovery() OR p_subject IS NULL OR length(p_subject) NOT BETWEEN 1 AND 255
    OR p_subject ~ '^uts_' OR p_source_version IS NULL OR p_source_version NOT BETWEEN 0 AND 9007199254740991
  THEN RETURN; END IF;

  SELECT account.id, account.credential_import_version, split_part(account.primary_email, '@', 2) AS domain
    INTO anchor
  FROM uts.accounts AS account
  WHERE account.id = p_subject AND account.status = 'active' AND account.imported_at IS NOT NULL
    AND NOT account.credential_recovery_required
    AND account.credential_import_version = p_source_version
    AND account.status_version = p_source_version AND account.email_version = p_source_version;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM uts.subject_tombstones AS tombstone WHERE tombstone.subject = p_subject
      AND (tombstone.reason = 'account_deleted' OR tombstone.source_version >= p_source_version))
    OR EXISTS (SELECT 1 FROM uts.pending_mailbox_moves AS move WHERE move.subject = p_subject)
    OR uts.web_authority_subject_is_staged(p_subject)
    OR EXISTS (SELECT 1 FROM uts.authority_holds AS hold WHERE hold.subject = p_subject AND hold.state IN ('prepared', 'committed'))
    OR EXISTS (SELECT 1 FROM uts.credential_removal_fences AS fence
      WHERE fence.subject = p_subject AND fence.source_version >= p_source_version)
  THEN RETURN; END IF;

  SELECT count(*) AS size, bool_and(member.event_version <= p_source_version) AS covered,
    coalesce(array_agg(member.org_id ORDER BY member.org_id) FILTER (WHERE member.status = 'active'), '{}') AS orgs,
    coalesce(jsonb_agg(jsonb_build_array(member.org_id, member.role) ORDER BY member.org_id)
      FILTER (WHERE member.status = 'active'), '[]') AS evidence
    INTO roster
  FROM (SELECT * FROM uts.org_memberships AS member WHERE member.account_id = p_subject LIMIT 65) AS member;
  IF roster.size > 64 OR roster.covered IS FALSE
    OR uts.web_authority_enrollment_policies(anchor.domain, roster.orgs) IS NULL
    OR EXISTS (SELECT 1 FROM uts.sign_in_methods AS method
      LEFT JOIN uts.sso_connections AS connection ON connection.id = method.sso_connection_id
      WHERE method.account_id = p_subject AND method.provider = 'workos'
        AND (connection.status IS DISTINCT FROM 'active' OR NOT (connection.org_id = ANY(roster.orgs))))
  THEN RETURN; END IF;

  RETURN QUERY SELECT anchor.id::text, anchor.credential_import_version, anchor.domain,
    roster.evidence, uts.web_authority_enrollment_policies(anchor.domain, roster.orgs);
END
$$;

REVOKE ALL ON FUNCTION uts.web_authority_enrollment_checkpoint(text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.web_authority_enrollment_checkpoint(text, bigint) TO uts_app;

CREATE TABLE uts.web_authority_bootstrap_receipts (
  environment text NOT NULL CHECK (environment IN ('production', 'staging')),
  subject uts.account_id NOT NULL,
  epoch uuid NOT NULL,
  source_version bigint NOT NULL CHECK (source_version BETWEEN 0 AND 9007199254740991),
  request_id uuid NOT NULL,
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at = issued_at + interval '15 seconds'),
  membership_digest uts.sha256 NOT NULL,
  policy_digest uts.sha256 NOT NULL,
  receipt_digest uts.sha256 NOT NULL,
  PRIMARY KEY (environment, subject)
);
REVOKE ALL ON TABLE uts.web_authority_bootstrap_receipts FROM PUBLIC, uts_app;
CREATE INDEX web_authority_bootstrap_receipts_expiry_idx
  ON uts.web_authority_bootstrap_receipts (expires_at, environment, subject);
CREATE INDEX web_authority_bootstrap_receipts_subject_idx
  ON uts.web_authority_bootstrap_receipts (subject);

CREATE FUNCTION uts.lock_web_authority_workos_mappings(p_workos_ids text[]) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE workos_id text;
BEGIN
  FOR workos_id IN
    SELECT DISTINCT id COLLATE "C" FROM unnest(p_workos_ids) AS id WHERE id IS NOT NULL ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('uts.workos_authority:' || workos_id, 0));
  END LOOP;
END
$$;

ALTER FUNCTION uts.sync_sso_organization_rows(text, uuid, uuid, text, text[], text[], uts.sso_enforcement, text, text, bigint)
  RENAME TO sync_sso_organization_rows_before_workos_fence;
CREATE FUNCTION uts.sync_sso_organization_rows(
  p_environment text, p_operation_id uuid, p_org_id uuid, p_workos_organization_id text,
  p_workos_connection_ids text[], p_domains text[], p_enforcement uts.sso_enforcement,
  p_actor text, p_workload text, p_source_version bigint
) RETURNS TABLE (outcome text, error text)
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('uts.organization:' || p_org_id::text, 0));
  PERFORM uts.lock_web_authority_workos_mappings(ARRAY(
    SELECT p_workos_organization_id
    UNION
    SELECT connection.workos_organization_id FROM uts.sso_connections AS connection
    WHERE connection.org_id = p_org_id AND connection.status = 'active'
  ));
  RETURN QUERY SELECT * FROM uts.sync_sso_organization_rows_before_workos_fence(p_environment, p_operation_id,
    p_org_id, p_workos_organization_id, p_workos_connection_ids, p_domains, p_enforcement,
    p_actor, p_workload, p_source_version);
END
$$;
REVOKE ALL ON FUNCTION uts.lock_web_authority_workos_mappings(text[]),
  uts.sync_sso_organization_rows(text, uuid, uuid, text, text[], text[], uts.sso_enforcement, text, text, bigint)
FROM PUBLIC, uts_app;

CREATE FUNCTION uts.record_web_authority_bootstrap(
  p_receipt jsonb, p_domain text, p_memberships jsonb, p_policies jsonb
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  target_environment text := p_receipt->>'environment';
  target_subject text := p_receipt->>'subject';
  target_version bigint := (p_receipt->>'sourceVersion')::bigint;
  captured_at timestamptz := to_timestamp((p_receipt->>'issuedAt')::bigint / 1000.0);
  deadline timestamptz := to_timestamp((p_receipt->>'expiresAt')::bigint / 1000.0);
  orgs uuid[];
  org uuid;
  updated bigint;
  exact_policies jsonb;
BEGIN
  PERFORM uts.require_inputs('uts.record_web_authority_bootstrap',
    coalesce(p_receipt->>'kind' = 'web_authority_bootstrap_v1'
      AND target_environment IN ('production', 'staging') AND target_subject !~ '^uts_'
      AND length(target_subject) BETWEEN 1 AND 255 AND p_domain = lower(p_domain)
      AND length(p_domain) BETWEEN 1 AND 253 AND target_version BETWEEN 0 AND 9007199254740991
      AND deadline = captured_at + interval '15 seconds'
      AND jsonb_array_length(p_policies) <= 64 AND jsonb_array_length(p_memberships) <= 64, false));
  IF pg_is_in_recovery() OR captured_at > clock_timestamp() OR deadline <= clock_timestamp() THEN
    RETURN false;
  END IF;

  SELECT ARRAY(SELECT DISTINCT (policy->>0)::uuid FROM jsonb_array_elements(p_policies) AS policy ORDER BY 1)
    INTO orgs;
  IF cardinality(orgs) <> jsonb_array_length(p_policies) OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_memberships) AS member
    WHERE NOT ((member->>0)::uuid = ANY(orgs))
  ) THEN RETURN false; END IF;

  PERFORM uts.lock_subject(target_subject);
  FOREACH org IN ARRAY orgs LOOP
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('uts.organization:' || org::text, 0));
  END LOOP;
  PERFORM pg_advisory_xact_lock_shared(uts.sso_domain_lock_key(p_domain));
  IF EXISTS (SELECT 1 FROM uts.accounts WHERE id = target_subject)
    OR uts.web_authority_subject_is_staged(target_subject)
    OR EXISTS (SELECT 1 FROM uts.pending_mailbox_moves WHERE subject = target_subject)
    OR EXISTS (SELECT 1 FROM uts.subject_tombstones WHERE subject = target_subject
      AND (reason = 'account_deleted' OR source_version >= target_version))
    OR EXISTS (SELECT 1 FROM uts.credential_removal_fences WHERE subject = target_subject AND source_version >= target_version)
    OR EXISTS (SELECT 1 FROM uts.authority_holds WHERE subject = target_subject
      AND (state = 'prepared' OR (state = 'committed' AND last_version >= target_version)))
  THEN RETURN false; END IF;

  -- Match the SSO writer's app-organization, domain, WorkOS mapping lock order.
  PERFORM uts.lock_web_authority_workos_mappings(ARRAY(
    SELECT policy->>2 FROM jsonb_array_elements(p_policies) AS policy
  ));
  exact_policies := uts.web_authority_enrollment_policies(p_domain, orgs);
  IF exact_policies IS NULL OR exact_policies <> p_policies THEN RETURN false; END IF;

  -- Bound outstanding evidence across epoch changes, not just within the caller's epoch.
  PERFORM pg_advisory_xact_lock(hashtextextended('uts.authority_bootstrap:' || target_environment, 0));
  IF deadline <= clock_timestamp() THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM uts.web_authority_bootstrap_receipts WHERE environment = target_environment
    AND subject = target_subject AND expires_at > clock_timestamp()) THEN
    RETURN EXISTS (SELECT 1 FROM uts.web_authority_bootstrap_receipts AS slot
      WHERE slot.environment = target_environment AND slot.subject = target_subject
        AND slot.expires_at > clock_timestamp()
        AND slot.epoch = (p_receipt->>'epoch')::uuid AND slot.source_version = target_version
        AND slot.request_id = (p_receipt->>'requestId')::uuid AND slot.issued_at = captured_at
        AND slot.expires_at = deadline AND slot.receipt_digest = decode(p_receipt->>'receiptDigest', 'hex')
        AND slot.membership_digest = decode(p_receipt->>'membershipDigest', 'hex')
        AND slot.policy_digest = decode(p_receipt->>'policyDigest', 'hex'));
  END IF;
  IF (SELECT count(*) FROM uts.web_authority_bootstrap_receipts WHERE environment = target_environment
    AND expires_at > clock_timestamp()) >= 64 THEN RETURN false; END IF;

  BEGIN
    INSERT INTO uts.web_authority_bootstrap_receipts AS slot (environment, subject, epoch, source_version,
      request_id, issued_at, expires_at, membership_digest, policy_digest, receipt_digest)
    VALUES (target_environment, target_subject, (p_receipt->>'epoch')::uuid, target_version,
      (p_receipt->>'requestId')::uuid, captured_at, deadline, decode(p_receipt->>'membershipDigest', 'hex'),
      decode(p_receipt->>'policyDigest', 'hex'), decode(p_receipt->>'receiptDigest', 'hex'))
    ON CONFLICT (environment, subject) DO UPDATE SET epoch = excluded.epoch,
      source_version = excluded.source_version, request_id = excluded.request_id, issued_at = excluded.issued_at,
      expires_at = excluded.expires_at, membership_digest = excluded.membership_digest,
      policy_digest = excluded.policy_digest, receipt_digest = excluded.receipt_digest
    WHERE slot.expires_at <= clock_timestamp();
    GET DIAGNOSTICS updated = ROW_COUNT;
    IF deadline <= clock_timestamp() THEN
      RAISE EXCEPTION 'Web authority evidence expired during write' USING ERRCODE = 'PBA01';
    END IF;
    RETURN updated = 1;
  EXCEPTION WHEN SQLSTATE 'PBA01' THEN
    RETURN false;
  END;
END
$$;

CREATE FUNCTION uts.clear_deleted_web_authority_bootstrap() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  DELETE FROM uts.web_authority_bootstrap_receipts WHERE subject = NEW.subject;
  RETURN NULL;
END
$$;
CREATE TRIGGER subject_tombstones_clear_web_authority_bootstrap
AFTER INSERT ON uts.subject_tombstones FOR EACH ROW WHEN (NEW.reason = 'account_deleted')
EXECUTE FUNCTION uts.clear_deleted_web_authority_bootstrap();

ALTER FUNCTION uts.maintain_subject_operation_rows() RENAME TO maintain_subject_rows_before_bootstrap;
REVOKE EXECUTE ON FUNCTION uts.maintain_subject_rows_before_bootstrap() FROM uts_app;
CREATE FUNCTION uts.maintain_subject_operation_rows() RETURNS TABLE (kind text, deleted integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN QUERY SELECT * FROM uts.maintain_subject_rows_before_bootstrap();
  DELETE FROM uts.web_authority_bootstrap_receipts AS receipt USING (
    SELECT environment, subject FROM uts.web_authority_bootstrap_receipts
    WHERE expires_at <= statement_timestamp() ORDER BY expires_at, environment, subject
    LIMIT 5000 FOR UPDATE SKIP LOCKED
  ) AS expired
  WHERE receipt.environment = expired.environment AND receipt.subject = expired.subject;
  kind := 'web_authority_bootstrap_receipts';
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION uts.record_web_authority_bootstrap(jsonb, text, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.record_web_authority_bootstrap(jsonb, text, jsonb, jsonb),
  uts.maintain_subject_operation_rows() TO uts_app;
