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
