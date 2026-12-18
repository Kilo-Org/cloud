import type { GitHubInstallationAppType } from '@kilocode/db/schema-types';
import { assertNever } from '@kilocode/db/schema-types';
import { github_app_installations, platform_integrations } from '@kilocode/db/schema';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Owner } from '../core/types';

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
export function effectiveAppTypeCondition(appType: GitHubInstallationAppType) {
  switch (appType) {
    case 'standard':
      return sql`(${platform_integrations.github_app_type} = 'standard' OR ${platform_integrations.github_app_type} IS NULL)`;
    case 'lite':
      return eq(platform_integrations.github_app_type, 'lite');
    case 'custom':
      return eq(platform_integrations.github_app_type, 'custom');
    default:
      return assertNever(appType, 'effectiveAppTypeCondition');
  }
}

/** Scope for rows that act as a built-in Kilo GitHub App rather than a custom app. */
export function builtInGitHubAppTypeCondition() {
  return sql`${platform_integrations.github_app_type} IS DISTINCT FROM 'custom'`;
}

/**
 * One live GitHub association of an owner, reduced to the identity of the
 * installation slot it occupies.
 */
export type GitHubInstallationSlot = {
  installationId: string | null;
  appType: GitHubInstallationAppType | null;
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
  candidate: { installationId: string; appType: GitHubInstallationAppType }
): boolean {
  if (existing.appType === 'custom' || candidate.appType === 'custom') return false;
  if (existing.installationId === null) return false;
  return (
    existing.installationId !== candidate.installationId ||
    (existing.appType ?? 'standard') !== candidate.appType
  );
}
