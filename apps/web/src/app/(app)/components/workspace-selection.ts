import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { isSidebarFooterRoute } from './sidebar-footer-routes';

type WorkspaceMembership = {
  organizationId: string;
  organizationName: string;
  role: OrganizationRole;
};

export type WorkspaceOrganization = WorkspaceMembership & {
  inheritedChildren?: WorkspaceOrganization[];
};

export function partitionWorkspaceOrganizations<T extends WorkspaceOrganization>(
  organizations: readonly T[]
): {
  inheritedChildren: WorkspaceMembership[];
  visibleOrganizations: T[];
} {
  const inheritedChildren = organizations.flatMap(org => org.inheritedChildren ?? []);
  const inheritedChildIds = new Set(inheritedChildren.map(child => child.organizationId));
  return {
    inheritedChildren,
    visibleOrganizations: organizations.filter(org => !inheritedChildIds.has(org.organizationId)),
  };
}

/**
 * Resolve the active workspace from direct and inherited-child memberships.
 * Returns undefined for a missing context or an organization the user does not
 * belong to; callers decide how to label an unresolved organization context.
 */
export function resolveActiveWorkspaceOrganization<T extends WorkspaceOrganization>(
  organizations: readonly T[],
  organizationId: string | null | undefined
): WorkspaceMembership | undefined {
  if (!organizationId) return undefined;
  const { inheritedChildren, visibleOrganizations } =
    partitionWorkspaceOrganizations(organizations);
  return (
    inheritedChildren.find(org => org.organizationId === organizationId) ??
    visibleOrganizations.find(org => org.organizationId === organizationId)
  );
}

export function getDefaultWorkspaceOrganization<T extends WorkspaceMembership>(
  organizations: readonly T[] | undefined
): T | undefined {
  // organizations.listSidebar already returns memberships in defaultOrganizationOrderBy
  // order, so the first entry is the canonical default used by redirects too.
  return organizations?.[0];
}

export function shouldUseDefaultOrganizationForFooterRoute({
  currentOrganizationId,
  personalAccountDisabled,
  pathname,
}: {
  currentOrganizationId: string | null | undefined;
  personalAccountDisabled: boolean;
  pathname: string;
}): boolean {
  return personalAccountDisabled && !currentOrganizationId && isSidebarFooterRoute(pathname);
}
