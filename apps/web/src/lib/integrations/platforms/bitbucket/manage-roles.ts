import type { OrganizationRole } from '@kilocode/app-shared/organizations';

/**
 * Roles that may connect, change or disconnect an organization's Bitbucket
 * integration and configure its Code Reviewer. This is the `canManage` the
 * status reads send to the clients, so the controls a role is shown and the
 * writes the server accepts from it stay the same set. An `admin` is not in it.
 */
export const BITBUCKET_MANAGE_ROLES = [
  'owner',
  'billing_manager',
] as const satisfies readonly OrganizationRole[];

export function canManageBitbucket(role: OrganizationRole | undefined): boolean {
  return BITBUCKET_MANAGE_ROLES.some(allowed => allowed === role);
}
