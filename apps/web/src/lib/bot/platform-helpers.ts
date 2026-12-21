import { type PlatformIdentity } from '@/lib/bot-identity';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { eq, and, isNull, or, sql } from 'drizzle-orm';
import {
  kilocode_users,
  platform_integrations,
  type OrganizationRole,
  type PlatformIntegration,
  type User,
} from '@kilocode/db';
import { ORGANIZATION_SESSION_ACCESS_ROLES } from '@kilocode/app-shared/organizations';
import { findOrganizationMemberRole } from '@kilocode/worker-utils/account-access';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isPlatformIntegrationHealthy } from '@/lib/integrations/core/health';

export const BOT_ACCESS_ORGANIZATION_ROLES: readonly OrganizationRole[] =
  ORGANIZATION_SESSION_ACCESS_ROLES;

type BotUserAvailability = Pick<
  User,
  'blocked_at' | 'blocked_reason' | 'personal_account_disabled'
>;

export function isBotUserAccountAvailable(user: BotUserAvailability): boolean {
  return !isBlockedAccount(user) && !user.personal_account_disabled;
}

function isAvailableForBot(integration: PlatformIntegration): boolean {
  if (!isPlatformIntegrationHealthy(integration)) {
    return false;
  }

  return integration.platform !== 'github' || integration.github_connection_role === 'workflow';
}

export class PlatformIntegrationUnavailableError extends Error {
  constructor(platformIntegrationId: string) {
    super(`Platform integration ${platformIntegrationId} is unavailable`);
    this.name = 'PlatformIntegrationUnavailableError';
  }
}

export class PlatformIntegrationNotFoundError extends Error {
  constructor(platformIntegrationId: string) {
    super(`Could not find platform integration ${platformIntegrationId}`);
    this.name = 'PlatformIntegrationNotFoundError';
  }
}

/**
 * Look up the platform integration row for a given identity.
 * Platform-agnostic: queries by identity.platform + identity.teamId.
 */
export async function getPlatformIntegration(identity: PlatformIdentity) {
  const integrations = await db
    .select()
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, identity.platform),
        identity.platform === 'github'
          ? eq(platform_integrations.github_connection_role, 'workflow')
          : undefined,
        eq(platform_integrations.platform_installation_id, identity.teamId),
        identity.platform === 'github'
          ? identity.githubAppType === 'lite'
            ? eq(platform_integrations.github_app_type, 'lite')
            : or(
                eq(platform_integrations.github_app_type, 'standard'),
                isNull(platform_integrations.github_app_type)
              )
          : undefined
      )
    )
    .limit(identity.platform === 'github' ? 2 : 1);

  const integration = integrations.length === 1 ? integrations[0] : undefined;
  return integration && isAvailableForBot(integration) ? integration : null;
}

export function startBotAccessOrganizationRoleLookup(
  integration: PlatformIntegration,
  kiloUserId: string
): Promise<OrganizationRole | null> | undefined {
  if (!integration.owned_by_organization_id) {
    return undefined;
  }
  return findOrganizationMemberRole(db, integration.owned_by_organization_id, kiloUserId);
}

export async function canKiloUserAccessPlatformIntegration(
  integration: PlatformIntegration,
  kiloUserId: string,
  user?: BotUserAvailability,
  organizationRoleLookup?: Promise<OrganizationRole | null>
): Promise<boolean> {
  if (!integration.owned_by_organization_id && !integration.owned_by_user_id) {
    return false;
  }

  if (user) {
    if (!isBotUserAccountAvailable(user)) {
      return false;
    }
  } else {
    const [account] = await db
      .select({
        blocked_at: kilocode_users.blocked_at,
        blocked_reason: kilocode_users.blocked_reason,
        personal_account_disabled: kilocode_users.personal_account_disabled,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, kiloUserId))
      .limit(1);
    if (!account || !isBotUserAccountAvailable(account)) {
      return false;
    }
  }

  if (integration.owned_by_organization_id) {
    const roleLookup =
      organizationRoleLookup ??
      findOrganizationMemberRole(db, integration.owned_by_organization_id, kiloUserId);
    const role = await roleLookup;
    return role !== null && BOT_ACCESS_ORGANIZATION_ROLES.includes(role);
  }

  return integration.owned_by_user_id === kiloUserId;
}

export async function getPlatformIntegrationById(platformIntegrationId: string) {
  const [integration] = await db
    .select()
    .from(platform_integrations)
    .where(eq(platform_integrations.id, platformIntegrationId))
    .limit(1);

  if (!integration) {
    throw new PlatformIntegrationNotFoundError(platformIntegrationId);
  }

  if (!isAvailableForBot(integration)) {
    throw new PlatformIntegrationUnavailableError(platformIntegrationId);
  }

  return integration;
}

export async function getPlatformIntegrationByBotUserId(
  platform: string,
  botUserId: string | undefined
) {
  if (!botUserId) return null;

  const [integration] = await db
    .select()
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, platform),
        eq(sql<string>`${platform_integrations.metadata}->>'bot_user_id'`, botUserId)
      )
    )
    .limit(1);

  return integration && isAvailableForBot(integration) ? integration : null;
}
