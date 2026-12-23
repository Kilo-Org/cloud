-- 0363 is already applied on existing databases, so narrowing its rules there
-- cannot repair roles it already assigned. This migration applies the narrowed
-- personal GitHub connection role rules to every database and clears the
-- workflow role from a candidate that the original 0363 could have promoted
-- when it no longer satisfies them. Rows with completion history or a healthy
-- organization agent-only peer keep the role because the connect paths assign
-- it directly, not through the earlier backfill.
--
-- A roleless personal association is promoted only when it is an unambiguous,
-- healthy, exclusive connection:
--
--   * the owning kilocode_users record exists and is not blocked;
--   * no other GitHub platform_integrations row shares the installation
--     identity (COALESCE(github_app_type, 'standard'), platform_installation_id)
--     or the same canonical github_installation_id;
--   * the row carries no pending_approval, completed_installation or
--     github_dedup metadata and was not suspended by the 0205 dedup migration;
--   * the association is active and carries no suspension, reauthentication or
--     local-disconnect marker;
--   * it is bound to a live, exclusive, auth-valid canonical
--     github_app_installations row with no outstanding sharing admission check,
--     or it is a legacy row that is provably not canonicalized yet.
WITH candidate AS (
  SELECT
    pi.id,
    pi.github_connection_role,
    (
      owner.id IS NOT NULL
      AND owner.blocked_at IS NULL
      AND NULLIF(owner.blocked_reason, '') IS NULL
      AND NOT (
        COALESCE(pi.metadata, '{}'::jsonb)
          ?| ARRAY['github_dedup', 'pending_approval', 'completed_installation']
      )
      AND pi.suspended_by IS DISTINCT FROM 'migration-0205-github-dedup'
      AND pi.integration_status = 'active'
      AND pi.suspended_at IS NULL
      AND pi.auth_invalid_at IS NULL
      AND pi.github_disconnected_at IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM platform_integrations peer
        WHERE peer.id <> pi.id
          AND peer.platform = 'github'
          AND peer.platform_installation_id = pi.platform_installation_id
          AND COALESCE(peer.github_app_type, 'standard') =
            COALESCE(pi.github_app_type, 'standard')
      )
      AND (
        pi.github_installation_id IS NULL
        OR NOT EXISTS (
          SELECT 1
          FROM platform_integrations peer
          WHERE peer.id <> pi.id
            AND peer.platform = 'github'
            AND peer.github_installation_id = pi.github_installation_id
        )
      )
      AND (
        EXISTS (
          SELECT 1
          FROM github_app_installations installation
          WHERE installation.id = pi.github_installation_id
            AND installation.installation_id = pi.platform_installation_id
            AND installation.github_app_type = COALESCE(pi.github_app_type, 'standard')
            AND installation.lifecycle_state = 'active'
            AND installation.suspended_at IS NULL
            AND installation.deleted_at IS NULL
            AND installation.auth_invalid_at IS NULL
            AND installation.sharing_mode = 'exclusive'
            AND installation.sharing_admission_checked_at IS NULL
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
    ) AS eligible,
    (
      NOT (
        COALESCE(pi.metadata, '{}'::jsonb)
          ?| ARRAY['github_dedup', 'pending_approval', 'completed_installation']
      )
      AND pi.integration_status = 'active'
      AND pi.suspended_at IS NULL
      AND pi.auth_invalid_at IS NULL
      AND pi.github_disconnected_at IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM platform_integrations peer
        JOIN organizations peer_organization
          ON peer_organization.id = peer.owned_by_organization_id
        WHERE peer.id <> pi.id
          AND peer.platform = 'github'
          AND peer.owned_by_organization_id IS NOT NULL
          AND peer.github_connection_role = 'agent_only'
          AND peer.integration_status = 'active'
          AND peer.suspended_at IS NULL
          AND peer.auth_invalid_at IS NULL
          AND peer.github_disconnected_at IS NULL
          AND peer_organization.deleted_at IS NULL
          AND (
            (
              peer.platform_installation_id = pi.platform_installation_id
              AND COALESCE(peer.github_app_type, 'standard') =
                COALESCE(pi.github_app_type, 'standard')
            )
            OR (
              pi.github_installation_id IS NOT NULL
              AND peer.github_installation_id = pi.github_installation_id
            )
          )
      )
      AND (
        EXISTS (
          SELECT 1
          FROM github_app_installations installation
          WHERE installation.id = pi.github_installation_id
            AND installation.installation_id = pi.platform_installation_id
            AND installation.github_app_type = COALESCE(pi.github_app_type, 'standard')
            AND installation.lifecycle_state = 'active'
            AND installation.suspended_at IS NULL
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
    ) AS assigned_by_initial_backfill
  FROM platform_integrations pi
  LEFT JOIN kilocode_users owner ON owner.id = pi.owned_by_user_id
  WHERE pi.platform = 'github'
    AND pi.integration_type = 'app'
    AND pi.owned_by_user_id IS NOT NULL
    AND pi.owned_by_organization_id IS NULL
    AND pi.platform_installation_id ~ '^[1-9][0-9]*$'
    AND (pi.github_app_type IN ('standard', 'lite') OR pi.github_app_type IS NULL)
    AND (pi.github_connection_role IS NULL OR pi.github_connection_role = 'workflow')
)
UPDATE platform_integrations pi
SET github_connection_role = CASE
  WHEN candidate.eligible THEN 'workflow'
  ELSE NULL
END
FROM candidate
WHERE pi.id = candidate.id
  AND (
    (pi.github_connection_role IS NULL AND candidate.eligible)
    OR (
      pi.github_connection_role = 'workflow'
      AND NOT candidate.eligible
      AND candidate.assigned_by_initial_backfill
    )
  );
