-- Custom SQL migration file, put your code below! --

-- 0258 added platform_integrations.github_connection_role and 0259 assigned it,
-- but 0259 only reclassified identities it could rank without ambiguity. An
-- organization-owned GitHub App installation that stayed roleless is still a
-- healthy installation: githubApps.getInstallation, the repository pickers and
-- every installation surface report the organization as connected, and the
-- organization's Security Agent findings are already stored for it. Only the
-- lookups that require github_connection_role = 'workflow' miss it, so the
-- Security Agent entry renders its connect-GitHub setup state and the findings
-- dashboard, findings list and dismiss sheet are unreachable.
--
-- Give those rows the workflow role so the status gate and the operational
-- lookups resolve the same installation. Only an unambiguous, healthy,
-- organization-owned installation is reclassified:
--
--   * the owning organization exists and is not soft-deleted, and the row has
--     no personal owner;
--   * no other GitHub association (organization or personal, any role or
--     status) exists for the installation identity or the same canonical
--     installation, so UQ_platform_integrations_github_workflow_identity,
--     UQ_platform_integrations_github_workflow_canonical and existing
--     ownership stay untouched;
--   * the installation is real: bound to an active, auth-valid, exclusive,
--     unshared canonical github_app_installations row, or provably not
--     canonicalized yet.
--
-- Personal installations, pending rows, deduplicated rows with approval
-- history, disconnected or otherwise unhealthy rows and ambiguous identities
-- are left exactly as they are.
UPDATE platform_integrations pi
SET github_connection_role = 'workflow'
WHERE pi.platform = 'github'
  AND pi.integration_type = 'app'
  AND pi.github_connection_role IS NULL
  AND pi.owned_by_organization_id IS NOT NULL
  AND pi.owned_by_user_id IS NULL
  AND EXISTS (
    SELECT 1
    FROM organizations org
    WHERE org.id = pi.owned_by_organization_id
      AND org.deleted_at IS NULL
  )
  AND pi.platform_installation_id ~ '^[1-9][0-9]*$'
  AND (pi.github_app_type IN ('standard', 'lite') OR pi.github_app_type IS NULL)
  AND pi.suspended_by IS DISTINCT FROM 'migration-0205-github-dedup'
  AND NOT (
    COALESCE(pi.metadata, '{}'::jsonb)
    ?| ARRAY['github_dedup', 'pending_approval', 'completed_installation']
  )
  AND pi.integration_status = 'active'
  AND pi.suspended_at IS NULL
  AND pi.auth_invalid_at IS NULL
  AND pi.github_disconnected_at IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM platform_integrations other
    WHERE other.id <> pi.id
      AND other.platform = 'github'
      AND (
        (
          COALESCE(other.github_app_type, 'standard') =
            COALESCE(pi.github_app_type, 'standard')
          AND other.platform_installation_id = pi.platform_installation_id
        )
        OR (
          pi.github_installation_id IS NOT NULL
          AND other.github_installation_id = pi.github_installation_id
        )
      )
  )
  AND (
    -- The linked canonical installation, when there is one, must be the
    -- active record for this exact installation identity: the Security sync
    -- Worker joins the canonical row through github_installation_id and
    -- requires it to name platform_installation_id.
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
    -- which is the same state the Worker and the runtime authorization
    -- already accept for this installation identity.
    OR (
      pi.github_installation_id IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM github_app_installations installation
        WHERE installation.installation_id = pi.platform_installation_id
          AND installation.github_app_type = COALESCE(pi.github_app_type, 'standard')
      )
    )
  );