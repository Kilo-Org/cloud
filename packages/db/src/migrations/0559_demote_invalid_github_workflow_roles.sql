-- Custom SQL migration file, put your code below! --

-- Forward cleanup for organization-owned GitHub App rows that hold the
-- exclusive `workflow` role even though they cannot legitimately hold it:
--   * the owning organization is soft-deleted (no restore path; must not
--     squat on UQ_platform_integrations_github_workflow_identity/canonical);
--   * the association carries `github_dedup` or `pending_approval` metadata;
--   * the association has malformed dual ownership (both org and user set);
--   * the linked canonical `github_app_installations` record is deleted.
--
-- Active single-owner `completed_installation` associations, live
-- organizations whose installation is temporarily suspended/auth-invalid, and
-- legitimate multi-organization `workflow` + `agent_only` hierarchies are left
-- untouched.
UPDATE platform_integrations pi
SET github_connection_role = NULL
WHERE pi.platform = 'github'
  AND pi.integration_type = 'app'
  AND pi.github_connection_role = 'workflow'
  AND pi.owned_by_organization_id IS NOT NULL
  AND (
    pi.owned_by_user_id IS NOT NULL
    OR COALESCE(pi.metadata, '{}'::jsonb) ?| ARRAY['github_dedup', 'pending_approval']
    OR EXISTS (
      SELECT 1
      FROM organizations o
      WHERE o.id = pi.owned_by_organization_id
        AND o.deleted_at IS NOT NULL
    )
    OR EXISTS (
      SELECT 1
      FROM github_app_installations installation
      WHERE (
        installation.id = pi.github_installation_id
        OR (
          pi.github_installation_id IS NULL
          AND installation.installation_id = pi.platform_installation_id
          AND installation.github_app_type = COALESCE(pi.github_app_type, 'standard')
        )
      )
        AND (
          installation.deleted_at IS NOT NULL
          OR installation.lifecycle_state = 'deleted'
        )
    )
  );
