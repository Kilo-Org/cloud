SET LOCAL ROLE uts_owner;
--> statement-breakpoint
GRANT INSERT (account_id, kind, details, audit_event_id) ON uts.notices TO uts_app;
--> statement-breakpoint
GRANT INSERT (kind, subject_id, feed_expires_at) ON uts.revocations TO uts_app;
--> statement-breakpoint
GRANT UPDATE (delivery, claim_id, claimed_at, rounds, delivered_at, failed_at,
  recipient_email, old_email, next_attempt_at) ON uts.notices TO uts_app;
--> statement-breakpoint
GRANT INSERT (notice_id, round, position, channel, outcome, attempted_at)
  ON uts.notice_attempts TO uts_app;
--> statement-breakpoint
CREATE FUNCTION uts.guard_audit_watermark() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  covered bigint;
  has_target boolean;
BEGIN
  IF NEW.last_seq IS NULL OR NEW.last_txid IS NULL OR NEW.last_id IS NULL THEN
    RAISE EXCEPTION 'every argument is required' USING ERRCODE = '22023';
  END IF;
  IF NEW.last_seq - OLD.last_seq NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'a watermark moves by 1 to 500 rows' USING ERRCODE = '22023';
  END IF;
  IF (NEW.last_txid, NEW.last_id) <= (OLD.last_txid, OLD.last_id) THEN
    RAISE EXCEPTION 'a watermark moves only forward' USING ERRCODE = '22023';
  END IF;
  IF NEW.last_txid >= pg_snapshot_xmin(pg_current_snapshot()) THEN
    RAISE EXCEPTION 'the target row is not a final row of the shard' USING ERRCODE = '22023';
  END IF;

  SELECT count(*), bool_or((txid, id) = (NEW.last_txid, NEW.last_id))
  INTO covered, has_target
  FROM (
    SELECT event.txid, event.id FROM uts.audit_events AS event
    WHERE event.shard = OLD.shard
      AND (event.txid, event.id) > (OLD.last_txid, OLD.last_id)
      AND (event.txid, event.id) <= (NEW.last_txid, NEW.last_id)
    ORDER BY event.txid, event.id
    LIMIT 501
  ) AS passed;
  IF covered <> NEW.last_seq - OLD.last_seq OR has_target IS NOT TRUE THEN
    RAISE EXCEPTION 'the move does not match the final rows of the shard' USING ERRCODE = '22023';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER audit_relay_watermarks_guard
BEFORE UPDATE OF last_seq, last_txid, last_id ON uts.audit_relay_watermarks
FOR EACH ROW
WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_audit_watermark();
--> statement-breakpoint
GRANT UPDATE (last_seq, last_txid, last_id) ON uts.audit_relay_watermarks TO uts_app;
