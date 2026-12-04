SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- These selectors still back the legacy writers during the rollback window.
REVOKE EXECUTE ON FUNCTION uts.live_feed_entries(uts.revocation_kind, text),
  uts.selected_org_mcp_grant_is_current(text, uuid, text, uuid, text) FROM uts_app;
--> statement-breakpoint
DROP FUNCTION uts.lock_credential_account(text, boolean),
  uts.lock_credential_member(uuid, text, boolean, boolean, boolean),
  uts.lock_session_ingest_mint_parent(uuid),
  uts.lock_session_ingest_mint_membership(uuid),
  uts.ensurable_bot_tombstoned(text);
--> statement-breakpoint

-- Locking SELECT requires UPDATE permission on at least one column.
GRANT UPDATE (id) ON uts.session_ingest_runtime_parents TO uts_app;
--> statement-breakpoint
CREATE TRIGGER session_ingest_runtime_parent_id_read_only
BEFORE UPDATE OF id ON uts.session_ingest_runtime_parents
FOR EACH ROW EXECUTE FUNCTION uts.deny_runtime_lock_column_update();
--> statement-breakpoint

DROP TRIGGER personal_access_tokens_require_effects ON uts.personal_access_tokens;
--> statement-breakpoint
DROP TRIGGER org_bot_keys_require_effects ON uts.org_bot_keys;
--> statement-breakpoint
DROP FUNCTION uts.require_credential_effects();
--> statement-breakpoint

-- Credential state must have matching evidence in the database; authorization belongs to the writer.
CREATE FUNCTION uts.check_credential_lifecycle_evidence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  credential_kind text := CASE TG_TABLE_NAME WHEN 'personal_access_tokens' THEN 'pat' ELSE 'bot_key' END;
  id_field text := CASE credential_kind WHEN 'pat' THEN 'patId' ELSE 'botKeyId' END;
  verb text;
  stored_event record;
BEGIN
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
REVOKE ALL ON FUNCTION uts.check_credential_lifecycle_evidence() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER personal_access_tokens_lifecycle_evidence
  AFTER INSERT OR UPDATE ON uts.personal_access_tokens DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.check_credential_lifecycle_evidence();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER org_bot_keys_lifecycle_evidence
  AFTER INSERT OR UPDATE ON uts.org_bot_keys DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.check_credential_lifecycle_evidence();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION uts.guard_workflow_grant_revocation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.status = 'revoked' AND (
    NEW.status IS DISTINCT FROM OLD.status OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
  ) THEN
    RAISE EXCEPTION 'workflow grant revocation is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'workflow_grant_revocation_immutable';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- A credential can still be cached even if the revoking application omitted its feed write.
CREATE FUNCTION uts.check_workflow_grant_revocation_feed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.revocations AS entry
    WHERE entry.kind = 'workflow_grant' AND entry.subject_id = NEW.id::text
  ) THEN
    RAISE EXCEPTION 'workflow grant revocation needs a feed entry'
      USING ERRCODE = '23514', CONSTRAINT = 'workflow_grant_revocation_feed';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_workflow_grant_revocation_feed() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER workflow_grant_revocation_feed
  AFTER UPDATE OF status ON uts.workflow_grants DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.status = 'active' AND NEW.status = 'revoked' AND current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.check_workflow_grant_revocation_feed();
