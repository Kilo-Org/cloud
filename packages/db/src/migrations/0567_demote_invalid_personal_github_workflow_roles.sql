-- Custom SQL migration file, put your code below! --

-- Forward cleanup for personal (user-owned) GitHub App rows that hold the
-- exclusive `workflow` role even though they cannot legitimately hold it:
--   * the association has malformed dual ownership (both user and org set);
--   * the association carries `github_dedup` or `pending_approval` metadata;
--   * the owning user is blocked (no longer eligible for personal workflows);
--   * the association is a `completed_installation` with a competing
--     association for the same installation identity;
--   * an active live organization association competes for the same identity;
--   * another eligible user-owned association shares the identity, so the
--     backfill could not choose a single unambiguous owner;
--   * the installation binding is stale: a bound canonical record is deleted,
--     non-exclusive or mismatched, or an unbound row shadows any canonical
--     record for its installation identity.
--
-- Active single-owner `completed_installation` associations, associations whose
-- canonical record is temporarily unavailable, live users whose association is
-- temporarily auth-invalid, and legitimate multi-row `workflow` + `agent_only`
-- hierarchies are left untouched.
WITH eligible_roleless_candidate AS MATERIALIZED (
  SELECT
    pi.id,
    COALESCE(pi.github_app_type, 'standard') AS identity_app_type,
    pi.platform_installation_id AS identity_installation_id
  FROM platform_integrations pi
  WHERE pi.platform = 'github'
    AND pi.integration_type = 'app'
    AND pi.github_connection_role IS NULL
    AND pi.owned_by_user_id IS NOT NULL
    AND pi.owned_by_organization_id IS NULL
    AND EXISTS (
      SELECT 1
      FROM kilocode_users u
      WHERE u.id = pi.owned_by_user_id
        AND u.blocked_at IS NULL
        AND u.blocked_reason IS NULL
    )
    AND pi.platform_installation_id ~ '^[1-9][0-9]*$'
    AND (pi.github_app_type IN ('standard', 'lite') OR pi.github_app_type IS NULL)
    AND NOT (COALESCE(pi.metadata, '{}'::jsonb) ?| ARRAY['github_dedup', 'pending_approval'])
    AND (
      NOT (COALESCE(pi.metadata, '{}'::jsonb) ? 'completed_installation')
      OR NOT EXISTS (
        SELECT 1
        FROM platform_integrations competing
        WHERE competing.id <> pi.id
          AND competing.platform = 'github'
          AND competing.integration_type = 'app'
          AND competing.platform_installation_id = pi.platform_installation_id
          AND COALESCE(competing.github_app_type, 'standard') =
            COALESCE(pi.github_app_type, 'standard')
          AND NOT (COALESCE(competing.metadata, '{}'::jsonb) ? 'github_dedup')
      )
    )
    AND pi.integration_status = 'active'
    AND pi.suspended_at IS NULL
    AND pi.auth_invalid_at IS NULL
    AND pi.github_disconnected_at IS NULL
    AND (
      EXISTS (
        SELECT 1
        FROM github_app_installations installation
        WHERE installation.id = pi.github_installation_id
          AND installation.installation_id = pi.platform_installation_id
          AND installation.github_app_type = COALESCE(pi.github_app_type, 'standard')
          AND installation.lifecycle_state = 'active'
          AND installation.sharing_mode = 'exclusive'
          AND installation.suspended_at IS NULL
          AND installation.auth_invalid_at IS NULL
          AND installation.deleted_at IS NULL
      )
      OR (
        pi.github_installation_id IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM github_app_installations installation
          WHERE installation.installation_id = pi.platform_installation_id
            AND installation.github_app_type = COALESCE(pi.github_app_type, 'standard')
        )
      )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM platform_integrations organization_row
      JOIN organizations o ON o.id = organization_row.owned_by_organization_id
      WHERE organization_row.platform = 'github'
        AND organization_row.integration_type = 'app'
        AND organization_row.owned_by_organization_id IS NOT NULL
        AND organization_row.platform_installation_id = pi.platform_installation_id
        AND COALESCE(organization_row.github_app_type, 'standard') =
          COALESCE(pi.github_app_type, 'standard')
        AND NOT (COALESCE(organization_row.metadata, '{}'::jsonb) ? 'github_dedup')
        AND organization_row.integration_status = 'active'
        AND organization_row.suspended_at IS NULL
        AND organization_row.auth_invalid_at IS NULL
        AND organization_row.github_disconnected_at IS NULL
        AND o.deleted_at IS NULL
    )
    AND NOT EXISTS (
      SELECT 1
      FROM platform_integrations agent_claim
      WHERE agent_claim.platform = 'github'
        AND agent_claim.github_connection_role = 'agent_only'
        AND (
          (
            agent_claim.platform_installation_id = pi.platform_installation_id
            AND COALESCE(agent_claim.github_app_type, 'standard') =
              COALESCE(pi.github_app_type, 'standard')
          )
          OR (
            pi.github_installation_id IS NOT NULL
            AND agent_claim.github_installation_id = pi.github_installation_id
          )
        )
    )
)
UPDATE platform_integrations pi
SET github_connection_role = NULL
WHERE pi.platform = 'github'
  AND pi.integration_type = 'app'
  AND pi.github_connection_role = 'workflow'
  AND pi.owned_by_user_id IS NOT NULL
  AND (
    pi.owned_by_organization_id IS NOT NULL
    OR COALESCE(pi.metadata, '{}'::jsonb) ?| ARRAY['github_dedup', 'pending_approval']
    OR EXISTS (
      SELECT 1
      FROM kilocode_users u
      WHERE u.id = pi.owned_by_user_id
        AND (u.blocked_at IS NOT NULL OR u.blocked_reason IS NOT NULL)
    )
    OR (
      COALESCE(pi.metadata, '{}'::jsonb) ? 'completed_installation'
      AND EXISTS (
        SELECT 1
        FROM platform_integrations competing
        WHERE competing.id <> pi.id
          AND competing.platform = 'github'
          AND competing.integration_type = 'app'
          AND competing.platform_installation_id = pi.platform_installation_id
          AND COALESCE(competing.github_app_type, 'standard') =
            COALESCE(pi.github_app_type, 'standard')
          AND NOT (COALESCE(competing.metadata, '{}'::jsonb) ? 'github_dedup')
      )
    )
    OR EXISTS (
      SELECT 1
      FROM platform_integrations organization_row
      JOIN organizations o ON o.id = organization_row.owned_by_organization_id
      WHERE organization_row.platform = 'github'
        AND organization_row.integration_type = 'app'
        AND organization_row.owned_by_organization_id IS NOT NULL
        AND organization_row.platform_installation_id = pi.platform_installation_id
        AND COALESCE(organization_row.github_app_type, 'standard') =
          COALESCE(pi.github_app_type, 'standard')
        AND NOT (COALESCE(organization_row.metadata, '{}'::jsonb) ? 'github_dedup')
        AND organization_row.integration_status = 'active'
        AND organization_row.suspended_at IS NULL
        AND organization_row.auth_invalid_at IS NULL
        AND organization_row.github_disconnected_at IS NULL
        AND o.deleted_at IS NULL
    )
    OR EXISTS (
      SELECT 1
      FROM eligible_roleless_candidate sibling
      WHERE sibling.id <> pi.id
        AND sibling.identity_app_type = COALESCE(pi.github_app_type, 'standard')
        AND sibling.identity_installation_id = pi.platform_installation_id
    )
    OR (
      pi.github_installation_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM github_app_installations installation
        WHERE installation.id = pi.github_installation_id
          AND installation.installation_id = pi.platform_installation_id
          AND installation.github_app_type = COALESCE(pi.github_app_type, 'standard')
          AND installation.sharing_mode = 'exclusive'
          AND installation.deleted_at IS NULL
          AND installation.lifecycle_state <> 'deleted'
      )
    )
    OR (
      pi.github_installation_id IS NULL
      AND EXISTS (
        SELECT 1
        FROM github_app_installations installation
        WHERE installation.installation_id = pi.platform_installation_id
          AND installation.github_app_type = COALESCE(pi.github_app_type, 'standard')
      )
    )
  );
