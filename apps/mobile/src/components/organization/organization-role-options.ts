import {
  assignableOrganizationRoles,
  invitableOrganizationRoles,
  type OrganizationRole,
} from '@kilocode/app-shared/organizations';

import { i18n } from '@/i18n';

const ROLE_LABEL_KEYS = {
  owner: 'organization.members.roles.owner',
  admin: 'organization.members.roles.admin',
  member: 'organization.members.roles.member',
  billing_manager: 'organization.members.roles.billingManager',
} as const satisfies Record<OrganizationRole, string>;

export function roleLabel(role: OrganizationRole): string {
  return i18n.t(ROLE_LABEL_KEYS[role]);
}

/**
 * Which roles the caller may hand out, in the order the UI draws them.
 *
 * Both lists delegate to the shared organization role contract, which also
 * backs web's invite/member dialogs and the server's own rules: owner
 * management is reserved for owners (`assertOwnerAuthority`), and an admin
 * holds every other role. Only the organization role decides here; web's
 * Kilo staff override is deliberately not mirrored in the app, which has no
 * staff surface.
 */

/**
 * The roles the invite sheet may offer the caller. A billing manager may invite
 * only a plain member, because the invite mutation needs a billing role for a
 * plain member and organization-management authority for anything above it.
 */
export function invitableRoles(role: OrganizationRole | undefined): OrganizationRole[] {
  return invitableOrganizationRoles(role);
}

/**
 * The roles the member row offers when changing a member's role, matching the
 * web's `getAvailableRoles`. Nothing for a role that cannot change membership,
 * and no owner row for an admin, who cannot act on an owner.
 */
export function assignableMemberRoles(role: OrganizationRole | undefined): OrganizationRole[] {
  return assignableOrganizationRoles(role);
}

/**
 * The role the invite form actually submits: the selection while the caller may
 * still make it, the plain member row otherwise. A membership change underneath
 * an open form (a demotion, an account switch, a refetched organization) must not
 * leave a selection the caller can no longer assign.
 */
export function submittedInviteRole(
  role: OrganizationRole | undefined,
  selected: OrganizationRole
): OrganizationRole {
  return invitableRoles(role).some(invitable => invitable === selected) ? selected : 'member';
}
