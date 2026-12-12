SET LOCAL ROLE uts_owner;
--> statement-breakpoint
GRANT INSERT (account_id, kind, details, audit_event_id) ON uts.notices TO uts_app;
--> statement-breakpoint
GRANT INSERT (kind, subject_id, revoked_before, feed_expires_at),
  UPDATE (revoked_before, feed_expires_at) ON uts.revocations TO uts_app;
--> statement-breakpoint
GRANT UPDATE (delivery, claim_id, claimed_at, rounds, delivered_at, failed_at,
  recipient_email, old_email, next_attempt_at) ON uts.notices TO uts_app;
--> statement-breakpoint
GRANT INSERT (notice_id, round, position, channel, outcome, attempted_at)
  ON uts.notice_attempts TO uts_app;
--> statement-breakpoint
-- The old owner function already enforces this contract. The app's new direct
-- write must enforce it independently, in the same row lock as the update.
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
--> statement-breakpoint
-- Delivery may clear saved addresses but must never redirect email or reopen
-- a finished notice; abandoned claims can reopen only as a new round.
CREATE FUNCTION uts.guard_notice_transition() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.delivery IN ('delivered', 'failed')
    OR NEW.rounds <> OLD.rounds + (NEW.delivery = 'sending')::integer
    OR (NEW.delivery IN ('pending', 'sending') AND (
      NEW.recipient_email IS DISTINCT FROM OLD.recipient_email
      OR NEW.old_email IS DISTINCT FROM OLD.old_email
    ))
    OR (NEW.delivery = 'sending' AND NOT (
      NEW.claimed_at = now()
      AND NEW.claim_id IS DISTINCT FROM OLD.claim_id
      AND (
        (OLD.delivery = 'pending' AND OLD.next_attempt_at <= now()
          AND OLD.created_at >= now() - interval '24 hours')
        OR (OLD.delivery = 'sending' AND OLD.claimed_at < now() - interval '5 minutes')
      )
    ))
    OR (NEW.delivery = 'pending' AND OLD.delivery <> 'sending')
  THEN
    RAISE EXCEPTION 'invalid notice transition' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER notices_guard_transition
BEFORE UPDATE OF delivery, claim_id, claimed_at, rounds, delivered_at, failed_at,
  recipient_email, old_email, next_attempt_at ON uts.notices
FOR EACH ROW
WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_notice_transition();
--> statement-breakpoint
CREATE FUNCTION uts.refuse_early_retention() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'row is not eligible for retention' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint
CREATE TRIGGER known_devices_guard_retention
BEFORE DELETE ON uts.known_devices FOR EACH ROW
WHEN (current_user <> 'uts_owner' AND OLD.last_seen_at >= now() - interval '90 days')
EXECUTE FUNCTION uts.refuse_early_retention();
--> statement-breakpoint
CREATE TRIGGER known_networks_guard_retention
BEFORE DELETE ON uts.known_networks FOR EACH ROW
WHEN (current_user <> 'uts_owner' AND OLD.last_seen_at >= now() - interval '90 days')
EXECUTE FUNCTION uts.refuse_early_retention();
--> statement-breakpoint
CREATE TRIGGER notices_guard_retention
BEFORE DELETE ON uts.notices FOR EACH ROW
WHEN (current_user <> 'uts_owner' AND (
  OLD.created_at >= now() - interval '400 days'
  OR OLD.delivery NOT IN ('delivered', 'failed')
))
EXECUTE FUNCTION uts.refuse_early_retention();
--> statement-breakpoint
CREATE TRIGGER revocations_guard_retention
BEFORE DELETE ON uts.revocations FOR EACH ROW
WHEN (current_user <> 'uts_owner' AND OLD.feed_expires_at >= now())
EXECUTE FUNCTION uts.refuse_early_retention();
--> statement-breakpoint
GRANT DELETE ON uts.revocations TO uts_app;
--> statement-breakpoint
GRANT DELETE ON uts.known_devices, uts.known_networks, uts.notices TO uts_app;
--> statement-breakpoint
GRANT INSERT (account_id, device_key, first_seen_at, last_seen_at),
  UPDATE (first_seen_at, last_seen_at) ON uts.known_devices TO uts_app;
--> statement-breakpoint
GRANT INSERT (account_id, network_key, first_seen_at, last_seen_at),
  UPDATE (first_seen_at, last_seen_at) ON uts.known_networks TO uts_app;
--> statement-breakpoint
CREATE FUNCTION uts.guard_known_sign_in_clock() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  first_seen timestamptz := now();
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.last_seen_at >= now() - interval '90 days' THEN
    first_seen := OLD.first_seen_at;
  END IF;
  IF NEW.first_seen_at IS DISTINCT FROM first_seen OR NEW.last_seen_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'invalid known sign-in clock' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER known_devices_guard_clock
BEFORE INSERT OR UPDATE ON uts.known_devices FOR EACH ROW
WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_known_sign_in_clock();
--> statement-breakpoint
CREATE TRIGGER known_networks_guard_clock
BEFORE INSERT OR UPDATE ON uts.known_networks FOR EACH ROW
WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_known_sign_in_clock();
--> statement-breakpoint
GRANT INSERT (account_id, session_kind, browser_session_id, device_session_id, amr,
  device_label, platform, client_ip, asn, country, city, new_device, new_network, notice_id),
  DELETE ON uts.sign_ins TO uts_app;
--> statement-breakpoint
CREATE FUNCTION uts.guard_sign_in_retention() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.sign_ins AS newer
    WHERE newer.account_id = OLD.account_id
      AND (newer.signed_in_at, newer.id) > (OLD.signed_in_at, OLD.id)
    ORDER BY newer.signed_in_at DESC, newer.id DESC
    OFFSET 49 LIMIT 1
  ) THEN
    RAISE EXCEPTION 'cannot delete a current sign-in record' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END
$$;
--> statement-breakpoint
CREATE TRIGGER sign_ins_guard_retention
BEFORE DELETE ON uts.sign_ins FOR EACH ROW
WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_sign_in_retention();
--> statement-breakpoint
CREATE FUNCTION uts.guard_revocation_progress() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.kind = 'unblocked_account' AND NOT EXISTS (
    SELECT 1 FROM uts.accounts
    WHERE id = NEW.subject_id AND status = 'active'
    FOR SHARE NOWAIT
  ) THEN
    RAISE EXCEPTION 'cannot publish an unblock for an inactive account' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND (
    NEW.revoked_before < OLD.revoked_before OR (
      NEW.feed_expires_at < OLD.feed_expires_at AND NOT (
        NEW.kind = 'blocked_account'
        AND NEW.feed_expires_at = now() + interval '10 minutes'
        AND EXISTS (
          SELECT 1 FROM uts.revocations AS unblock
          WHERE unblock.kind = 'unblocked_account' AND unblock.subject_id = OLD.subject_id
            AND unblock.revoked_at = now() AND unblock.feed_expires_at > NEW.feed_expires_at
        )
      )
    )
  ) THEN
    RAISE EXCEPTION 'revocation cutoff and expiry must not regress' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER revocations_validate_progress
BEFORE INSERT OR UPDATE ON uts.revocations FOR EACH ROW
WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_revocation_progress();
