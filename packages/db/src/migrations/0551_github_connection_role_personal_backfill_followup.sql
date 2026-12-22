-- Custom SQL migration file, put your code below! --

-- 0363 gave personal GitHub app associations without a connection role the
-- workflow role. Its candidate set was wider than the state a personal
-- association can act for: it did not exclude pending-installation history,
-- peers sharing the installation identity or canonical record, blocked owners,
-- migration 0205's deduplication marker or the sharing state of the canonical
-- installation. Databases that already ran 0363 keep those assignments, while
-- associations that stayed roleless have no later repair.
--
-- Reconcile both states here instead of editing the applied migration:
--
--   * a personal workflow row that still carries pending-approval metadata and
--     has no recorded authorization provenance is put back to roleless;
--   * every other stored workflow role is left as it is. This includes rows
--     0363 promoted before these guards existed while a roleless, agent_only,
--     suspended or disconnected peer shared the installation identity or
--     canonical record, or while the canonical record was shared or carried an
--     admission check. The workflow role is unique per installation identity
--     and per canonical record (the partial unique indexes from 0259), runtime
--     authorization resolves workflow lookups to that single holder and
--     re-validates the holder, personal owner and canonical lifecycle, and the
--     connect flow also keeps an existing workflow role while refusing only to
--     recover a roleless row in those states. Demoting stored roles when peers
--     or sharing state change later would break healthy personal integrations,
--     including connections that recorded explicit authorization provenance, so
--     the tighter predicates below apply only to rows that are still roleless;
--   * personal rows still without a role are given the workflow role only when
--     no other platform_integrations row (personal or organization, regardless
--     of role) shares the installation identity or canonical installation, the
--     row carries no deduplication or pending-installation history and was not
--     suspended by migration 0205's deduplication cleanup, the association is
--     active and healthy, the owner exists and is not blocked, and the linked
--     canonical installation is live, exclusive and un-admitted;
--   * organization-owned rows and every other unhealthy or shadowed role are
--     left as they are.
UPDATE platform_integrations pi
SET github_connection_role = NULL
WHERE pi.platform = 'github'
  AND pi.integration_type = 'app'
  AND pi.github_connection_role = 'workflow'
  AND pi.owned_by_user_id IS NOT NULL
  AND pi.owned_by_organization_id IS NULL
  AND COALESCE(pi.metadata, '{}'::jsonb) ? 'pending_approval'
  AND pi.github_authorized_at IS NULL
  AND pi.github_authorized_by_user_id IS NULL
  AND pi.github_authorized_user_id IS NULL;
--> statement-breakpoint
WITH candidate AS (
  SELECT pi.id
  FROM platform_integrations pi
  WHERE pi.platform = 'github'
    AND pi.integration_type = 'app'
    AND pi.github_connection_role IS NULL
    AND pi.owned_by_user_id IS NOT NULL
    AND pi.owned_by_organization_id IS NULL
    AND pi.platform_installation_id ~ '^[1-9][0-9]*$'
    AND (pi.github_app_type IN ('standard', 'lite') OR pi.github_app_type IS NULL)
    AND NOT (COALESCE(pi.metadata, '{}'::jsonb) ?| ARRAY[
      'github_dedup',
      'pending_approval',
      'completed_installation'
    ])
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
    AND EXISTS (
      SELECT 1
      FROM kilocode_users owner
      WHERE owner.id = pi.owned_by_user_id
        AND owner.blocked_at IS NULL
        AND NULLIF(owner.blocked_reason, '') IS NULL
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
)
UPDATE platform_integrations pi
SET github_connection_role = 'workflow'
FROM candidate
WHERE pi.id = candidate.id;
