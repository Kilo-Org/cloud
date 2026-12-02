SET LOCAL ROLE uts_owner;

-- Import consumes its ordinary membership fences. The exact no-subject receipt must still
-- survive, independently of import and of the seven-day general operation replay window.
CREATE TABLE uts.absent_membership_receipts (
  operation_id uuid PRIMARY KEY,
  subject uts.account_id NOT NULL,
  effect_digest uts.sha256 NOT NULL
);
CREATE INDEX absent_membership_receipts_subject_idx ON uts.absent_membership_receipts (subject);

CREATE FUNCTION uts.clear_deleted_absent_membership_receipts() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  DELETE FROM uts.absent_membership_receipts WHERE subject = NEW.subject;
  RETURN NULL;
END
$$;
CREATE TRIGGER subject_tombstones_clear_absent_membership_receipts
AFTER INSERT ON uts.subject_tombstones FOR EACH ROW WHEN (NEW.reason = 'account_deleted')
EXECUTE FUNCTION uts.clear_deleted_absent_membership_receipts();

ALTER FUNCTION uts.sync_org_membership_unheld(text, uuid, text, uuid, uts.org_role, text, text, bigint)
  RENAME TO sync_org_membership_before_absence_receipt;
REVOKE EXECUTE ON FUNCTION uts.sync_org_membership_before_absence_receipt(text, uuid, text, uuid, uts.org_role, text, text, bigint) FROM uts_app;
CREATE FUNCTION uts.sync_org_membership_unheld(
  p_environment text, p_operation_id uuid, p_subject text, p_org_id uuid,
  p_role uts.org_role, p_actor text, p_workload text, p_source_version bigint
) RETURNS TABLE (outcome text, feed_entries jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  digest_value bytea;
BEGIN
  PERFORM uts.require_inputs('uts.sync_org_membership',
    num_nulls(p_environment, p_operation_id, p_subject, p_org_id, p_actor, p_workload, p_source_version) = 0);
  PERFORM uts.lock_subject(p_subject);
  digest_value := sha256(convert_to(jsonb_build_array(p_subject, p_org_id, p_role, p_actor, p_source_version)::text, 'UTF8'));
  SELECT result.outcome, result.feed_entries INTO outcome, feed_entries
  FROM uts.sync_org_membership_before_absence_receipt(p_environment, p_operation_id, p_subject, p_org_id,
    p_role, p_actor, p_workload, p_source_version) AS result;
  IF outcome = 'no_subject' AND NOT EXISTS (
    SELECT 1 FROM uts.subject_tombstones AS tombstone WHERE tombstone.subject = p_subject AND tombstone.reason = 'account_deleted'
  ) THEN
    INSERT INTO uts.absent_membership_receipts (operation_id, subject, effect_digest)
    VALUES (p_operation_id, p_subject, digest_value);
  END IF;
  RETURN NEXT;
END
$$;

CREATE OR REPLACE FUNCTION uts.sync_org_membership(
  p_environment text, p_operation_id uuid, p_subject text, p_org_id uuid,
  p_role uts.org_role, p_actor text, p_workload text, p_source_version bigint
) RETURNS TABLE (outcome text, feed_entries jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  absent uts.absent_membership_receipts%ROWTYPE;
  digest_value bytea;
BEGIN
  PERFORM uts.require_inputs('uts.sync_org_membership',
    num_nulls(p_environment, p_operation_id, p_subject, p_org_id, p_actor, p_workload, p_source_version) = 0);
  PERFORM uts.lock_subject(p_subject);
  SELECT * INTO absent FROM uts.absent_membership_receipts AS receipt WHERE receipt.operation_id = p_operation_id;
  IF FOUND THEN
    digest_value := sha256(convert_to(jsonb_build_array(p_subject, p_org_id, p_role, p_actor, p_source_version)::text, 'UTF8'));
    IF absent.subject <> p_subject OR absent.effect_digest IS DISTINCT FROM digest_value THEN
      RAISE EXCEPTION 'operation id names a different membership event' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY SELECT 'no_subject'::text, '[]'::jsonb;
    RETURN;
  END IF;
  RETURN QUERY SELECT effect.outcome, effect.feed_entries FROM uts.apply_authority_hold_effect(p_environment, p_workload, 'membership',
    jsonb_build_object('operation_id', p_operation_id, 'subject', p_subject, 'app_organization_id', p_org_id,
      'role', p_role, 'actor', p_actor, 'source_version', p_source_version)) AS effect;
END
$$;
