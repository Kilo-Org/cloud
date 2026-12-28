import {
  isOrganizationOnlyGithubAppPermissions,
  type GithubAppPermissionLevel,
} from '@kilocode/sts-contracts';
import type { GithubAppTokenGrant } from '../policy/schema';

/** Omitted request fields take the grant's full list; nothing is widened. */
export type GithubAppTokenGrantRequest = {
  repositories?: string[];
  permissions?: Record<string, GithubAppPermissionLevel>;
};

/** Write needs write, read accepts read or write, unlisted is denied; metadata read is implicit only for revocation. */
export function isGithubAppPermissionAllowed(
  allowed: Readonly<Record<string, GithubAppPermissionLevel | undefined>>,
  name: string,
  level: GithubAppPermissionLevel,
  allowImplicitMetadataRead = false
): boolean {
  if (allowImplicitMetadataRead && name === 'metadata' && level === 'read') return true;
  const granted = allowed[name];
  return granted !== undefined && (level === 'read' || granted === 'write');
}

/** Repository names compare without case and canonicalize to the grant's spelling. */
export function narrowGithubAppTokenGrant(
  grant: GithubAppTokenGrant,
  request: GithubAppTokenGrantRequest,
  allowImplicitMetadataRead = false
): { repositories: string[]; permissions: Record<string, GithubAppPermissionLevel> } | null {
  const listed = new Map(grant.repositories.map(name => [name.toLowerCase(), name]));
  const repositories: string[] = [];
  for (const name of request.repositories ?? grant.repositories) {
    const canonical = listed.get(name.toLowerCase());
    if (canonical === undefined) return null;
    repositories.push(canonical);
  }
  const permissions: Record<string, GithubAppPermissionLevel> = {};
  for (const [name, level] of Object.entries(request.permissions ?? grant.permissions)) {
    if (!isGithubAppPermissionAllowed(grant.permissions, name, level, allowImplicitMetadataRead))
      return null;
    permissions[name] = level;
  }
  if (Object.keys(permissions).length === 0) return null;
  // During alarm revocation revalidation (`allowImplicitMetadataRead === true`), an org-only
  // token minted with zero repository permissions records `repositories: []` and stays covered
  // as long as the installation still grants those org-only permissions.
  const allowEmptyOrgOnlyRepositories =
    allowImplicitMetadataRead &&
    request.repositories !== undefined &&
    request.repositories.length === 0 &&
    isOrganizationOnlyGithubAppPermissions(permissions);
  if (repositories.length === 0 && !allowEmptyOrgOnlyRepositories) return null;
  return { repositories, permissions };
}

/** One grant with its repositories pre-lowercased, built once per workload and sweep. */
export type PreparedGithubAppTokenGrant = {
  readonly grant: GithubAppTokenGrant;
  readonly repositories: ReadonlySet<string>;
};

/** Grants grouped by installation, with repository lookup sets built once. */
export type PreparedGithubAppTokenGrants = ReadonlyMap<
  string,
  readonly PreparedGithubAppTokenGrant[]
>;

/** Builds the per-workload grant grouping used by the revocation sweep. */
export function prepareGithubAppTokenGrants(
  grants: readonly GithubAppTokenGrant[]
): PreparedGithubAppTokenGrants {
  const byInstallation = new Map<string, PreparedGithubAppTokenGrant[]>();
  for (const grant of grants) {
    const repositories = new Set<string>();
    for (const name of grant.repositories) repositories.add(name.toLowerCase());
    const prepared: PreparedGithubAppTokenGrant = { grant, repositories };
    const existing = byInstallation.get(grant.installation);
    if (existing === undefined) byInstallation.set(grant.installation, [prepared]);
    else existing.push(prepared);
  }
  return byInstallation;
}

function preparedGithubAppTokenGrantCovers(
  prepared: PreparedGithubAppTokenGrant,
  repositories: readonly string[],
  permissions: Readonly<Record<string, GithubAppPermissionLevel | undefined>>,
  allowImplicitMetadataRead: boolean
): boolean {
  for (const name of repositories) {
    if (!prepared.repositories.has(name.toLowerCase())) return false;
  }
  let permissionCount = 0;
  for (const name in permissions) {
    if (!Object.prototype.hasOwnProperty.call(permissions, name)) continue;
    const level = permissions[name];
    if (
      level === undefined ||
      !isGithubAppPermissionAllowed(
        prepared.grant.permissions,
        name,
        level,
        allowImplicitMetadataRead
      )
    ) {
      return false;
    }
    permissionCount += 1;
  }
  if (permissionCount === 0) return false;
  return (
    repositories.length > 0 ||
    (allowImplicitMetadataRead && isOrganizationOnlyGithubAppPermissions(permissions))
  );
}

/**
 * Sweep coverage check with the same semantics as `selectGithubAppTokenGrant(..., true)`:
 * repositories compare case-insensitively, `metadata:read` is implicit only during revocation,
 * org-only empty repository sets stay covered, empty permissions deny, and grants never union.
 */
export function isGithubAppTokenGrantCovered(
  grants: readonly PreparedGithubAppTokenGrant[] | undefined,
  repositories: readonly string[],
  permissions: Readonly<Record<string, GithubAppPermissionLevel | undefined>>,
  allowImplicitMetadataRead = true
): boolean {
  if (grants === undefined || grants.length === 0) return false;
  for (const grant of grants) {
    if (
      preparedGithubAppTokenGrantCovers(grant, repositories, permissions, allowImplicitMetadataRead)
    ) {
      return true;
    }
  }
  return false;
}

/** Multi-entry policies bind to one grant and require explicit repositories; never a union. */
export function selectGithubAppTokenGrant(
  grants: readonly GithubAppTokenGrant[],
  request: GithubAppTokenGrantRequest,
  allowImplicitMetadataRead = false
): {
  grant: GithubAppTokenGrant;
  repositories: string[];
  permissions: Record<string, GithubAppPermissionLevel>;
} | null {
  if (grants.length === 1) {
    const only = grants[0];
    if (only === undefined) return null;
    const narrowed = narrowGithubAppTokenGrant(only, request, allowImplicitMetadataRead);
    return narrowed === null ? null : { grant: only, ...narrowed };
  }
  if (request.repositories === undefined) return null;
  for (const grant of grants) {
    const narrowed = narrowGithubAppTokenGrant(grant, request, allowImplicitMetadataRead);
    if (narrowed !== null) return { grant, ...narrowed };
  }
  return null;
}
