// Canonical organization role values. The web validator's OrganizationRoleSchema
// (packages/web-shared/src/lib/organizations/organization-types.ts, a
// z.enum(ORGANIZATION_ROLES)), @kilocode/db/schema-types, and
// @kilocode/uts-contracts derive from or re-export this list and type directly.
export const ORGANIZATION_ROLES = ['owner', 'admin', 'member', 'billing_manager'] as const;
export type OrganizationRole = (typeof ORGANIZATION_ROLES)[number];

/**
 * Organization roles whose members may access organization code/session
 * surfaces such as Discord sessions, bot grants, factory workflows, work-grant
 * automation, and webhook triggers. Billing managers are excluded: the role
 * carries no code access.
 */
export const ORGANIZATION_SESSION_ACCESS_ROLES = [
  'owner',
  'admin',
  'member',
] as const satisfies readonly OrganizationRole[];

/**
 * Organization roles permitted to act in an AI attribution organization. Narrower
 * than {@link ORGANIZATION_SESSION_ACCESS_ROLES}: non-member staff roles such as
 * `admin` and `billing_manager` never stand in for the attribution Worker's own check.
 */
export const ATTRIBUTION_ORGANIZATION_ROLES = [
  'owner',
  'member',
] as const satisfies readonly OrganizationRole[];
export type AttributionOrganizationRole = (typeof ATTRIBUTION_ORGANIZATION_ROLES)[number];

export function isAttributionOrganizationRole(
  role: OrganizationRole | undefined
): role is AttributionOrganizationRole {
  return ATTRIBUTION_ORGANIZATION_ROLES.some(allowed => allowed === role);
}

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

export function canManageOrganization(role: OrganizationRole | undefined): boolean {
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
 * Audit logs are an Enterprise-only owner surface: customer members must hold
 * the owner role (not billing_manager), and the organization must be on the
 * enterprise plan. Callers that admit support grants keep their own grant check
 * and apply this rule for the plan gate.
 */
export function canViewOrganizationAuditLogs(
  role: OrganizationRole | undefined,
  plan: 'teams' | 'enterprise' | undefined
): boolean {
  return canManageOrganizationOwners(role) && plan === 'enterprise';
}

/**
 * Ported from web's `canManageBilling`
 * (components/organizations/subscription/utils.ts) and mobile's
 * `isMoneyRole` (lib/hooks/use-organization-queries.ts) — both had the
 * identical `role === 'owner' || role === 'billing_manager'` check; `admin`
 * was added because admins hold the same authority as owners.
 *
 * Kilo staff (`options.isKiloAdmin`) override the role check, matching the
 * staff-console override convention of {@link invitableOrganizationRoles} and
 * {@link assignableOrganizationRoles}. Only pass `isKiloAdmin` for UI that the
 * backing server procedures also admit for staff; gates on billing-role-only
 * queries must call this with the role alone.
 */
export function canManageOrganizationBilling(
  role: OrganizationRole | undefined,
  options: { isKiloAdmin?: boolean } = {}
): boolean {
  if (options.isKiloAdmin) {
    return true;
  }
  return ORGANIZATION_BILLING_ROLES.some(allowed => allowed === role);
}

const ORGANIZATION_ROLES_EXCLUDING_OWNER: readonly OrganizationRole[] = ORGANIZATION_ROLES.filter(
  role => role !== 'owner'
);

/**
 * Roles the caller may offer when inviting a member. Owners (and Kilo staff,
 * through the staff-console override) may invite any role; admins may invite
 * every role except owner; billing managers may invite only plain members;
 * members and unknown callers receive no options.
 */
export function invitableOrganizationRoles(
  role: OrganizationRole | undefined,
  options: { isKiloAdmin?: boolean } = {}
): OrganizationRole[] {
  if (options.isKiloAdmin || canManageOrganizationOwners(role)) {
    return [...ORGANIZATION_ROLES];
  }
  if (canManageOrganization(role)) {
    return [...ORGANIZATION_ROLES_EXCLUDING_OWNER];
  }
  if (canManageOrganizationBilling(role)) {
    return ['member'];
  }
  return [];
}

/**
 * Roles the caller may assign when changing an existing member's role. Owners
 * (and Kilo staff, through the staff-console override) may assign any role;
 * admins may assign every role except owner; nobody else may change roles.
 */
export function assignableOrganizationRoles(
  role: OrganizationRole | undefined,
  options: { isKiloAdmin?: boolean } = {}
): OrganizationRole[] {
  if (options.isKiloAdmin || canManageOrganizationOwners(role)) {
    return [...ORGANIZATION_ROLES];
  }
  if (canManageOrganization(role)) {
    return [...ORGANIZATION_ROLES_EXCLUDING_OWNER];
  }
  return [];
}

/** Canonical web display labels for every organization role. */
export const ORGANIZATION_ROLE_LABELS = {
  owner: 'Owner',
  admin: 'Admin',
  member: 'Member',
  billing_manager: 'Billing Manager',
} as const satisfies Record<OrganizationRole, string>;
