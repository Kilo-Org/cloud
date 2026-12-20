import 'server-only';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import { kilocode_users, organization_memberships, type User } from '@kilocode/db/schema';
import { eq, and, isNull, inArray, like } from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import { logExceptInTest, errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import crypto from 'crypto';
import { isUniqueViolation } from '@/lib/db-errors';
import type { BotType } from './types';
import {
  BOT_EMAIL_DOMAIN,
  generateBotUserId,
  generateBotUserEmail,
  getBotDisplayName,
  INTERNAL_BOT_SLUG_PATTERN,
  INTERNAL_BOT_USER_ID_PREFIX,
  internalBotUserEmail,
  internalBotUserId,
} from './types';
import {
  generateOpenRouterDownstreamSafetyIdentifier,
  generateOpenRouterUpstreamSafetyIdentifier,
  generateVercelDownstreamSafetyIdentifier,
} from '@kilocode/web-shared/lib/ai-gateway/providerHash';
import { internalBotAccountIssue, type InternalBotAccountIssue } from './eligibility';

/**
 * Read a bot user by id. The `is_bot` filter is part of the identity: a row
 * that holds the generated id without being a bot is not the bot user.
 */
async function selectBotUserById(id: string): Promise<User | undefined> {
  const [bot] = await db
    .select()
    .from(kilocode_users)
    .where(and(eq(kilocode_users.id, id), eq(kilocode_users.is_bot, true)))
    .limit(1);
  return bot;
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

/** A bot is unusable while either blocked column is set. */
function isBlockedBotUser(user: Pick<User, 'blocked_at' | 'blocked_reason'>): boolean {
  return user.blocked_at !== null || user.blocked_reason !== null;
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
        // Mirrors isBlockedBotUser: the row is usable only while both blocked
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

    if (isBlockedBotUser(row.botUser)) {
      statuses.set(organizationId, { status: 'blocked', botUserId: row.botUser.id });
      continue;
    }

    if (row.membershipOrganizationId === organizationId) {
      statuses.set(organizationId, { status: 'ready', botUser: row.botUser });
    }
  }

  return statuses;
}

type BotUserIdentity = { id: string; email: string; displayName: string };

/**
 * Insert a bot user row. Shared by per-org product bots and internal bots so
 * every bot gets the same pepper, safety identifiers and billing defaults.
 */
async function insertBotUser({ id, email, displayName }: BotUserIdentity): Promise<User> {
  logExceptInTest('[insertBotUser] Creating bot user', { botId: id });

  const [botUser] = await db
    .insert(kilocode_users)
    .values({
      id,
      google_user_email: email,
      normalized_email: normalizeEmail(email),
      email_domain: BOT_EMAIL_DOMAIN,
      google_user_name: displayName,
      google_user_image_url:
        'data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iNDgiIGhlaWdodD0iNDgiIHZpZXdCb3g9IjAgMCA0OCA0OCIgZmlsbD0ibm9uZSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48Y2lyY2xlIGN4PSIyNCIgY3k9IjI0IiByPSIyNCIgZmlsbD0iIzY2NjY2NiIvPjwvc3ZnPg==', // Gray circle placeholder
      stripe_customer_id: `bot_stripe_${crypto.randomBytes(8).toString('hex')}`,
      is_bot: true,
      api_token_pepper: crypto.randomBytes(32).toString('hex'), // For JWT signing
      is_admin: false,
      auto_top_up_enabled: false,
      openrouter_upstream_safety_identifier: generateOpenRouterUpstreamSafetyIdentifier(id),
      openrouter_downstream_safety_identifier: generateOpenRouterDownstreamSafetyIdentifier(id),
      vercel_downstream_safety_identifier: generateVercelDownstreamSafetyIdentifier(id),
    })
    .returning();

  if (!botUser) {
    throw new Error(`Failed to create bot user ${id}`);
  }

  logExceptInTest('[insertBotUser] Bot user created successfully', { botId: id });
  return botUser;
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
  const existing = await select(identity.id);
  if (existing) {
    return { user: existing, created: false };
  }

  try {
    return { user: await insertBotUser(identity), created: true };
  } catch (error) {
    // A concurrent create won the insert; reuse its row.
    if (!isUniqueViolation(error)) throw error;
    const recovered = await select(identity.id);
    if (!recovered) throw error;
    return { user: recovered, created: false };
  }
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
  const membershipQuery = executor
    .select({ role: organization_memberships.role })
    .from(organization_memberships)
    .where(
      and(
        eq(organization_memberships.organization_id, organizationId),
        eq(organization_memberships.kilo_user_id, botUserId)
      )
    )
    .limit(1);
  const [existing] = await membershipQuery;

  if (existing) {
    if (requireMemberRole && existing.role !== 'member') {
      throw new InternalBotUnusableError('Bot does not have a direct member role');
    }
    logExceptInTest('[ensureBotIsOrgMember] Bot is already an org member', {
      botUserId,
      organizationId,
    });
    return;
  }

  // Add bot as organization member; a concurrent insert of the same pair is a no-op.
  const [inserted] = await executor
    .insert(organization_memberships)
    .values({
      organization_id: organizationId,
      kilo_user_id: botUserId,
      role: 'member',
    })
    .onConflictDoNothing({
      target: [organization_memberships.organization_id, organization_memberships.kilo_user_id],
    })
    .returning({ id: organization_memberships.id });
  if (requireMemberRole && !inserted) {
    const [concurrent] = await membershipQuery;
    if (concurrent?.role !== 'member') {
      throw new InternalBotUnusableError('Bot does not have a direct member role');
    }
  }

  logExceptInTest(
    inserted
      ? '[ensureBotIsOrgMember] Added bot to organization'
      : '[ensureBotIsOrgMember] Bot is already an org member',
    { botUserId, organizationId }
  );
}

/**
 * Get or create a bot user for an organization and ensure it's a member
 * This is the main function to use when you need a bot user
 */
export async function ensureBotUserForOrg(organizationId: string, botType: BotType): Promise<User> {
  try {
    const botId = generateBotUserId(organizationId, botType);
    const { user: botUser } = await findOrCreateBotUser(
      {
        id: botId,
        email: generateBotUserEmail(organizationId, botType),
        displayName: getBotDisplayName(botType),
      },
      selectBotUserById
    );

    if (isBlockedBotUser(botUser)) {
      throw new Error(`Cannot use blocked bot user ${botId}`);
    }

    await ensureBotIsOrgMember(botUser.id, organizationId);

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

/** The `bot-internal-<slug>` id is taken by a row that cannot be used as an internal bot. */
export class InternalBotUnusableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InternalBotUnusableError';
  }
}

const INTERNAL_BOT_ACCOUNT_ISSUE_MESSAGES: Record<
  InternalBotAccountIssue,
  (userId: string) => string
> = {
  'not-an-internal-bot-id': userId => `User ${userId} exists but is not a bot`,
  'not-a-bot': userId => `User ${userId} exists but is not a bot`,
  blocked: userId => `Bot user ${userId} is blocked`,
  'missing-api-token-pepper': userId => `Bot user ${userId} has no API token pepper`,
};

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
    { id, email: internalBotUserEmail(input.slug), displayName: input.displayName },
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
      throw new InternalBotUnusableError(INTERNAL_BOT_ACCOUNT_ISSUE_MESSAGES[accountIssue](id));
    }
    if (user.is_admin || user.is_super_admin) {
      throw new InternalBotUnusableError(`Bot user ${id} is staff`);
    }
    if (user.google_user_email !== internalBotUserEmail(input.slug)) {
      throw new InternalBotUnusableError(`Bot user ${id} has a different email`);
    }

    await ensureBotIsOrgMember(user.id, input.organizationId, true, tx);
    return user;
  });

  return { user, created };
}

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
    .where(like(kilocode_users.id, `${INTERNAL_BOT_USER_ID_PREFIX}%`))
    .orderBy(kilocode_users.id);
}
