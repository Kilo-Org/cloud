-- Custom SQL migration file, put your code below! --

-- Forward cleanup for personal GitHub App rows that hold the exclusive
-- `workflow` role even though they cannot legitimately hold it:
--   * the owning kilocode_users record is missing or blocked;
--   * the association has malformed dual ownership (both user and org set);
--   * the association carries `github_dedup` or `pending_approval` metadata;
--   * the linked canonical `github_app_installations` record is deleted or
--     names a different installation identity or app type.
--
-- Valid live-user `completed_installation` associations, live auth-invalid
-- installations, and legitimate multi-association `workflow` + `agent_only`
-- hierarchies are left untouched.
UPDATE platform_integrations pi
SET github_connection_role = NULL
WHERE pi.platform = 'github'
  AND pi.integration_type = 'app'
  AND pi.github_connection_role = 'workflow'
  AND pi.owned_by_user_id IS NOT NULL
  AND (
    pi.owned_by_organization_id IS NOT NULL
    OR COALESCE(pi.metadata, '{}'::jsonb) ?| ARRAY['github_dedup', 'pending_approval']
    OR NOT EXISTS (
      SELECT 1
      FROM kilocode_users u
      WHERE u.id = pi.owned_by_user_id
        AND u.blocked_at IS NULL
        AND NULLIF(u.blocked_reason, '') IS NULL
    )
    OR EXISTS (
      SELECT 1
      FROM github_app_installations installation
      WHERE (
        (
          installation.id = pi.github_installation_id
          AND (
            installation.deleted_at IS NOT NULL
            OR installation.lifecycle_state = 'deleted'
            OR installation.installation_id <> pi.platform_installation_id
            OR installation.github_app_type <> COALESCE(pi.github_app_type, 'standard')
          )
        )
        OR (
          pi.github_installation_id IS NULL
          AND installation.installation_id = pi.platform_installation_id
          AND installation.github_app_type = COALESCE(pi.github_app_type, 'standard')
          AND (
            installation.deleted_at IS NOT NULL
            OR installation.lifecycle_state = 'deleted'
          )
        )
      )
    )
  );
