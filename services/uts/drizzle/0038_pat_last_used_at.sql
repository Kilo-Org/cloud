SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- 0005 revoked the table's UPDATE privilege from the app, which dropped the earlier column
-- grants with it; only the columns re-granted since survived. The background touch writes this
-- one display column and nothing else.
GRANT UPDATE (last_used_at) ON uts.personal_access_tokens TO uts_app;
--> statement-breakpoint

-- last_used_at is display metadata, written by the PAT lookup's background touch after the
-- Gateway's answer. The lifecycle trigger accepted only credential transitions, so a display-only
-- update of that one column failed. Allow exactly that update: active rows only, a finite value
-- between the row's creation and now that only moves forward, and every other column unchanged.
-- Every other changed column still needs the evidence the trigger checks.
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
    AND OLD.status = 'active' AND NEW.status = 'active'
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
