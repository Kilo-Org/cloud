SET LOCAL ROLE uts_owner;

CREATE FUNCTION uts.revoke_github_user_forge_grant(p_environment text, p_grant uuid)
RETURNS TABLE (outcome text, feed_entries jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  g uts.workflow_grants%ROWTYPE;
BEGIN
  SELECT * INTO g FROM uts.workflow_grants WHERE id = p_grant FOR UPDATE;
  IF FOUND THEN
    IF g.purpose <> 'git-forge' OR g.requesting_workload <> 'web'
      OR g.org_id IS NOT NULL
      OR g.allowed_scopes <> ARRAY['git-token-service:github-user-authorizations.read']::text[] THEN
      RETURN QUERY SELECT 'not_found'::text, '[]'::jsonb;
      RETURN;
    END IF;
    IF g.status = 'active' THEN
      UPDATE uts.workflow_grants SET status = 'revoked', revoked_at = now() WHERE id = p_grant;
      INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
      VALUES ('workflow_grant', p_grant::text, now() + interval '20 minutes')
      ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING;
      PERFORM uts.write_audit_event(
        p_environment, 'ai.kilo.uts.workflow_grant.revoked', 3002, 2, 'success', NULL, g.account_id,
        jsonb_build_object('grantId', p_grant, 'requestingWorkload', 'web')
      );
    END IF;
  END IF;
  RETURN QUERY SELECT 'revoked'::text, uts.live_feed_entries('workflow_grant', ARRAY[p_grant::text]);
END
$$;

REVOKE ALL ON FUNCTION uts.revoke_github_user_forge_grant(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.revoke_github_user_forge_grant(text, uuid) TO uts_app;
