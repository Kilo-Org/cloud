SET LOCAL ROLE uts_owner;
--> statement-breakpoint
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
GRANT SELECT, DELETE,
  INSERT (client_id, subject_id, sid, logout_uri),
  UPDATE (status, attempts, next_attempt_at, claimed_at, claim_id, completed_at, last_error)
  ON uts.backchannel_logout_outbox TO uts_app;
--> statement-breakpoint
CREATE FUNCTION uts.guard_backchannel_logout_outbox_delete() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT (
    (OLD.status IN ('sent', 'failed') AND OLD.created_at < now() - interval '7 days')
    OR (OLD.status = 'pending' AND OLD.created_at < now() - interval '24 hours')
  ) THEN
    RAISE EXCEPTION 'backchannel logout outbox row remains within its delivery or retention window'
      USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_backchannel_logout_outbox_delete() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER backchannel_logout_outbox_keep_window BEFORE DELETE ON uts.backchannel_logout_outbox
FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_backchannel_logout_outbox_delete();
