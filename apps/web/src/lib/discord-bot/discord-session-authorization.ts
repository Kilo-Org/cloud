import 'server-only';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  user_auth_provider,
} from '@kilocode/db/schema';
import type { OrganizationRole } from '@kilocode/db/schema-types';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Owner } from '@/lib/integrations/core/types';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { findEffectiveOrganizationSsoStatus } from '@kilocode/worker-utils/organization-sso';

/**
 * Organization roles whose members may start a Cloud Agent session from a
 * Discord guild. Billing managers are excluded: the role carries no code access.
 */
const SESSION_ORGANIZATION_ROLES: OrganizationRole[] = ['owner', 'admin', 'member'];

/**
 * Roles inherited from a parent organization, mirroring the organization
 * access rules used elsewhere. `member` is not inherited because
 * ORGANIZATION_PARENT_ACCESS_ROLES does not include it.
 */
const SESSION_PARENT_ORGANIZATION_ROLES: OrganizationRole[] = ['owner', 'admin'];

const parentOrganizations = alias(organizations, 'parent_organizations');
const directMemberships = organization_memberships;
const inheritedMemberships = alias(organization_memberships, 'inherited_organization_memberships');

const DISCORD_PROVIDER_CONDITION = eq(user_auth_provider.provider, 'discord');
const LINKED_USER_JOIN_CONDITION = eq(kilocode_users.id, user_auth_provider.kilo_user_id);
const DIRECT_MEMBERSHIP_JOIN_CONDITION = and(
  eq(directMemberships.organization_id, organizations.id),
  eq(directMemberships.kilo_user_id, user_auth_provider.kilo_user_id),
  inArray(directMemberships.role, SESSION_ORGANIZATION_ROLES)
);
const PARENT_ORGANIZATION_JOIN_CONDITION = and(
  eq(parentOrganizations.id, organizations.parent_organization_id),
  isNull(parentOrganizations.deleted_at)
);
const INHERITED_MEMBERSHIP_JOIN_CONDITION = and(
  eq(inheritedMemberships.organization_id, parentOrganizations.id),
  eq(inheritedMemberships.kilo_user_id, user_auth_provider.kilo_user_id),
  inArray(inheritedMemberships.role, SESSION_PARENT_ORGANIZATION_ROLES)
);

const USER_OWNER_FIELDS = {
  kiloUserId: user_auth_provider.kilo_user_id,
  linkedUserId: kilocode_users.id,
  blocked_at: kilocode_users.blocked_at,
  blocked_reason: kilocode_users.blocked_reason,
  personal_account_disabled: kilocode_users.personal_account_disabled,
  google_user_email: kilocode_users.google_user_email,
};

const ORGANIZATION_FIELDS = {
  ...USER_OWNER_FIELDS,
  organizationId: organizations.id,
  organizationDeletedAt: organizations.deleted_at,
  directMembershipRole: directMemberships.role,
  inheritedMembershipRole: inheritedMemberships.role,
};

export type DiscordSessionDenialReason =
  | 'unknown_requester'
  | 'unlinked_account'
  | 'account_unavailable'
  | 'domain_blocked'
  | 'sso_required'
  | 'not_installation_owner'
  | 'not_organization_member';

export type DiscordSessionAuthorization =
  | { authorized: true; discordUserId: string; kiloUserId: string }
  | { authorized: false; reason: DiscordSessionDenialReason; discordUserId?: string };

const LINK_ACCOUNT_MESSAGE = `Starting a Cloud Agent session from Discord needs a linked Kilo account with access to this workspace. Connect your Discord account at ${APP_URL}/connected-accounts and mention the bot again.`;
const INSTALLATION_OWNER_MESSAGE =
  'This Discord server is connected to a different Kilo account, and only its owner can start sessions from it. Use the Kilo account that owns the installation, or ask the owner to connect the installation to an organization you belong to.';
const ORGANIZATION_MEMBER_MESSAGE =
  'Your linked Kilo account is not a member of this organization. Ask an organization owner or admin to add you, then mention the bot again.';
/**
 * The refusal reply is posted in the channel, so it gives the next step and
 * names no account condition; the precise denial reason stays in the server log.
 */
const ACCOUNT_UNAVAILABLE_MESSAGE = `A Cloud Agent session cannot be started from this Discord account. Check the Discord connection of the Kilo account you use here at ${APP_URL}/connected-accounts, or contact Kilo support.`;
const SSO_REQUIRED_MESSAGE =
  'Starting a Cloud Agent session from Discord needs your organization’s SSO. Sign in through your organization’s SSO in Kilo, then mention the bot again.';

/** Reply text for each denial reason, so the guidance matches what can unblock it. */
export const DISCORD_SESSION_DENIAL_MESSAGES: Record<DiscordSessionDenialReason, string> = {
  unknown_requester: LINK_ACCOUNT_MESSAGE,
  unlinked_account: LINK_ACCOUNT_MESSAGE,
  account_unavailable: ACCOUNT_UNAVAILABLE_MESSAGE,
  domain_blocked: ACCOUNT_UNAVAILABLE_MESSAGE,
  sso_required: SSO_REQUIRED_MESSAGE,
  not_installation_owner: INSTALLATION_OWNER_MESSAGE,
  not_organization_member: ORGANIZATION_MEMBER_MESSAGE,
};

/**
 * Decide whether a Discord author may start an owner-credentialed Cloud Agent
 * session for this installation.
 *
 * The author must be linked to a Kilo account, and that account must be the
 * installation owner for user-owned installations or an active member of the
 * owning organization for organization-owned installations.
 *
 * All required relations are joined in a single query so each authorization
 * check costs one database round trip.
 */
export async function authorizeDiscordSessionRequester(
  owner: Owner,
  discordUserId: string | undefined
): Promise<DiscordSessionAuthorization> {
  if (!discordUserId) {
    return { authorized: false, reason: 'unknown_requester' };
  }

  const requesterCondition = and(
    DISCORD_PROVIDER_CONDITION,
    eq(user_auth_provider.provider_account_id, discordUserId)
  );

  if (owner.type === 'user') {
    const [row] = await db
      .select(USER_OWNER_FIELDS)
      .from(user_auth_provider)
      .leftJoin(kilocode_users, LINKED_USER_JOIN_CONDITION)
      .where(requesterCondition)
      .limit(1);
    const requester = checkLinkedRequester(row, discordUserId);
    if (!requester.ok) {
      return requester.result;
    }
    if (
      row.google_user_email &&
      (await isUserBlacklistedByDomain({ google_user_email: row.google_user_email }))
    ) {
      return { authorized: false, reason: 'domain_blocked', discordUserId };
    }
    return requester.kiloUserId === owner.id
      ? { authorized: true, discordUserId, kiloUserId: requester.kiloUserId }
      : { authorized: false, reason: 'not_installation_owner', discordUserId };
  }

  const [row] = await db
    .select(ORGANIZATION_FIELDS)
    .from(user_auth_provider)
    .leftJoin(kilocode_users, LINKED_USER_JOIN_CONDITION)
    .leftJoin(organizations, eq(organizations.id, owner.id))
    .leftJoin(directMemberships, DIRECT_MEMBERSHIP_JOIN_CONDITION)
    .leftJoin(parentOrganizations, PARENT_ORGANIZATION_JOIN_CONDITION)
    .leftJoin(inheritedMemberships, INHERITED_MEMBERSHIP_JOIN_CONDITION)
    .where(requesterCondition)
    .limit(1);
  const requester = checkLinkedRequester(row, discordUserId);
  if (!requester.ok) {
    return requester.result;
  }
  if (
    row.google_user_email &&
    (await isUserBlacklistedByDomain({ google_user_email: row.google_user_email }))
  ) {
    return { authorized: false, reason: 'domain_blocked', discordUserId };
  }

  const organizationIsLive = row.organizationId !== null && row.organizationDeletedAt === null;
  const isMember =
    organizationIsLive &&
    (row.directMembershipRole !== null || row.inheritedMembershipRole !== null);
  if (!isMember) {
    return { authorized: false, reason: 'not_organization_member', discordUserId };
  }

  let ssoStatus: 'required' | 'not_required' | 'misconfigured';
  try {
    ssoStatus = await findEffectiveOrganizationSsoStatus(db, owner.id);
  } catch {
    return { authorized: false, reason: 'sso_required', discordUserId };
  }
  if (ssoStatus !== 'not_required') {
    return { authorized: false, reason: 'sso_required', discordUserId };
  }
  return { authorized: true, discordUserId, kiloUserId: requester.kiloUserId };
}

type LinkedRequester = {
  kiloUserId: string;
  linkedUserId: string | null;
  blocked_at: string | null;
  blocked_reason: string | null;
  personal_account_disabled: boolean | null;
  google_user_email: string | null;
};

function checkLinkedRequester(
  row: LinkedRequester | undefined,
  discordUserId: string
): { ok: true; kiloUserId: string } | { ok: false; result: DiscordSessionAuthorization } {
  if (!row || !row.linkedUserId) {
    return {
      ok: false,
      result: { authorized: false, reason: 'unlinked_account', discordUserId },
    };
  }
  if (isBlockedAccount(row) || row.personal_account_disabled) {
    return {
      ok: false,
      result: { authorized: false, reason: 'account_unavailable', discordUserId },
    };
  }
  return { ok: true, kiloUserId: row.kiloUserId };
}
