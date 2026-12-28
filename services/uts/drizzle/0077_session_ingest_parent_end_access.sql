SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Membership removal ends org-bound session-ingest runtime parents under the exclusive
-- subject lock, and a queued mint re-reads ended_at under the shared lock after the
-- removal commits. UPDATE (id) from 0027 only ever supported the locking read.
GRANT UPDATE (ended_at) ON uts.session_ingest_runtime_parents TO uts_app;
--> statement-breakpoint

CREATE FUNCTION uts.guard_session_ingest_parent_end() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.ended_at IS NOT NULL OR NEW.ended_at IS NULL THEN
    RAISE EXCEPTION 'session ingest runtime parent end is monotonic'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_session_ingest_parent_end() FROM PUBLIC;
--> statement-breakpoint

-- Acquire the CREATE TRIGGER lock on the live table with `NOWAIT` inside a savepointed
-- retry loop so the migration never queues ahead of live writers.
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.session_ingest_runtime_parents IN SHARE ROW EXCLUSIVE MODE NOWAIT;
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
CREATE TRIGGER session_ingest_runtime_parent_end_monotonic
BEFORE UPDATE OF ended_at ON uts.session_ingest_runtime_parents
FOR EACH ROW WHEN (OLD.ended_at IS DISTINCT FROM NEW.ended_at AND current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_session_ingest_parent_end();
