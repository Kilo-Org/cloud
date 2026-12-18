SET LOCAL ROLE uts_owner;
--> statement-breakpoint
ALTER TABLE uts.browser_sessions VALIDATE CONSTRAINT browser_sessions_provider_sid_shape;
--> statement-breakpoint
ALTER TABLE uts.device_sessions VALIDATE CONSTRAINT device_sessions_provider_sid_shape;
--> statement-breakpoint
ALTER TABLE uts.sign_in_pending_signups VALIDATE CONSTRAINT sign_in_pending_signups_provider_sid_shape;
--> statement-breakpoint
GRANT INSERT (provider_issuer, provider_client_id, provider_sid) ON uts.browser_sessions TO uts_app;
--> statement-breakpoint
GRANT INSERT (provider_issuer, provider_client_id, provider_sid) ON uts.device_sessions TO uts_app;
--> statement-breakpoint
GRANT INSERT (provider_issuer, provider_sid) ON uts.sign_in_pending_signups TO uts_app;
--> statement-breakpoint
GRANT SELECT, DELETE, INSERT (issuer, client_id, jti, expires_at, feed_entries)
  ON uts.backchannel_logout_tokens TO uts_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION uts.protect_live_oauth_row() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  can_delete boolean;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'authorization_codes' THEN can_delete := OLD.expires_at < now() - interval '1 hour'
      OR (OLD.status = 'issued' AND EXISTS (SELECT 1 FROM uts.revocations
        WHERE kind = 'subject' AND subject_id = OLD.account_id AND revoked_at = now()));
    WHEN 'third_party_clients' THEN can_delete := OLD.status = 'active'
      AND OLD.cache_expires_at < now() - interval '1 day'
      AND NOT EXISTS (SELECT 1 FROM uts.third_party_consents WHERE client_id = OLD.client_id);
    WHEN 'third_party_refresh_tokens' THEN can_delete := EXISTS (
      SELECT 1 FROM uts.third_party_grant_families WHERE id = OLD.family_id
        AND (status = 'revoked' OR expires_at <= now())
    );
    WHEN 'third_party_rotated_tokens' THEN can_delete := OLD.family_expires_at <= now()
      AND NOT EXISTS (SELECT 1 FROM uts.third_party_grant_families WHERE id = OLD.family_id AND expires_at > now());
    WHEN 'dpop_proofs' THEN can_delete := OLD.expires_at < now();
    WHEN 'backchannel_logout_tokens' THEN can_delete := OLD.expires_at < now();
    ELSE can_delete := false;
  END CASE;
  IF can_delete IS NOT TRUE THEN
    RAISE EXCEPTION 'OAuth row remains live or within its replay window' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER backchannel_logout_tokens_keep_replay_window BEFORE DELETE ON uts.backchannel_logout_tokens
FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.protect_live_oauth_row();
--> statement-breakpoint
-- As in 0110, plus upstream OIDC Back-Channel Logout (src/signin/providers/backchannel-logout-store.ts):
-- an `ai.kilo.uts.backchannel_logout.applied` audit event in the same transaction permits deleting
-- issued first-party native authorization codes for user logout (all of the account's native codes)
-- or session logout (only codes whose browser_session_id was revoked in the same transaction).
CREATE OR REPLACE FUNCTION uts.guard_authorization_code_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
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
