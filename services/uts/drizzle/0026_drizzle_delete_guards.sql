SET LOCAL ROLE uts_owner;
--> statement-breakpoint

ALTER TABLE uts.discord_run_stream_tickets
  ADD COLUMN consumed_at timestamptz,
  ADD COLUMN superseded_at timestamptz,
  ADD CONSTRAINT discord_run_stream_tickets_terminal_shape
    CHECK (num_nonnulls(consumed_at, superseded_at) <= 1);
--> statement-breakpoint
REVOKE INSERT ON uts.discord_run_stream_tickets FROM uts_app;
--> statement-breakpoint
GRANT INSERT (ticket_hash, run_id, expires_at), UPDATE (consumed_at, superseded_at)
  ON uts.discord_run_stream_tickets TO uts_app;
--> statement-breakpoint

CREATE FUNCTION uts.guard_discord_stream_ticket_transition() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.consumed_at IS NOT NULL OR OLD.superseded_at IS NOT NULL
    OR num_nonnulls(NEW.consumed_at, NEW.superseded_at) <> 1
    OR NEW.ticket_hash IS DISTINCT FROM OLD.ticket_hash
    OR NEW.run_id IS DISTINCT FROM OLD.run_id
    OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'a Discord stream ticket can only end once' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_discord_stream_ticket_transition() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER discord_stream_ticket_single_transition
BEFORE UPDATE ON uts.discord_run_stream_tickets
FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_discord_stream_ticket_transition();
--> statement-breakpoint

CREATE FUNCTION uts.guard_discord_stream_ticket_delete() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.consumed_at IS NULL AND OLD.superseded_at IS NULL AND OLD.expires_at > clock_timestamp() THEN
    RAISE EXCEPTION 'a live Discord stream ticket cannot be deleted' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_discord_stream_ticket_delete() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER discord_stream_ticket_delete_terminal
BEFORE DELETE ON uts.discord_run_stream_tickets
FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_discord_stream_ticket_delete();
--> statement-breakpoint

CREATE FUNCTION uts.guard_credential_removal_fence_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT FROM uts.accounts WHERE id = OLD.subject) OR NOT EXISTS (
    SELECT FROM uts.subject_tombstones WHERE subject = OLD.subject AND reason = 'account_deleted'
  ) THEN
    RAISE EXCEPTION 'a credential removal fence requires subject erasure' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_credential_removal_fence_delete() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER credential_removal_fence_delete_erased_subject
BEFORE DELETE ON uts.credential_removal_fences
FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_credential_removal_fence_delete();
--> statement-breakpoint

-- Compatibility readers must not expose tickets already ended by the TypeScript path.
CREATE OR REPLACE FUNCTION uts.read_discord_stream_link(
  p_environment text, p_reference uuid, p_hash bytea, p_run uuid
) RETURNS TABLE ("grantId" uuid, subject text, "organizationId" uuid, purpose text, target text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT live.root_id, live.subject, live.organization_id, 'discord-bot', live.target
  FROM (
    SELECT stream.run_id FROM uts.discord_run_streams AS stream
    WHERE stream.reference = p_reference
    UNION ALL
    SELECT ticket.run_id FROM uts.discord_run_stream_tickets AS ticket
    WHERE ticket.ticket_hash = p_hash AND ticket.run_id = p_run
      AND ticket.consumed_at IS NULL AND ticket.superseded_at IS NULL
      AND ticket.expires_at > clock_timestamp()
  ) AS stream
  CROSS JOIN LATERAL uts.live_discord_stream_run(p_environment, stream.run_id) AS live;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION uts.redeem_discord_stream_ticket(
  p_environment text, p_hash bytea, p_run uuid, p_root uuid
) RETURNS TABLE ("runId" uuid, "kiloSessionId" text, subject text, "organizationId" uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('bot_runtime:' || p_environment || ':' || p_run::text, 0));
  RETURN QUERY
  DELETE FROM uts.discord_run_stream_tickets AS ticket
  USING uts.discord_run_streams AS stream, uts.live_discord_stream_run(p_environment, p_run) AS live
  WHERE ticket.ticket_hash = p_hash AND ticket.run_id = p_run AND stream.run_id = p_run
    AND ticket.consumed_at IS NULL AND ticket.superseded_at IS NULL
    AND ticket.expires_at > clock_timestamp()
    AND live.root_id = p_root AND live.subject = stream.payer_id
    AND live.organization_id IS NOT DISTINCT FROM stream.payer_org
  RETURNING stream.run_id, stream.kilo_session_id, live.subject, live.organization_id;
END;
$$;
