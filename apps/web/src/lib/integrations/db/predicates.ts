import { github_app_installations, platform_integrations } from '@kilocode/db/schema';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Owner } from '../core/types';
import type { GitHubAppType } from '../platforms/github/app-selector';

/**
 * Owner scope for every `platform_integrations` query builder.
 */
export function ownerCondition(owner: Owner) {
  return owner.type === 'user'
    ? eq(platform_integrations.owned_by_user_id, owner.id)
    : eq(platform_integrations.owned_by_organization_id, owner.id);
}

export function activeCanonicalGitHubInstallation() {
  return and(
    eq(platform_integrations.integration_type, 'app'),
    isNull(platform_integrations.suspended_at),
    isNull(platform_integrations.github_disconnected_at),
    eq(github_app_installations.installation_id, platform_integrations.platform_installation_id),
    sql`${github_app_installations.github_app_type} = COALESCE(${platform_integrations.github_app_type}, 'standard')`,
    eq(github_app_installations.lifecycle_state, 'active'),
    isNull(github_app_installations.suspended_at),
    isNull(github_app_installations.auth_invalid_at),
    isNull(github_app_installations.deleted_at)
  );
}

export function reviewWorkflowGitHubConnection() {
  return and(
    activeCanonicalGitHubInstallation(),
    eq(platform_integrations.github_connection_role, 'workflow')
  );
}

/**
 * GitHub app-type scope that includes legacy rows.
 *
 * A row written before `github_app_type` existed is a Standard row, so every
 * reader that must see it passes its app type here. Writers that name an app
 * type use an exact match instead; see `exactAppTypeCondition` in
 * `platform-integrations.ts`.
 */
export function effectiveAppTypeCondition(appType: GitHubAppType) {
  return appType === 'standard'
    ? sql`(${platform_integrations.github_app_type} = 'standard' OR ${platform_integrations.github_app_type} IS NULL)`
    : eq(platform_integrations.github_app_type, 'lite');
}

/**
 * One live GitHub association of an owner, reduced to the identity of the
 * installation slot it occupies.
 */
export type GitHubInstallationSlot = {
  installationId: string | null;
  appType: GitHubAppType | null;
};

/**
 * Whether a live association of the owner occupies an installation slot that
 * the association being written must not share.
 *
 * A GitHub installation slot is the installation id together with the app
 * type, which is what `github_app_installations` keys on, what the peer
 * lookups scope by, and what the primary-association selection compares. A
 * row without an installation id occupies no slot, and a row written before
 * `github_app_type` existed is a Standard row.
 *
 * Every writer that applies the organization single-installation rule calls
 * this, so the rule has one definition.
 */
export function occupiesAnotherGitHubInstallationSlot(
  existing: GitHubInstallationSlot,
  candidate: { installationId: string; appType: GitHubAppType }
): boolean {
  if (existing.installationId === null) return false;
  return (
    existing.installationId !== candidate.installationId ||
    (existing.appType ?? 'standard') !== candidate.appType
  );
}
