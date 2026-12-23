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
-- Give those rows the workflow role, but only where the installation is
-- unambiguously a healthy, exclusive personal connection owned by an unblocked
-- user:
--
--   * the owning kilocode_users record exists and is not blocked;
--   * no other GitHub platform_integrations row shares the installation identity
--     (COALESCE(github_app_type, 'standard'), platform_installation_id) or the
--     same canonical github_installation_id, so ambiguous multi-user rows,
--     shared agent_only peers and competing organization associations stay
--     untouched;
--   * the row carries no pending_approval, completed_installation or
--     github_dedup metadata and was not suspended by the 0205 dedup migration;
--   * bound to a live, exclusive, auth-valid canonical github_app_installations
--     row that has no outstanding sharing admission check; or a legacy row that
--     is provably not canonicalized yet.
--
-- Organization-owned rows, pending rows, deduplicated rows, unhealthy rows and
-- shadowed identities are left exactly as they are.
WITH candidate AS (
  SELECT
    pi.id
  FROM platform_integrations pi
  JOIN kilocode_users owner ON owner.id = pi.owned_by_user_id
  WHERE pi.platform = 'github'
    AND pi.integration_type = 'app'
    AND pi.github_connection_role IS NULL
    AND pi.owned_by_user_id IS NOT NULL
    AND pi.owned_by_organization_id IS NULL
    AND pi.platform_installation_id ~ '^[1-9][0-9]*$'
    AND (pi.github_app_type IN ('standard', 'lite') OR pi.github_app_type IS NULL)
    AND NOT (
      COALESCE(pi.metadata, '{}'::jsonb)
        ?| ARRAY['github_dedup', 'pending_approval', 'completed_installation']
    )
    AND pi.suspended_by IS DISTINCT FROM 'migration-0205-github-dedup'
    AND owner.blocked_at IS NULL
    AND NULLIF(owner.blocked_reason, '') IS NULL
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
      -- The linked canonical installation, when there is one, must be the
      -- active, exclusive record for this exact installation identity: the
      -- runtime authorization joins the canonical row through
      -- github_installation_id and requires it to be live.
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
)
UPDATE platform_integrations pi
SET github_connection_role = 'workflow'
FROM candidate
WHERE pi.id = candidate.id;
