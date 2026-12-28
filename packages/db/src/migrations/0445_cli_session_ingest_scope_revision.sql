-- Hand-written because the trigger cannot be expressed by the generator. The column lets a scoped
-- upload re-check the row's scope under the same lock before its write: a session moved into an
-- organization, attached to a Cloud Agent session or worktree, or re-owned between the publication
-- commit and the SQLite write no longer matches the revision the writer saw.
--
-- Drizzle runs all pending migrations in one transaction, so the DDL gets its own short
-- transaction, as in 0397 and 0426: otherwise the lock would last until later migrations finish.
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'cli_sessions_v2'::regclass
      AND attname = 'ingest_scope_revision'
      AND NOT attisdropped
  ) THEN
    ALTER TABLE "cli_sessions_v2" ADD COLUMN "ingest_scope_revision" uuid;
  END IF;
END;
$$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE OR REPLACE FUNCTION cli_session_ingest_scope_revision() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF ROW(OLD.session_id, OLD.kilo_user_id, OLD.organization_id, OLD.cloud_agent_session_id,
           OLD.cloud_agent_session_scope_id, OLD.cloud_agent_worktree_id)
       IS NOT DISTINCT FROM
       ROW(NEW.session_id, NEW.kilo_user_id, NEW.organization_id, NEW.cloud_agent_session_id,
           NEW.cloud_agent_session_scope_id, NEW.cloud_agent_worktree_id) THEN
      NEW.ingest_scope_revision := OLD.ingest_scope_revision;
      RETURN NEW;
    END IF;
  END IF;

  NEW.ingest_scope_revision := gen_random_uuid();
  RETURN NEW;
END;
$$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'cli_sessions_v2'::regclass
      AND tgname = 'cli_session_ingest_scope_revision'
  ) THEN
    CREATE TRIGGER cli_session_ingest_scope_revision
    BEFORE INSERT OR UPDATE OF ingest_scope_revision, session_id, kilo_user_id, organization_id,
      cloud_agent_session_id, cloud_agent_session_scope_id, cloud_agent_worktree_id
    ON cli_sessions_v2 FOR EACH ROW EXECUTE FUNCTION cli_session_ingest_scope_revision();
  END IF;
END;
$$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;