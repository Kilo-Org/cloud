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
--   * the owning user account exists and is unblocked;
--   * no pending approval marker and no competing completed_installation row
--     shares the installation identity or canonical installation;
--   * no other row already claims the workflow or agent_only role for the
--     identity or for the same canonical installation, so
--     UQ_platform_integrations_github_workflow_identity/canonical and existing
--     ownership stay untouched;
--   * the installation is real: bound to a live, exclusive, healthy canonical
--     github_app_installations row, or provably not canonicalized yet;
--   * the association is active and carries no suspension, reauthentication or
--     local-disconnect marker;
--   * no live organization association competes for the same installation, and
--     no other live unblocked personal association competes for it either.
--
-- Organization-owned rows, pending rows, deduplicated rows, unhealthy rows,
-- ambiguous multi-owner installations and shadowed identities are left exactly
-- as they are.
WITH eligible AS MATERIALIZED (
  SELECT
    pi.id,
    pi.created_at,
    pi.github_installation_id,
    COALESCE(pi.github_app_type, 'standard') AS identity_app_type,
    pi.platform_installation_id AS identity_installation_id
  FROM platform_integrations pi
  WHERE pi.platform = 'github'
    AND pi.integration_type = 'app'
    AND pi.github_connection_role IS NULL
    AND pi.owned_by_user_id IS NOT NULL
    AND pi.owned_by_organization_id IS NULL
    AND pi.platform_installation_id ~ '^[1-9][0-9]*$'
    AND (pi.github_app_type IN ('standard', 'lite') OR pi.github_app_type IS NULL)
    AND NOT (COALESCE(pi.metadata, '{}'::jsonb) ?| ARRAY['github_dedup', 'pending_approval'])
    AND pi.integration_status = 'active'
    AND pi.suspended_at IS NULL
    AND pi.auth_invalid_at IS NULL
    AND pi.github_disconnected_at IS NULL
    AND EXISTS (
      SELECT 1
      FROM kilocode_users owner
      WHERE owner.id = pi.owned_by_user_id
        AND owner.blocked_at IS NULL
        AND NULLIF(owner.blocked_reason, '') IS NULL
    )
    -- A completed_installation row may only be promoted when it is the sole
    -- non-dedup GitHub App association for this installation identity or
    -- canonical record.
    AND (
      NOT (COALESCE(pi.metadata, '{}'::jsonb) ? 'completed_installation')
      OR NOT EXISTS (
        SELECT 1
        FROM platform_integrations other
        WHERE other.id <> pi.id
          AND other.platform = 'github'
          AND other.integration_type = 'app'
          AND other.platform_installation_id IS NOT NULL
          AND NOT (COALESCE(other.metadata, '{}'::jsonb) ? 'github_dedup')
          AND (
            (
              other.platform_installation_id = pi.platform_installation_id
              AND COALESCE(other.github_app_type, 'standard') =
                COALESCE(pi.github_app_type, 'standard')
            )
            OR (
              pi.github_installation_id IS NOT NULL
              AND other.github_installation_id = pi.github_installation_id
            )
          )
      )
    )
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
    -- A live organization association with the same installation identity or
    -- canonical record keeps personal workflow authority away. Soft-deleted
    -- organizations and locally disconnected associations do not.
    AND NOT EXISTS (
      SELECT 1
      FROM platform_integrations org_row
      JOIN organizations org ON org.id = org_row.owned_by_organization_id
      WHERE org_row.platform = 'github'
        AND org_row.integration_type = 'app'
        AND org_row.owned_by_organization_id IS NOT NULL
        AND org_row.github_disconnected_at IS NULL
        AND NOT (COALESCE(org_row.metadata, '{}'::jsonb) ? 'github_dedup')
        AND org.deleted_at IS NULL
        AND (
          (
            org_row.platform_installation_id = pi.platform_installation_id
            AND COALESCE(org_row.github_app_type, 'standard') =
              COALESCE(pi.github_app_type, 'standard')
          )
          OR (
            pi.github_installation_id IS NOT NULL
            AND org_row.github_installation_id = pi.github_installation_id
          )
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
  FROM eligible
)
UPDATE platform_integrations pi
SET github_connection_role = 'workflow'
FROM ranked
WHERE pi.id = ranked.id
  AND ranked.candidate_count = 1
  -- Two eligible personal associations sharing a canonical installation are
  -- ambiguous even when their installation identities differ.
  AND NOT EXISTS (
    SELECT 1
    FROM eligible canonical_peer
    WHERE canonical_peer.id <> ranked.id
      AND pi.github_installation_id IS NOT NULL
      AND canonical_peer.github_installation_id = pi.github_installation_id
  )
  -- Any other live, unblocked, non-dedup personal association that did not
  -- qualify on its own still makes ownership ambiguous. Eligible peers are
  -- covered by the uniqueness count above.
  AND NOT EXISTS (
    SELECT 1
    FROM platform_integrations peer
    JOIN kilocode_users peer_owner ON peer_owner.id = peer.owned_by_user_id
    WHERE peer.id <> pi.id
      AND peer.platform = 'github'
      AND peer.integration_type = 'app'
      AND peer.owned_by_user_id IS NOT NULL
      AND peer.owned_by_organization_id IS NULL
      AND peer.integration_status = 'active'
      AND peer.suspended_at IS NULL
      AND peer.auth_invalid_at IS NULL
      AND peer.github_disconnected_at IS NULL
      AND peer_owner.blocked_at IS NULL
      AND NULLIF(peer_owner.blocked_reason, '') IS NULL
      AND NOT (COALESCE(peer.metadata, '{}'::jsonb) ? 'github_dedup')
      AND NOT EXISTS (
        SELECT 1
        FROM eligible e
        WHERE e.id = peer.id
      )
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
  );
