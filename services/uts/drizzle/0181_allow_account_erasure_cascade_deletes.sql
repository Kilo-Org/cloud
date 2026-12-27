SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Account erasure cascades from `uts.accounts` through ON DELETE CASCADE foreign keys, so these
-- retention and live-row guards fire inside referential-integrity triggers at pg_trigger_depth()
-- >= 1. Keep their direct-delete protection (depth 0), while allowing the cascade to remove the
-- account's dependent rows along with its tombstone and revocation-feed block.
--
-- Acquire the DROP/CREATE TRIGGER locks on the live tables with `NOWAIT` inside a savepointed
-- retry loop so the migration never queues ahead of writers that run with a 1-second
-- `lock_timeout`. `DROP TRIGGER` needs ACCESS EXCLUSIVE, as migrations 0178 and 0180 do.
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.known_devices, uts.known_networks, uts.notices, uts.sign_ins,
        uts.email_codes, uts.secret_crud_confirmations, uts.bot_runtime_delegations,
        uts.discord_run_stream_tickets, uts.sign_in_flows, uts.third_party_refresh_tokens,
        uts.workspace_sidebar_grants, uts.worktree_runtime_grants
        IN ACCESS EXCLUSIVE MODE NOWAIT;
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

-- The deferred authorization-code guard runs at commit with pg_trigger_depth() = 0, so it cannot
-- use the depth test. Accept rows whose account is already gone, as the authority credential
-- guard does for sign-in methods and passkeys; direct deletes still require the account and its
-- replay-window evidence.
CREATE OR REPLACE FUNCTION uts.guard_authorization_code_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM uts.accounts WHERE id = OLD.account_id) THEN
    RETURN NULL;
  END IF;
  IF OLD.expires_at < now() - interval '1 hour' OR (OLD.status = 'issued' AND (
    EXISTS (SELECT 1 FROM uts.revocations
      WHERE kind = 'subject' AND subject_id = OLD.account_id AND revoked_at = now())
    OR EXISTS (
      SELECT 1 FROM uts.subject_operations AS receipt
      JOIN uts.accounts AS account ON account.id = receipt.target AND account.email_version = receipt.source_version
      JOIN uts.audit_events AS audit ON audit.account_id = receipt.target AND audit.created_at = now()
        AND audit.txid = pg_current_xact_id() AND audit.event_type = 'ai.kilo.uts.primary_email.sessions_revoked'
        AND audit.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
      WHERE receipt.target = OLD.account_id AND receipt.operation = 'email_sync' AND receipt.created_at = now()
        AND (
          OLD.amr && ARRAY['email_link', 'email_code']::uts.auth_method[]
          OR (
            (audit.event -> 'data' -> 'attributes' ? 'removedNonSsoAuthorizationCodes')
            AND (audit.event #>> '{data,attributes,removedNonSsoAuthorizationCodes}') ~ '^[1-9][0-9]*$'
          )
        )
        AND (EXISTS (SELECT 1 FROM uts.audit_events AS mailbox
          WHERE mailbox.account_id = receipt.target AND mailbox.created_at = now() AND mailbox.txid = pg_current_xact_id()
            AND mailbox.event_type = 'ai.kilo.uts.primary_email.synced'
            AND mailbox.event #>> '{data,attributes,operationId}' = receipt.operation_id::text)
          OR (EXISTS (SELECT 1 FROM uts.pending_mailbox_moves AS pending WHERE pending.subject = account.id
            AND pending.primary_email = account.primary_email AND pending.source_version = receipt.source_version)
            AND (EXISTS (SELECT 1 FROM uts.unconfirmed_mailbox_receipts AS mailbox
              WHERE mailbox.operation_id = receipt.operation_id AND mailbox.subject = receipt.target)
              OR EXISTS (SELECT 1 FROM uts.authority_hold_effects AS effect JOIN uts.authority_holds AS hold USING (intent_id)
                WHERE effect.operation_id = receipt.operation_id AND effect.effect_kind = 'email'
                  AND effect.settled_result IS NOT NULL AND hold.subject = receipt.target))))
    )
  )) OR (OLD.status = 'issued' AND OLD.client_kind = 'first_party' AND OLD.client_id <> 'kilo-web' AND (
    EXISTS (
      SELECT 1 FROM uts.subject_operations AS receipt
      JOIN uts.audit_events AS audit ON audit.account_id = receipt.target AND audit.created_at = now()
        AND audit.txid = pg_current_xact_id() AND audit.event_type = 'ai.kilo.uts.device_sessions.ended'
        AND audit.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
        AND audit.event #>> '{data,attributes,reason}' IN ('apple_consent_revoked', 'ssf_signal')
      WHERE receipt.target = OLD.account_id AND receipt.operation = 'end_device_sessions' AND receipt.created_at = now()
    )
    OR EXISTS (
      SELECT 1 FROM uts.audit_events AS audit
      WHERE audit.account_id = OLD.account_id AND audit.created_at = now()
        AND audit.txid = pg_current_xact_id()
        AND audit.event_type = 'ai.kilo.uts.backchannel_logout.applied'
        AND (
          audit.event #>> '{data,attributes,scope}' = 'user'
          OR (
            audit.event #>> '{data,attributes,scope}' = 'session'
            AND OLD.browser_session_id IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM uts.browser_sessions AS bs
              WHERE bs.id = OLD.browser_session_id
                AND bs.account_id = OLD.account_id
                AND bs.status = 'revoked'
                AND bs.revoked_at = now()
                AND bs.revoke_reason = 'session_ended'
            )
          )
        )
    )
  )) THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'OAuth row remains live or within its replay window' USING ERRCODE = '23514';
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
--> statement-breakpoint

DROP TRIGGER sign_in_flows_guard_retention ON uts.sign_in_flows;
--> statement-breakpoint
CREATE TRIGGER sign_in_flows_guard_retention
BEFORE DELETE ON uts.sign_in_flows
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND pg_trigger_depth() = 0)
EXECUTE FUNCTION uts.guard_provider_sign_in_retention();
--> statement-breakpoint

DROP TRIGGER third_party_refresh_tokens_keep_active ON uts.third_party_refresh_tokens;
--> statement-breakpoint
CREATE TRIGGER third_party_refresh_tokens_keep_active
BEFORE DELETE ON uts.third_party_refresh_tokens
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND pg_trigger_depth() = 0)
EXECUTE FUNCTION uts.protect_live_oauth_row();
--> statement-breakpoint

DROP TRIGGER worktree_runtime_grant_live_delete_guard ON uts.worktree_runtime_grants;
--> statement-breakpoint
CREATE TRIGGER worktree_runtime_grant_live_delete_guard
BEFORE DELETE ON uts.worktree_runtime_grants
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND pg_trigger_depth() = 0
  AND OLD.deadline > now())
EXECUTE FUNCTION uts.deny_live_workspace_grant_delete();
--> statement-breakpoint

DROP TRIGGER workspace_sidebar_grant_live_delete_guard ON uts.workspace_sidebar_grants;
--> statement-breakpoint
CREATE TRIGGER workspace_sidebar_grant_live_delete_guard
BEFORE DELETE ON uts.workspace_sidebar_grants
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND pg_trigger_depth() = 0)
EXECUTE FUNCTION uts.guard_workspace_sidebar_grant_delete();
