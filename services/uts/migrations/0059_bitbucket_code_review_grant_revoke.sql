SET LOCAL ROLE uts_owner;

CREATE FUNCTION uts.revoke_bitbucket_code_review_grant(
  p_environment text, p_grant_id uuid, p_org_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  consent_account_id text;
  ended_id uuid;
BEGIN
  SELECT workflow.account_id INTO consent_account_id
  FROM uts.workflow_grants AS workflow
  WHERE workflow.id = p_grant_id AND workflow.org_id = p_org_id
    AND workflow.purpose = 'git-forge' AND workflow.requesting_workload = 'web'
    AND workflow.allowed_scopes = ARRAY[
      'git-token-service:bitbucket.code-review.pull-request',
      'git-token-service:bitbucket.code-review.webhooks.delete',
      'git-token-service:bitbucket.code-review.webhooks.ensure'
    ]::text[]
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN '[]'::jsonb;
  END IF;

  UPDATE uts.workflow_grants AS workflow SET status = 'revoked', revoked_at = now()
  WHERE workflow.id = p_grant_id AND workflow.status = 'active'
  RETURNING workflow.id INTO ended_id;
  IF ended_id IS NOT NULL THEN
    INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
    VALUES ('workflow_grant', ended_id::text, now() + interval '20 minutes')
    ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING;
    PERFORM uts.write_audit_event(
      p_environment, 'ai.kilo.uts.workflow_grant.revoked', 3002, 2, 'success', 'web',
      consent_account_id,
      jsonb_build_object('grantIds', jsonb_build_array(ended_id::text), 'org', p_org_id)
    );
    RETURN uts.feed_entries_of_statement();
  END IF;

  RETURN uts.live_feed_entries('workflow_grant', ARRAY[p_grant_id::text]);
END
$$;

REVOKE ALL ON FUNCTION uts.revoke_bitbucket_code_review_grant(text, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.revoke_bitbucket_code_review_grant(text, uuid, uuid) TO uts_app;
