import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  kilocode_users,
  kiloclaw_instances,
  organizations,
  organization_memberships,
} from '@kilocode/db/schema';
import {
  BOT_EMAIL_DOMAIN,
  WEBHOOK_BOT_TYPE,
  productBotDisplayName,
  productBotUserEmail,
  productBotUserId,
} from '@kilocode/uts-contracts';
import { isBlockedAccount, provisionBotUserForOrg } from '@kilocode/worker-utils/account-access';
import {
  activeMembershipAccountCondition,
  hasOrganizationAccess,
  liveOrganizationCondition,
  organizationMembershipJoinCondition,
} from '@kilocode/worker-utils/organization-membership';
import { eq, and, isNull } from 'drizzle-orm';

export { getWorkerDb, type WorkerDb };

export type UserForToken = Pick<
  typeof kilocode_users.$inferSelect,
  'id' | 'blocked_at' | 'blocked_reason' | 'api_token_pepper'
>;

export type BotUserForToken = {
  id: string;
  api_token_pepper: string;
  blocked_at: string | null;
  blocked_reason: string | null;
};

export function generateBotUserId(organizationId: string): string {
  return productBotUserId(organizationId, WEBHOOK_BOT_TYPE);
}

export function generateBotUserEmail(organizationId: string): string {
  return productBotUserEmail(organizationId, WEBHOOK_BOT_TYPE);
}

/**
 * Resolve a kiloclaw_instances.id to its sandbox_id, returning null if the
 * instance is missing, destroyed, or not owned by the given user. Used by
 * the webhook-to-chat delivery path to translate a stored trigger config
 * (which holds the instance UUID) into the sandboxId expected by kilo-chat.
 *
 * The userId filter is defense-in-depth: kilo-chat enforces ownership on
 * the post path too, but scoping here means a stale or cross-user
 * instanceId returns a clean "instance not found" instead of resolving to
 * a different user's sandbox and failing downstream with a misleading
 * forbidden.
 */
export async function findActiveSandboxIdForInstance(
  db: WorkerDb,
  instanceId: string,
  userId: string
): Promise<string | null> {
  const rows = await db
    .select({ sandbox_id: kiloclaw_instances.sandbox_id })
    .from(kiloclaw_instances)
    .where(
      and(
        eq(kiloclaw_instances.id, instanceId),
        eq(kiloclaw_instances.user_id, userId),
        isNull(kiloclaw_instances.destroyed_at)
      )
    )
    .limit(1);
  return rows[0]?.sandbox_id ?? null;
}

export async function findUserForToken(db: WorkerDb, userId: string): Promise<UserForToken | null> {
  const rows = await db
    .select({
      id: kilocode_users.id,
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
      api_token_pepper: kilocode_users.api_token_pepper,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId))
    .limit(1);

  return rows[0] ?? null;
}

export async function organizationExists(db: WorkerDb, orgId: string): Promise<boolean> {
  const rows = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.id, orgId), liveOrganizationCondition(organizations)))
    .limit(1);

  return rows.length > 0;
}

export type CreatorExecutionAuthorization = {
  user: UserForToken | null;
  isDirectMember: boolean;
};

/**
 * Resolve organization existence, the creator user's state, and direct organization membership
 * in a single query so creator-execution token minting performs one Postgres round trip.
 * Returns null when the active organization does not exist.
 */
export async function findCreatorExecutionAuthorization(
  db: WorkerDb,
  orgId: string,
  userId: string
): Promise<CreatorExecutionAuthorization | null> {
  const rows = await db
    .select({
      userId: kilocode_users.id,
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
      api_token_pepper: kilocode_users.api_token_pepper,
      membershipId: organization_memberships.id,
    })
    .from(organizations)
    .leftJoin(kilocode_users, eq(kilocode_users.id, userId))
    .leftJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        organizationIdColumn: organizations.id,
        kiloUserId: userId,
      })
    )
    .where(and(eq(organizations.id, orgId), liveOrganizationCondition(organizations)))
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  return {
    user: row.userId
      ? {
          id: row.userId,
          blocked_at: row.blocked_at,
          blocked_reason: row.blocked_reason,
          api_token_pepper: row.api_token_pepper,
        }
      : null,
    isDirectMember: row.membershipId != null,
  };
}

export function isDirectOrgMember(db: WorkerDb, orgId: string, userId: string): Promise<boolean> {
  return hasOrganizationAccess(db, { organizationId: orgId, kiloUserId: userId });
}

const botUserIsBotCondition = eq(kilocode_users.is_bot, true);
const membershipOrganizationJoinCondition = eq(
  organization_memberships.organization_id,
  organizations.id
);
const botMembershipAccountCondition = activeMembershipAccountCondition(organization_memberships);
const liveOrganizationsCondition = liveOrganizationCondition(organizations);

export type BotUserForOrgState = {
  user: {
    id: string;
    api_token_pepper: string | null;
    blocked_at: string | null;
    blocked_reason: string | null;
  } | null;
  isMember: boolean;
};

/**
 * Resolve organization existence, the webhook bot user's state, and its direct organization
 * membership in a single query so steady-state token minting performs one Postgres round trip.
 * Returns null when the active organization does not exist.
 */
export async function findBotUserForOrgState(
  db: WorkerDb,
  orgId: string
): Promise<BotUserForOrgState | null> {
  const botId = generateBotUserId(orgId);
  const rows = await db
    .select({
      userId: kilocode_users.id,
      api_token_pepper: kilocode_users.api_token_pepper,
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
      membershipId: organization_memberships.id,
    })
    .from(organizations)
    .leftJoin(kilocode_users, and(eq(kilocode_users.id, botId), botUserIsBotCondition))
    .leftJoin(
      organization_memberships,
      and(
        membershipOrganizationJoinCondition,
        eq(organization_memberships.kilo_user_id, botId),
        botMembershipAccountCondition
      )
    )
    .where(and(eq(organizations.id, orgId), liveOrganizationsCondition))
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  return {
    user:
      row.userId != null
        ? {
            id: row.userId,
            api_token_pepper: row.api_token_pepper,
            blocked_at: row.blocked_at,
            blocked_reason: row.blocked_reason,
          }
        : null,
    isMember: row.membershipId != null,
  };
}

export async function ensureBotUserForOrg(db: WorkerDb, orgId: string): Promise<BotUserForToken> {
  const botId = generateBotUserId(orgId);
  const botEmail = generateBotUserEmail(orgId);

  const state = await findBotUserForOrgState(db, orgId);
  if (!state) {
    throw new Error(`Organization not found: ${orgId}`);
  }
  if (state.user && isBlockedAccount(state.user)) {
    throw new Error('Webhook bot user is blocked');
  }
  if (
    state.user &&
    state.isMember &&
    state.user.api_token_pepper != null &&
    state.user.api_token_pepper.trim().length > 0
  ) {
    return {
      id: state.user.id,
      api_token_pepper: state.user.api_token_pepper,
      blocked_at: state.user.blocked_at,
      blocked_reason: state.user.blocked_reason,
    };
  }

  const { user } = await provisionBotUserForOrg(db, {
    organizationId: orgId,
    identity: {
      id: botId,
      email: botEmail,
      displayName: productBotDisplayName(WEBHOOK_BOT_TYPE),
      emailDomain: BOT_EMAIL_DOMAIN,
    },
    blockedMessage: () => 'Webhook bot user is blocked',
    backfillNullPepper: true,
  });

  if (user.api_token_pepper == null || user.api_token_pepper.trim().length === 0) {
    throw new Error(`Webhook bot user ${user.id} has no API token pepper`);
  }

  return {
    id: user.id,
    api_token_pepper: user.api_token_pepper,
    blocked_at: user.blocked_at,
    blocked_reason: user.blocked_reason,
  };
}
