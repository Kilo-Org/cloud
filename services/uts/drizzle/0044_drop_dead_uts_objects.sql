-- Dead-object cleanup after the Drizzle cutover. Nothing calls the guided sign-in and import
-- tables or their routines, the app-account event outbox, or six read-replica views; the
-- credential lifecycle trigger also refused the display-only `last_used_at` touch on a kept or
-- flagged bot key. The Drizzle migration gate fails on any object this list misses.
SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- A bot key stays usable while it is flagged or kept, so its lookup's background touch must be
-- allowed on every live status, not only `active`. Every other changed column still needs the
-- evidence the trigger checks.
CREATE OR REPLACE FUNCTION uts.check_credential_lifecycle_evidence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  credential_kind text := CASE TG_TABLE_NAME WHEN 'personal_access_tokens' THEN 'pat' ELSE 'bot_key' END;
  id_field text := CASE credential_kind WHEN 'pat' THEN 'patId' ELSE 'botKeyId' END;
  verb text;
  stored_event record;
BEGIN
  IF TG_OP = 'UPDATE'
    AND TG_TABLE_NAME IN ('personal_access_tokens', 'org_bot_keys')
    AND OLD.status = NEW.status
    AND OLD.status::text IN ('active', 'kept', 'flagged')
    AND NEW.last_used_at IS NOT NULL
    AND isfinite(NEW.last_used_at)
    AND NEW.last_used_at >= OLD.created_at
    AND (OLD.last_used_at IS NULL OR NEW.last_used_at > OLD.last_used_at)
    AND NEW.last_used_at <= now()
    AND (to_jsonb(NEW) - 'last_used_at') = (to_jsonb(OLD) - 'last_used_at') THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'INSERT' THEN
    verb := 'created';
  ELSIF OLD.status <> 'revoked' AND NEW.status = 'revoked' AND NEW.revoked_at = now() THEN
    verb := 'revoked';
  ELSIF credential_kind = 'bot_key' THEN
    IF OLD.status = 'active' AND NEW.status = 'flagged' AND NEW.flagged_at = now() THEN
      verb := 'flagged';
    ELSIF OLD.status = 'flagged' AND NEW.status = 'kept' AND NEW.kept_at = now() THEN
      verb := 'kept';
    END IF;
  END IF;

  IF verb IS NULL THEN
    RAISE EXCEPTION 'invalid credential lifecycle change' USING ERRCODE = '23514';
  END IF;

  SELECT event.event_id, event.account_id INTO stored_event FROM uts.audit_events AS event
  WHERE event.created_at = now() AND event.txid = pg_current_xact_id()
    AND event.shard = ANY (ARRAY[0,1,2,3,4,5,6,7]::smallint[])
    AND ((event.event_type = 'ai.kilo.uts.' || credential_kind || '.' || verb
      AND event.event #>> ARRAY['data', 'attributes', id_field] = NEW.id::text)
      OR (credential_kind = 'pat' AND verb = 'revoked' AND event.account_id = (to_jsonb(NEW) ->> 'account_id')
        AND event.event_type IN ('ai.kilo.uts.subject.revoked', 'ai.kilo.uts.api_credentials.revoked')))
    AND (verb <> 'kept' OR event.account_id = (to_jsonb(NEW) ->> 'kept_by'))
    AND event.event #>> '{data,outcome}' = 'success';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'credential lifecycle change needs an audit event' USING ERRCODE = '23514';
  END IF;

  IF verb = 'created' AND NOT EXISTS (
    SELECT 1 FROM uts.notices AS notice
    WHERE notice.audit_event_id = stored_event.event_id AND notice.kind = 'credential_created'
      AND notice.account_id = stored_event.account_id AND notice.created_at = now()
      AND notice.details ->> id_field = NEW.id::text
  ) THEN
    RAISE EXCEPTION 'credential creation needs a notice' USING ERRCODE = '23514';
  END IF;
  IF verb = 'revoked' AND NOT EXISTS (
    SELECT 1 FROM uts.revocations AS entry
    WHERE entry.kind = credential_kind::uts.revocation_kind AND entry.subject_id = NEW.id::text
      AND entry.feed_expires_at >= NEW.revoked_at + interval '15 minutes'
  ) THEN
    RAISE EXCEPTION 'credential revocation needs a feed entry' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint

-- The app-account event outbox: the app reads its own user rows, so nothing consumes this.
DROP TRIGGER accounts_user_created ON uts.accounts;
--> statement-breakpoint
DROP FUNCTION uts.write_user_created_event();
--> statement-breakpoint
DROP TRIGGER app_account_event_ack_batch ON uts.app_account_events;
--> statement-breakpoint
DROP FUNCTION uts.guard_app_account_event_ack_batch();
--> statement-breakpoint
DROP TABLE uts.app_account_events;
--> statement-breakpoint

-- The guided sign-in and import flow is gone; its two triggers still fire on live tables.
DROP TRIGGER clear_guided_import_mailbox_proof_on_account_email_change ON uts.accounts;
--> statement-breakpoint
DROP TRIGGER clear_guided_import_mailbox_proof_on_pending_move ON uts.pending_mailbox_moves;
--> statement-breakpoint
DROP FUNCTION uts.clear_guided_import_mailbox_proof();
--> statement-breakpoint

-- Dropping each table removes its indexes, triggers and row-level security policies. The
-- continuation resume policy reads the resume grants, and the grants carry the foreign key to the
-- continuations, so the policy and the grants go before the continuations.
DROP POLICY continuation_resume ON uts.guided_signin_continuations;
--> statement-breakpoint
DROP TABLE uts.guided_resume_grants;
--> statement-breakpoint
DROP TABLE uts.guided_signin_continuations;
--> statement-breakpoint
DROP TABLE uts.guided_provider_attempts;
--> statement-breakpoint
DROP TABLE uts.guided_mailbox_import_proofs;
--> statement-breakpoint

DROP FUNCTION uts.begin_bound_guided_provider_attempt(
  text, uuid, uts.sign_in_provider, text, bytea, timestamp with time zone, uuid, text, uuid,
  uts.account_id, uuid, text
);
--> statement-breakpoint
DROP FUNCTION uts.begin_guided_provider_attempt(
  text, uuid, uts.sign_in_provider, text, bytea, timestamp with time zone, uuid, text, uuid
);
--> statement-breakpoint
DROP FUNCTION uts.claim_guided_provider_attempt(text, uuid, bytea);
--> statement-breakpoint
DROP FUNCTION uts.guard_guided_attempt_callback_progress();
--> statement-breakpoint
DROP FUNCTION uts.guard_guided_resume_hash();
--> statement-breakpoint
DROP FUNCTION uts.guided_sso_connection(uuid, text, text);
--> statement-breakpoint
DROP FUNCTION uts.launch_guided_provider_attempt(text, bytea, bytea, bytea, uuid, bytea);
--> statement-breakpoint
DROP FUNCTION uts.prepare_guided_signin_resume(text, uuid, uuid, text, bytea, text);
--> statement-breakpoint
DROP FUNCTION uts.read_guided_signin_return(text, uuid);
--> statement-breakpoint
DROP FUNCTION uts.save_guided_signin_continuation(text, uuid, bytea, text);
--> statement-breakpoint
DROP FUNCTION uts.settle_guided_provider_callback(
  text, uuid, text, text, text, text, text, bytea
);
--> statement-breakpoint
DROP FUNCTION uts.take_guided_provider_callback(text, uts.sign_in_provider, text, bytea, bytea);
--> statement-breakpoint
DROP FUNCTION uts.take_guided_signin_continuation(text, uuid, uuid, bytea, bytea);
--> statement-breakpoint

-- The replica reads no organization or SSO authority: those views duplicated tables the app
-- already owns, and no reader query names them.
DROP VIEW uts_read.org_memberships;
--> statement-breakpoint
DROP VIEW uts_read.sso_connections;
--> statement-breakpoint
DROP VIEW uts_read.sso_domains;
--> statement-breakpoint
DROP VIEW uts_read.org_sso_policies;
--> statement-breakpoint
DROP VIEW uts_read.third_party_grants;
--> statement-breakpoint
DROP VIEW uts_read.org_bot_keys;
--> statement-breakpoint
-- The audit writer is a client helper now; no live routine calls this SQL function.
DROP FUNCTION uts.write_audit_event(text, text, integer, integer, text, text, text, jsonb);

