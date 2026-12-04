SET LOCAL ROLE uts_owner;
--> statement-breakpoint

GRANT UPDATE (status, blocked_at) ON uts.accounts TO uts_app;
--> statement-breakpoint
GRANT INSERT (org_id, account_id, role, status, removed_at, event_version),
  UPDATE (role, status, removed_at, event_version, updated_at) ON uts.org_memberships TO uts_app;
--> statement-breakpoint
GRANT UPDATE (flagged_at) ON uts.org_bot_keys TO uts_app;
--> statement-breakpoint
GRANT INSERT (subject, operation, source_version, operation_id) ON uts.subject_tombstones TO uts_app;
--> statement-breakpoint
GRANT SELECT (operation_id, subject, effect_digest), INSERT (operation_id, subject, effect_digest)
  ON uts.absent_membership_receipts TO uts_app;
--> statement-breakpoint
GRANT SELECT (predecessor_version, last_version, saved_status, saved_blocked_at),
  INSERT (intent_id, subject, predecessor_version, last_version, batch_digest, state),
  UPDATE (state, resolved_at, applied_count, saved_status, saved_blocked_at) ON uts.authority_holds TO uts_app;
--> statement-breakpoint
GRANT SELECT (operation_id, intent_id, position, effect_kind, effect_digest, settled_result),
  INSERT (operation_id, intent_id, position, effect_kind, effect_digest),
  UPDATE (settled_result) ON uts.authority_hold_effects TO uts_app;
--> statement-breakpoint

CREATE FUNCTION uts.guard_membership_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.event_version < OLD.event_version THEN
    RAISE EXCEPTION 'membership version cannot move backward' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER org_memberships_guard_version BEFORE UPDATE OF event_version ON uts.org_memberships
  FOR EACH ROW EXECUTE FUNCTION uts.guard_membership_version();
