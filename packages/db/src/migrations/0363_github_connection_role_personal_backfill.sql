-- Custom SQL migration file, put your code below! --

-- 0258 added platform_integrations.github_connection_role and 0259 assigned it
-- only where it could rank an installation identity without ambiguity. A
-- user-owned association that stayed roleless is still a healthy installation
-- with its repository snapshot: every personal GitHub read requires the
-- workflow role, so the New Session composer reports the connected account as
-- not connected ("Connect GitHub", an empty repository picker, a disabled
-- Start) and the Cloud Agent runtime refuses to mint a token for it. Nothing
-- repairs that state except reconnecting the installation.
--
-- Give those rows the workflow role, with the same guards as the organization
-- backfill in 0322 so only an unambiguous, healthy, user-owned installation is
-- reclassified:
--
--   * the owning user exists and is not blocked;
--   * exactly one candidate exists for the installation identity and no other
--     live unblocked personal owner shares the identity or canonical
--     installation, so the role cannot collide with
--     UQ_platform_integrations_github_workflow_identity and ambiguous
--     multi-owner identities are left alone;
--   * no other row already claims the workflow or agent_only role for the
--     identity or for the same canonical installation, so
--     UQ_platform_integrations_github_workflow_canonical and existing ownership
--     stay untouched;
--   * no live organization holds a non-disconnected association for the same
--     identity or canonical installation, regardless of its integration
--     state;
--   * the installation is real: bound to a live canonical
--     github_app_installations row that is active, exclusive and auth-valid, or
--     provably not canonicalized yet;
--   * the association is active and carries no suspension, reauthentication,
--     pending-approval, completed-installation competition or
--     local-disconnect marker.
--
-- Organization-owned rows, pending rows, deduplicated rows, unhealthy rows and
-- shadowed identities are left exactly as they are.
WITH candidate AS (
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
        AND NULLIF(u.blocked_reason, '') IS NULL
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
          AND (
            (
              competing.platform_installation_id = pi.platform_installation_id
              AND COALESCE(competing.github_app_type, 'standard') =
                COALESCE(pi.github_app_type, 'standard')
            )
            OR (
              pi.github_installation_id IS NOT NULL
              AND competing.github_installation_id = pi.github_installation_id
            )
          )
          AND NOT (COALESCE(competing.metadata, '{}'::jsonb) ? 'github_dedup')
      )
    )
    AND pi.integration_status = 'active'
    AND pi.suspended_at IS NULL
    AND pi.auth_invalid_at IS NULL
    AND pi.github_disconnected_at IS NULL
    AND NOT EXISTS (
      SELECT 1
      FROM platform_integrations claimed
      WHERE claimed.platform = 'github'
        AND claimed.github_connection_role IN ('workflow', 'agent_only')
        AND claimed.platform_installation_id = pi.platform_installation_id
        AND COALESCE(claimed.github_app_type, 'standard') =
          COALESCE(pi.github_app_type, 'standard')
    )
    AND (
      pi.github_installation_id IS NULL
      OR NOT EXISTS (
        SELECT 1
        FROM platform_integrations claimed
        WHERE claimed.platform = 'github'
          AND claimed.github_connection_role IN ('workflow', 'agent_only')
          AND claimed.github_installation_id = pi.github_installation_id
      )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM platform_integrations personal
      WHERE personal.id <> pi.id
        AND personal.platform = 'github'
        AND personal.integration_type = 'app'
        AND personal.owned_by_user_id IS NOT NULL
        AND personal.owned_by_organization_id IS NULL
        AND (
          (
            personal.platform_installation_id = pi.platform_installation_id
            AND COALESCE(personal.github_app_type, 'standard') =
              COALESCE(pi.github_app_type, 'standard')
          )
          OR (
            pi.github_installation_id IS NOT NULL
            AND personal.github_installation_id = pi.github_installation_id
          )
        )
        AND NOT (COALESCE(personal.metadata, '{}'::jsonb) ? 'github_dedup')
        AND personal.github_disconnected_at IS NULL
        AND EXISTS (
          SELECT 1
          FROM kilocode_users u
          WHERE u.id = personal.owned_by_user_id
            AND u.blocked_at IS NULL
            AND NULLIF(u.blocked_reason, '') IS NULL
        )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM platform_integrations shared
      JOIN organizations o ON o.id = shared.owned_by_organization_id
      WHERE shared.platform = 'github'
        AND shared.integration_type = 'app'
        AND shared.owned_by_organization_id IS NOT NULL
        AND o.deleted_at IS NULL
        AND (
          (
            shared.platform_installation_id = pi.platform_installation_id
            AND COALESCE(shared.github_app_type, 'standard') =
              COALESCE(pi.github_app_type, 'standard')
          )
          OR (
            pi.github_installation_id IS NOT NULL
            AND shared.github_installation_id = pi.github_installation_id
          )
        )
        AND NOT (COALESCE(shared.metadata, '{}'::jsonb) ?| ARRAY['github_dedup', 'pending_approval'])
        AND shared.github_disconnected_at IS NULL
    )
    AND (
      -- The linked canonical installation, when there is one, must be the
      -- active exclusive auth-valid record for this exact installation
      -- identity: the runtime authorization joins the canonical row through
      -- github_installation_id and requires it to be live.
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
      -- Otherwise the association is a legacy row that was never canonicalized,
      -- which is the same state the runtime authorization already accepts for
      -- this installation identity.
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
), ranked AS MATERIALIZED (
  SELECT
    id,
    count(*) OVER (
      PARTITION BY identity_app_type, identity_installation_id
    ) AS candidate_count
  FROM candidate
)
UPDATE platform_integrations pi
SET github_connection_role = 'workflow'
FROM ranked
WHERE pi.id = ranked.id
  AND ranked.candidate_count = 1;
