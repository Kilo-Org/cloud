-- Custom SQL migration file, put your code below! --

-- Forward cleanup for personal GitHub App rows that hold the exclusive
-- `workflow` role even though they cannot legitimately hold it:
--   * the association has malformed dual ownership (both user and org set);
--   * the association carries `github_dedup` or `pending_approval` metadata;
--   * the owning user account is missing or blocked;
--   * the linked canonical `github_app_installations` record is deleted (or an
--     unbound association has a deleted canonical record for its identity).
--
-- Legitimate live-owner personal workflow rows are left untouched.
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
      FROM kilocode_users owner
      WHERE owner.id = pi.owned_by_user_id
        AND owner.blocked_at IS NULL
        AND NULLIF(owner.blocked_reason, '') IS NULL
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
