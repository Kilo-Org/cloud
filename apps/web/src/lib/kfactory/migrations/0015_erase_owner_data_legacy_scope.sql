CREATE OR REPLACE FUNCTION "factory"."erase_owner_data"(p_owner_id text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, factory
AS $$
DECLARE
  v_total integer := 0;
  v_count integer;
BEGIN
  IF p_owner_id IS NULL OR length(btrim(p_owner_id)) = 0 THEN
    RAISE EXCEPTION 'KFactory owner id is required';
  END IF;

  DELETE FROM factory.configuration_profile_publications
  WHERE owner_id = p_owner_id
     OR configuration_id IN (
       SELECT configuration_id
       FROM factory.configuration_profile_bindings
       WHERE owner_id = p_owner_id
     );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.configuration_profile_managed_items
  WHERE configuration_id IN (
    SELECT configuration_id
    FROM factory.configuration_profile_bindings
    WHERE owner_id = p_owner_id
  )
     OR configuration_id IN (
       SELECT id FROM factory.configurations WHERE owner_id = p_owner_id
     );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.configuration_profile_bindings WHERE owner_id = p_owner_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.manual_assertions WHERE owner_id = p_owner_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.messages WHERE owner_id = p_owner_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.handoff_revision_outputs
  WHERE task_id IN (SELECT id FROM factory.tasks WHERE owner_id = p_owner_id)
     OR revision_id IN (
       SELECT id
       FROM factory.handoff_revisions
       WHERE handoff_id IN (SELECT id FROM factory.handoffs WHERE owner_id = p_owner_id)
     );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.handoff_revisions
  WHERE handoff_id IN (SELECT id FROM factory.handoffs WHERE owner_id = p_owner_id)
     OR task_id IN (SELECT id FROM factory.tasks WHERE owner_id = p_owner_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.handoffs WHERE owner_id = p_owner_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.context_links WHERE owner_id = p_owner_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.artifact_acknowledgments WHERE owner_id = p_owner_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.artifact_consumptions WHERE owner_id = p_owner_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.artifact_acceptances WHERE owner_id = p_owner_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.artifact_publications
  WHERE owner_id = p_owner_id
     OR task_id IN (SELECT id FROM factory.tasks WHERE owner_id = p_owner_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.task_revision_unit_checklist
  WHERE revision_id IN (
    SELECT id
    FROM factory.task_revisions
    WHERE task_id IN (SELECT id FROM factory.tasks WHERE owner_id = p_owner_id)
  );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.task_revision_unit_conditions
  WHERE revision_id IN (
    SELECT id
    FROM factory.task_revisions
    WHERE task_id IN (SELECT id FROM factory.tasks WHERE owner_id = p_owner_id)
  );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.task_revision_units
  WHERE revision_id IN (
    SELECT id
    FROM factory.task_revisions
    WHERE task_id IN (SELECT id FROM factory.tasks WHERE owner_id = p_owner_id)
  );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.task_revision_milestones
  WHERE revision_id IN (
    SELECT id
    FROM factory.task_revisions
    WHERE task_id IN (SELECT id FROM factory.tasks WHERE owner_id = p_owner_id)
  );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.task_revisions
  WHERE task_id IN (SELECT id FROM factory.tasks WHERE owner_id = p_owner_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.document_revisions
  WHERE document_id IN (SELECT id FROM factory.documents WHERE owner_id = p_owner_id)
     OR task_id IN (SELECT id FROM factory.tasks WHERE owner_id = p_owner_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.documents WHERE owner_id = p_owner_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.configuration_revision_skills
  WHERE revision_id IN (
    SELECT id
    FROM factory.configuration_revisions
    WHERE configuration_id IN (
      SELECT id FROM factory.configurations WHERE owner_id = p_owner_id
    )
  );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.configuration_revisions
  WHERE configuration_id IN (
    SELECT id FROM factory.configurations WHERE owner_id = p_owner_id
  );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.configurations WHERE owner_id = p_owner_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.tasks WHERE owner_id = p_owner_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.content_versions WHERE owner_id = p_owner_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.attempt_instructions
  WHERE version_id IN (
    SELECT id FROM factory.instruction_versions WHERE owner_id = p_owner_id
  );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.instruction_versions WHERE owner_id = p_owner_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.idempotency_records WHERE owner_id = p_owner_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.journal
  WHERE owner_id = p_owner_id
     OR (owner_id IS NULL AND actor_kind = 'user' AND actor = p_owner_id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  DELETE FROM factory.access_grants WHERE user_id = p_owner_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_total := v_total + v_count;

  RETURN v_total;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "factory"."erase_owner_data"(text) FROM PUBLIC;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'factory_app') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION factory.erase_owner_data(text) TO factory_app';
  END IF;
END
$$;
