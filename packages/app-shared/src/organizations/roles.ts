// Canonical organization role values. The web validator's OrganizationRoleSchema
// (packages/web-shared/src/lib/organizations/organization-types.ts, a
// z.enum(ORGANIZATION_ROLES)), @kilocode/db/schema-types, and
// @kilocode/uts-contracts derive from or re-export this list and type directly.
export const ORGANIZATION_ROLES = ['owner', 'admin', 'member', 'billing_manager'] as const;
export type OrganizationRole = (typeof ORGANIZATION_ROLES)[number];

/** Rank of each role in the precedence below; a canonical role with no rank fails typecheck. */
const ORGANIZATION_ROLE_RANK = {
  owner: 0,
  admin: 1,
  billing_manager: 2,
  member: 3,
} as const satisfies Record<OrganizationRole, number>;

/**
 * Precedence when a caller holds more than one role for the same organization,
 * for example a direct `member` row and an `owner` row on the parent. The first
 * matching role wins.
 */
export const ORGANIZATION_ROLE_PRIORITY: readonly OrganizationRole[] = [...ORGANIZATION_ROLES].sort(
  (a, b) => ORGANIZATION_ROLE_RANK[a] - ORGANIZATION_ROLE_RANK[b]
);

/**
 * Roles with organization-management authority. `admin` matches `owner`
 * everywhere except owner management, which {@link canManageOrganizationOwners}
 * reserves for owners.
 */
export const ORGANIZATION_MANAGE_ROLES = [
  'owner',
  'admin',
] as const satisfies readonly OrganizationRole[];

/**
 * Roles that may manage organization billing. Admins are included because they
 * hold the same authority as owners here.
 */
export const ORGANIZATION_BILLING_ROLES = [
  'owner',
  'admin',
  'billing_manager',
] as const satisfies readonly OrganizationRole[];

// Parent access is separate from billing scope so billing changes cannot widen child inheritance.
export const ORGANIZATION_PARENT_ACCESS_ROLES = [
  'owner',
  'admin',
  'billing_manager',
] as const satisfies readonly OrganizationRole[];

/**
 * Membership roles that receive an organization-scope spend alert: the
 * organization's owners and its billing managers. This is deliberately
 * narrower than {@link ORGANIZATION_BILLING_ROLES}: an `admin` may edit
 * billing settings but carries no billing duty, so it is not a recipient.
 *
 * `owner` is listed so a co-owner — and the owner of an OSS-sponsored
 * organization whose `created_by_kilo_user_id` is null while the sponsor's
 * membership role is `owner` — still receives. The recipient query also reads
 * `organizations.created_by_kilo_user_id`, so an owner whose membership role is
 * `member` (or who has no membership row at all) receives too; the `UNION`
 * collapses a user who appears in both sets.
 */
export const ORGANIZATION_SPEND_ALERT_RECIPIENT_ROLES = [
  'owner',
  'billing_manager',
] as const satisfies readonly OrganizationRole[];

export function canManageOrganization(
  role: OrganizationRole | undefined
): role is (typeof ORGANIZATION_MANAGE_ROLES)[number] {
  return ORGANIZATION_MANAGE_ROLES.some(allowed => allowed === role);
}

/**
 * Owner management — granting the owner role, or acting on an existing owner's
 * membership or pending owner invitation — is reserved for owners. Admins are
 * excluded so they can neither appoint an owner nor strip the last one.
 *
 * Mirrors `assertOwnerAuthority` in
 * apps/web/src/routers/organizations/organization-members-router.ts; keep the
 * two in sync so the UI does not offer actions the server rejects.
 */
export function canManageOrganizationOwners(role: OrganizationRole | undefined): boolean {
  return role === 'owner';
}

/**
 * Ported from web's `canManageBilling`
 * (components/organizations/subscription/utils.ts) and mobile's
 * `isMoneyRole` (lib/hooks/use-organization-queries.ts) — both had the
 * identical `role === 'owner' || role === 'billing_manager'` check; `admin`
 * was added because admins hold the same authority as owners.
 */
export function canManageOrganizationBilling(role: OrganizationRole | undefined): boolean {
  return ORGANIZATION_BILLING_ROLES.some(allowed => allowed === role);
}

/**
 * The owner/admin subset shared by browser inherited memberships, credential
 * management, authority notifications and billing-only surfaces. Derived from
 * the canonical vocabulary so these contracts stay in lockstep with it.
 */
export const ORGANIZATION_OWNER_ADMIN_ROLES = [
  'owner',
  'admin',
] as const satisfies readonly OrganizationRole[];

/**
 * The owner/member subset carried by attribution claims and internal bot keys.
 */
export const ORGANIZATION_OWNER_MEMBER_ROLES = [
  'owner',
  'member',
] as const satisfies readonly OrganizationRole[];

/**
 * Roles a runtime authorization may delegate: direct membership roles other
 * than billing-only managers.
 */
export const ORGANIZATION_RUNTIME_ROLES = [
  'owner',
  'admin',
  'member',
] as const satisfies readonly OrganizationRole[];

/**
 * Whether `role` may invite a new member with `invitedRole`. Owners and Kilo
 * staff may invite any role, admins may invite every role except owner, and
 * billing managers may invite plain members only. Members and absent roles may
 * invite nobody.
 */
export function canInviteOrganizationRole(
  role: OrganizationRole | undefined,
  invitedRole: OrganizationRole,
  isKiloAdmin = false
): boolean {
  if (isKiloAdmin || canManageOrganizationOwners(role)) return true;
  if (canManageOrganization(role)) return invitedRole !== 'owner';
  return canManageOrganizationBilling(role) && invitedRole === 'member';
}

/**
 * Whether `role` may assign `targetRole` to an existing member. Owners and Kilo
 * staff may assign any role, while admins may assign every role except owner;
 * billing managers, members and absent roles may assign nothing.
 */
export function canAssignOrganizationRole(
  role: OrganizationRole | undefined,
  targetRole: OrganizationRole,
  isKiloAdmin = false
): boolean {
  if (isKiloAdmin || canManageOrganizationOwners(role)) return true;
  return canManageOrganization(role) && targetRole !== 'owner';
}

/** Roles the invite UI offers `role`, in canonical UI order. */
export function inviteOrganizationRoles(
  role: OrganizationRole | undefined,
  isKiloAdmin = false
): OrganizationRole[] {
  return ORGANIZATION_ROLES.filter(invitedRole =>
    canInviteOrganizationRole(role, invitedRole, isKiloAdmin)
  );
}

/** Roles the member-role UI offers `role`, in canonical UI order. */
export function assignOrganizationRoles(
  role: OrganizationRole | undefined,
  isKiloAdmin = false
): OrganizationRole[] {
  return ORGANIZATION_ROLES.filter(targetRole =>
    canAssignOrganizationRole(role, targetRole, isKiloAdmin)
  );
}

// No shared role-label map: web's getRoleLabel (organization-shared-utils.tsx)
// has no billing_manager case (falls through its switch default to 'Member'),
// while mobile's ROLE_LABEL (member-row.tsx) renders 'Billing manager' for
// that role, and web's other role-label maps (InviteMemberDialog.tsx,
// MemberRoleDropdown.tsx) render 'Billing Manager' (capital M). Three
// different renderings for the same role — not shareable. owner/member
// labels agree ('Owner'/'Member' everywhere) but a partial Record<OrganizationRole, string>
// isn't a meaningful export, so nothing is shared here.
