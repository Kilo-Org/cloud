SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Account erasure cascades from `uts.accounts` through ON DELETE CASCADE foreign keys, so these
-- retention and live-row guards fire inside referential-integrity triggers at pg_trigger_depth()
-- >= 1. Keep their direct-delete protection (depth 0), while allowing the cascade to remove the
-- account's dependent rows along with its tombstone and revocation-feed block.
--
-- Acquire the CREATE TRIGGER locks on the live tables with `NOWAIT` inside a savepointed retry
-- loop so the migration never queues ahead of writers that run with a 1-second `lock_timeout`.
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.known_devices, uts.known_networks, uts.notices, uts.sign_ins,
        uts.email_codes, uts.secret_crud_confirmations, uts.bot_runtime_delegations,
        uts.discord_run_stream_tickets
        IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= 60 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint

DROP TRIGGER known_devices_guard_retention ON uts.known_devices;
--> statement-breakpoint
CREATE TRIGGER known_devices_guard_retention
BEFORE DELETE ON uts.known_devices FOR EACH ROW
WHEN (current_user <> 'uts_owner' AND pg_trigger_depth() = 0
  AND OLD.last_seen_at >= now() - interval '90 days')
EXECUTE FUNCTION uts.refuse_early_retention();
--> statement-breakpoint

DROP TRIGGER known_networks_guard_retention ON uts.known_networks;
--> statement-breakpoint
CREATE TRIGGER known_networks_guard_retention
BEFORE DELETE ON uts.known_networks FOR EACH ROW
WHEN (current_user <> 'uts_owner' AND pg_trigger_depth() = 0
  AND OLD.last_seen_at >= now() - interval '90 days')
EXECUTE FUNCTION uts.refuse_early_retention();
--> statement-breakpoint

DROP TRIGGER notices_guard_retention ON uts.notices;
--> statement-breakpoint
CREATE TRIGGER notices_guard_retention
BEFORE DELETE ON uts.notices FOR EACH ROW
WHEN (current_user <> 'uts_owner' AND pg_trigger_depth() = 0 AND (
  OLD.created_at >= now() - interval '400 days'
  OR OLD.delivery NOT IN ('delivered', 'failed')
))
EXECUTE FUNCTION uts.refuse_early_retention();
--> statement-breakpoint

DROP TRIGGER sign_ins_guard_retention ON uts.sign_ins;
--> statement-breakpoint
CREATE TRIGGER sign_ins_guard_retention
BEFORE DELETE ON uts.sign_ins FOR EACH ROW
WHEN (current_user <> 'uts_owner' AND pg_trigger_depth() = 0)
EXECUTE FUNCTION uts.guard_sign_in_retention();
--> statement-breakpoint

DROP TRIGGER email_codes_guard_retention ON uts.email_codes;
--> statement-breakpoint
CREATE TRIGGER email_codes_guard_retention BEFORE DELETE ON uts.email_codes
  FOR EACH ROW WHEN (current_user <> 'uts_owner' AND pg_trigger_depth() = 0)
  EXECUTE FUNCTION uts.guard_provider_sign_in_retention();
--> statement-breakpoint

DROP TRIGGER secret_crud_confirmations_guard_retention ON uts.secret_crud_confirmations;
--> statement-breakpoint
CREATE TRIGGER secret_crud_confirmations_guard_retention BEFORE DELETE ON uts.secret_crud_confirmations
  FOR EACH ROW WHEN (current_user <> 'uts_owner' AND pg_trigger_depth() = 0)
  EXECUTE FUNCTION uts.guard_provider_sign_in_retention();
--> statement-breakpoint

DROP TRIGGER bot_runtime_live_lease_delete_guard ON uts.bot_runtime_delegations;
--> statement-breakpoint
CREATE TRIGGER bot_runtime_live_lease_delete_guard
BEFORE DELETE ON uts.bot_runtime_delegations
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND pg_trigger_depth() = 0
  AND OLD.deadline > now())
EXECUTE FUNCTION uts.deny_live_bot_runtime_delete();
--> statement-breakpoint

DROP TRIGGER discord_stream_ticket_delete_terminal ON uts.discord_run_stream_tickets;
--> statement-breakpoint
CREATE TRIGGER discord_stream_ticket_delete_terminal
BEFORE DELETE ON uts.discord_run_stream_tickets
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND pg_trigger_depth() = 0)
EXECUTE FUNCTION uts.guard_discord_stream_ticket_delete();
