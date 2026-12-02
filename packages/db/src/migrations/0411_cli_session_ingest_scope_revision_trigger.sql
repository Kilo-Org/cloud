CREATE FUNCTION cli_session_ingest_scope_revision() RETURNS trigger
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
$$;
--> statement-breakpoint
CREATE TRIGGER cli_session_ingest_scope_revision
BEFORE INSERT OR UPDATE OF ingest_scope_revision, session_id, kilo_user_id, organization_id,
  cloud_agent_session_id, cloud_agent_session_scope_id, cloud_agent_worktree_id
ON cli_sessions_v2 FOR EACH ROW EXECUTE FUNCTION cli_session_ingest_scope_revision();
