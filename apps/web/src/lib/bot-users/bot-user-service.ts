import 'server-only';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { kilocode_users, organization_memberships, type User } from '@kilocode/db/schema';
import { eq, and, isNull, inArray, sql } from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import { logExceptInTest, errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { BotType } from './types';
import {
  ensureBotOrgMembership,
  findOrCreateBotUser as findOrCreateSharedBotUser,
  provisionBotUserForOrg,
  selectBotUserById as selectSharedBotUserById,
  type BotUserIdentity,
} from '@kilocode/worker-utils/account-access';
import { internalBotAccountIssue, type InternalBotAccountIssue } from './eligibility';
import {
  BOT_EMAIL_DOMAIN,
  generateBotUserId,
  generateBotUserEmail,
  getBotDisplayName,
  INTERNAL_BOT_SLUG_PATTERN,
  internalBotUserEmail,
  internalBotUserId,
} from './types';
/**
 * Read a bot user by id. The `is_bot` filter is part of the identity: a row
 * that holds the generated id without being a bot is not the bot user.
 */
async function selectBotUserById(id: string): Promise<User | undefined> {
  return selectSharedBotUserById(db, id);
}

/**
 * Read any user by id, without the `is_bot` filter. Only `ensureInternalBotUser`
 * uses it: that path must see a non-bot row holding the internal bot id so it
 * can raise `InternalBotUnusableError` instead of adopting it.
 */
async function selectUserById(id: string): Promise<User | undefined> {
  const [user] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, id)).limit(1);
  return user;
}

/**
 * Get the user ID of a bot for an organization
 * Returns null if bot user doesn't exist
 */
export async function getBotUserId(
  organizationId: string,
  botType: BotType
): Promise<string | null> {
  const botId = generateBotUserId(organizationId, botType);
  return (await selectBotUserById(botId))?.id ?? null;
}

export async function getUnblockedBotUserForOrg(
  organizationId: string,
  botType: BotType
): Promise<User | null> {
  const botId = generateBotUserId(organizationId, botType);
  const [bot] = await db
    .select({ user: kilocode_users })
    .from(kilocode_users)
    .innerJoin(
      organization_memberships,
      and(
        eq(organization_memberships.organization_id, organizationId),
        eq(organization_memberships.kilo_user_id, kilocode_users.id)
      )
    )
    .where(
      and(
        eq(kilocode_users.id, botId),
        eq(kilocode_users.is_bot, true),
        // Mirrors isBlockedAccount: the row is usable only while both blocked
        // columns are null.
        isNull(kilocode_users.blocked_at),
        isNull(kilocode_users.blocked_reason)
      )
    )
    .limit(1);

  return bot?.user ?? null;
}

export type BotUserOrgStatus =
  | { status: 'ready'; botUser: User }
  | { status: 'blocked'; botUserId: string };

/**
 * Batch-load bot-user readiness for a set of organizations in one query.
 * Ready means the organization's bot user exists, is unblocked, and is a member
 * of that exact organization. Blocked bots are reported separately so callers
 * can reject them without another lookup or membership write. Organizations
 * missing a bot row or a membership are omitted so callers can provision them.
 */
export async function getBotUserStatusesForOrgs(
  organizationIds: string[],
  botType: BotType
): Promise<Map<string, BotUserOrgStatus>> {
  const statuses = new Map<string, BotUserOrgStatus>();
  const uniqueOrganizationIds = [...new Set(organizationIds)];
  if (uniqueOrganizationIds.length === 0) {
    return statuses;
  }

  const botIdByOrgId = new Map(
    uniqueOrganizationIds.map(orgId => [generateBotUserId(orgId, botType), orgId])
  );
  const rows = await db
    .select({
      botUser: kilocode_users,
      membershipOrganizationId: organization_memberships.organization_id,
    })
    .from(kilocode_users)
    .leftJoin(
      organization_memberships,
      eq(organization_memberships.kilo_user_id, kilocode_users.id)
    )
    .where(
      and(eq(kilocode_users.is_bot, true), inArray(kilocode_users.id, [...botIdByOrgId.keys()]))
    );

  for (const row of rows) {
    const organizationId = botIdByOrgId.get(row.botUser.id);
    if (!organizationId) continue;

    if (isBlockedAccount(row.botUser)) {
      statuses.set(organizationId, { status: 'blocked', botUserId: row.botUser.id });
      continue;
    }

    if (row.membershipOrganizationId === organizationId) {
      statuses.set(organizationId, { status: 'ready', botUser: row.botUser });
    }
  }

  return statuses;
}

/** The OpenRouter organization id used for upstream safety identifier hashing. */
function openRouterOrgId(): string | null {
  return process.env.OPENROUTER_ORG_ID || null;
}

function botUserInsertHooks() {
  return {
    beforeBotUserInsert: (identity: BotUserIdentity) => {
      logExceptInTest('[insertBotUser] Creating bot user', { botId: identity.id });
    },
    afterBotUserInsert: (identity: BotUserIdentity) => {
      logExceptInTest('[insertBotUser] Bot user created successfully', { botId: identity.id });
    },
  };
}

function logMembershipEnsured(botUserId: string, organizationId: string, added: boolean): void {
  logExceptInTest(
    added
      ? '[ensureBotIsOrgMember] Added bot to organization'
      : '[ensureBotIsOrgMember] Bot is already an org member',
    { botUserId, organizationId }
  );
}

/**
 * Read the bot user for `identity`, creating the row when it is absent. A
 * concurrent create is recovered by re-reading the row the winner inserted.
 * `select` is the caller's by-id read, so a caller that must not filter on
 * `is_bot` keeps its unfiltered read.
 */
async function findOrCreateBotUser(
  identity: BotUserIdentity,
  select: (id: string) => Promise<User | undefined>
): Promise<{ user: User; created: boolean }> {
  return findOrCreateSharedBotUser(db, identity, {
    select,
    openRouterOrgId: openRouterOrgId(),
    ...botUserInsertHooks(),
  });
}

/**
 * Ensure bot user is a member of the organization
 * Adds membership if it doesn't exist
 */
async function ensureBotIsOrgMember(
  botUserId: string,
  organizationId: string,
  requireMemberRole = false,
  executor: Pick<typeof db, 'select' | 'insert'> = db
): Promise<void> {
  const { added } = await ensureBotOrgMembership(executor, botUserId, organizationId, {
    requireMemberRole,
    createRoleMismatchError: () =>
      new InternalBotUnusableError('Bot does not have a direct member role'),
  });
  logMembershipEnsured(botUserId, organizationId, added);
}

/**
 * Get or create a bot user for an organization and ensure it's a member
 * This is the main function to use when you need a bot user
 */
export async function ensureBotUserForOrg(organizationId: string, botType: BotType): Promise<User> {
  try {
    const botId = generateBotUserId(organizationId, botType);
    const { user: botUser } = await provisionBotUserForOrg(db, {
      organizationId,
      identity: {
        id: botId,
        email: generateBotUserEmail(organizationId, botType),
        displayName: getBotDisplayName(botType),
        emailDomain: BOT_EMAIL_DOMAIN,
      },
      openRouterOrgId: openRouterOrgId(),
      select: selectBotUserById,
      blockedMessage: id => `Cannot use blocked bot user ${id}`,
      ...botUserInsertHooks(),
      membershipEnsured: ({ botUserId, organizationId, added }) => {
        logMembershipEnsured(botUserId, organizationId, added);
      },
    });

    logExceptInTest('[ensureBotUserForOrg] Bot user is ready', { botId, organizationId });

    return botUser;
  } catch (error) {
    errorExceptInTest('[ensureBotUserForOrg] Failed to ensure bot user', {
      organizationId,
      botType,
      error,
    });
    captureException(error, {
      tags: { operation: 'ensure-bot-user' },
      extra: { organizationId, botType },
    });
    throw error;
  }
}

function internalBotUnusableMessage(id: string, issue: InternalBotAccountIssue): string {
  switch (issue) {
    case 'not-an-internal-bot-id':
    case 'not-a-bot':
      return `User ${id} exists but is not a bot`;
    case 'blocked':
      return `Bot user ${id} is blocked`;
    case 'missing-api-token-pepper':
      return `Bot user ${id} has no API token pepper`;
    case 'staff':
      return `Bot user ${id} is staff`;
    case 'wrong-email':
      return `Bot user ${id} has a different email`;
  }
}

/** The `bot-internal-<slug>` id is taken by a row that cannot be used as an internal bot. */
export class InternalBotUnusableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InternalBotUnusableError';
  }
}

/**
 * Get or create an internal bot user (`bot-internal-<slug>`) and make it a
 * `member` of the organization. Safe to call repeatedly and concurrently: an
 * existing user or membership is reused. A blocked or non-bot row with the id
 * is refused rather than re-adopted. Returns whether the user row was created.
 */
export async function ensureInternalBotUser(input: {
  slug: string;
  displayName: string;
  organizationId: string;
}): Promise<{ user: User; created: boolean }> {
  if (!INTERNAL_BOT_SLUG_PATTERN.test(input.slug)) {
    throw new Error('Invalid internal bot slug');
  }
  const id = internalBotUserId(input.slug);
  const { created } = await findOrCreateBotUser(
    {
      id,
      email: internalBotUserEmail(input.slug),
      displayName: input.displayName,
      emailDomain: BOT_EMAIL_DOMAIN,
    },
    selectUserById
  );

  // Lock the bot row and write the membership in one transaction so a concurrent
  // removal cannot retire the bot between the eligibility check and the insert.
  const user = await db.transaction(async tx => {
    const [user] = await tx
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, id))
      .for('update')
      .limit(1);
    if (!user) {
      throw new InternalBotUnusableError(`User ${id} exists but is not a bot`);
    }
    const accountIssue = internalBotAccountIssue(user);
    if (accountIssue !== null) {
      throw new InternalBotUnusableError(internalBotUnusableMessage(id, accountIssue));
    }

    await ensureBotIsOrgMember(user.id, input.organizationId, true, tx);
    return user;
  });

  return { user, created };
}

/**
 * Lists internal bots. Keep the `LIKE` pattern a SQL literal so PostgreSQL can
 * match the partial index `IDX_kilocode_users_internal_bot_id`.
 */
export async function listInternalBotUsers() {
  return db
    .select({
      id: kilocode_users.id,
      name: kilocode_users.google_user_name,
      email: kilocode_users.google_user_email,
      createdAt: kilocode_users.created_at,
      blockedAt: kilocode_users.blocked_at,
      blockedReason: kilocode_users.blocked_reason,
      organizationId: organization_memberships.organization_id,
      role: organization_memberships.role,
    })
    .from(kilocode_users)
    .leftJoin(
      organization_memberships,
      eq(organization_memberships.kilo_user_id, kilocode_users.id)
    )
    .where(sql`${kilocode_users.id} LIKE 'bot-internal-%'`)
    .orderBy(kilocode_users.id);
}
