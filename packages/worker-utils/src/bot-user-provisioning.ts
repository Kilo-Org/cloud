import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type * as schema from '@kilocode/db/schema';
import { kilocode_users, organization_memberships } from '@kilocode/db/schema';
import { isBlockedAccount } from '@kilocode/app-shared/auth';
import { and, eq, isNull } from 'drizzle-orm';
import {
  generateOpenRouterDownstreamSafetyIdentifier,
  generateOpenRouterUpstreamSafetyIdentifier,
  generateVercelDownstreamSafetyIdentifier,
} from './safety-identifiers';

export type BotProvisioningDb = NodePgDatabase<typeof schema>;
export type BotProvisioningExecutor = Pick<BotProvisioningDb, 'select' | 'insert'>;
export type BotUserRow = typeof kilocode_users.$inferSelect;

export type BotUserIdentity = {
  id: string;
  email: string;
  displayName: string;
  emailDomain: string;
  normalizedEmail?: string;
};

export type BotProvisioningOptions = {
  /** Explicit OpenRouter organization id used for the upstream safety identifier. */
  openRouterOrgId?: string | null;
  /**
   * Overrides how the upstream safety identifier is derived. Web passes its env-reading
   * helper so existing logging and configuration semantics stay unchanged.
   */
  resolveOpenRouterUpstreamSafetyIdentifier?: (botId: string) => string | null;
};

const BOT_AVATAR_PLACEHOLDER =
  'data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iNDgiIGhlaWdodD0iNDgiIHZpZXdCb3g9IjAgMCA0OCA0OCIgZmlsbD0ibm9uZSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48Y2lyY2xlIGN4PSIyNCIgY3k9IjI0IiByPSIyNCIgZmlsbD0iIzY2NjY2NiIvPjwvc3ZnPg==';

const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;
const MAX_ERROR_CAUSE_DEPTH = 5;

function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_ERROR_CAUSE_DEPTH; depth++) {
    if (current === null || typeof current !== 'object') return false;
    const candidate = current as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string' && SQLSTATE_PATTERN.test(candidate.code)) {
      return candidate.code === '23505';
    }
    current = candidate.cause;
  }
  return false;
}

export function generateBotApiTokenPepper(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function generateBotStripeCustomerId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return `bot_stripe_${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

export function buildBotUserInsertValues(
  identity: BotUserIdentity,
  options: BotProvisioningOptions = {}
) {
  const upstreamSafetyIdentifier = options.resolveOpenRouterUpstreamSafetyIdentifier
    ? options.resolveOpenRouterUpstreamSafetyIdentifier(identity.id)
    : generateOpenRouterUpstreamSafetyIdentifier(identity.id, options.openRouterOrgId);

  return {
    id: identity.id,
    google_user_email: identity.email,
    normalized_email: identity.normalizedEmail ?? identity.email.trim().toLowerCase(),
    email_domain: identity.emailDomain,
    google_user_name: identity.displayName,
    google_user_image_url: BOT_AVATAR_PLACEHOLDER,
    stripe_customer_id: generateBotStripeCustomerId(),
    is_bot: true,
    api_token_pepper: generateBotApiTokenPepper(),
    is_admin: false,
    auto_top_up_enabled: false,
    openrouter_upstream_safety_identifier: upstreamSafetyIdentifier,
    openrouter_downstream_safety_identifier: generateOpenRouterDownstreamSafetyIdentifier(
      identity.id
    ),
    vercel_downstream_safety_identifier: generateVercelDownstreamSafetyIdentifier(identity.id),
  };
}

export async function insertBotUser(
  db: Pick<BotProvisioningDb, 'insert'>,
  identity: BotUserIdentity,
  options: BotProvisioningOptions = {}
): Promise<BotUserRow> {
  const [botUser] = await db
    .insert(kilocode_users)
    .values(buildBotUserInsertValues(identity, options))
    .returning();
  if (!botUser) {
    throw new Error(`Failed to create bot user ${identity.id}`);
  }
  return botUser;
}

/** Bot-only by-id read: a non-bot row holding the generated id is not the bot. */
export async function findBotUserById(
  db: Pick<BotProvisioningDb, 'select'>,
  id: string
): Promise<BotUserRow | undefined> {
  const [botUser] = await db
    .select()
    .from(kilocode_users)
    .where(and(eq(kilocode_users.id, id), eq(kilocode_users.is_bot, true)))
    .limit(1);
  return botUser;
}

export async function findOrCreateBotUser(
  db: BotProvisioningDb,
  identity: BotUserIdentity,
  options: BotProvisioningOptions & {
    /** Caller-specific by-id read; defaults to the bot-only lookup. */
    select?: (id: string) => Promise<BotUserRow | undefined>;
  } = {}
): Promise<{ user: BotUserRow; created: boolean }> {
  const select = options.select ?? ((id: string) => findBotUserById(db, id));
  const existing = await select(identity.id);
  if (existing) {
    return { user: existing, created: false };
  }

  try {
    return { user: await insertBotUser(db, identity, options), created: true };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const recovered = await select(identity.id);
    if (!recovered) throw error;
    return { user: recovered, created: false };
  }
}

export function assertBotUserNotBlocked(
  botUser: Pick<BotUserRow, 'id' | 'blocked_at' | 'blocked_reason'>
): void {
  if (isBlockedAccount(botUser)) {
    throw new Error(`Cannot use blocked bot user ${botUser.id}`);
  }
}

export async function ensureBotIsOrgMember(
  executor: BotProvisioningExecutor,
  botUserId: string,
  organizationId: string,
  options: {
    requireMemberRole?: boolean;
    createRoleMismatchError?: () => Error;
  } = {}
): Promise<{ inserted: boolean }> {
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
  const roleMismatchError =
    options.createRoleMismatchError ?? (() => new Error('Bot does not have a direct member role'));

  if (existing) {
    if (options.requireMemberRole && existing.role !== 'member') {
      throw roleMismatchError();
    }
    return { inserted: false };
  }

  // Add the bot as a member; a concurrent insert of the same organization/user pair is a no-op.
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

  if (options.requireMemberRole && !inserted) {
    const [concurrent] = await membershipQuery;
    if (concurrent?.role !== 'member') {
      throw roleMismatchError();
    }
  }

  return { inserted: Boolean(inserted) };
}

/**
 * Backfill a bot's missing API token pepper atomically. The conditional update only wins when
 * the pepper is still null; a concurrent writer's value is re-read instead of overwritten.
 */
export async function ensureBotApiTokenPepper(
  db: Pick<BotProvisioningDb, 'select' | 'update'>,
  botId: string
): Promise<string> {
  const newPepper = generateBotApiTokenPepper();
  const [updated] = await db
    .update(kilocode_users)
    .set({ api_token_pepper: newPepper })
    .where(
      and(
        eq(kilocode_users.id, botId),
        eq(kilocode_users.is_bot, true),
        isNull(kilocode_users.api_token_pepper)
      )
    )
    .returning({ api_token_pepper: kilocode_users.api_token_pepper });

  if (updated?.api_token_pepper) {
    return updated.api_token_pepper;
  }

  const [current] = await db
    .select({ api_token_pepper: kilocode_users.api_token_pepper })
    .from(kilocode_users)
    .where(and(eq(kilocode_users.id, botId), eq(kilocode_users.is_bot, true)))
    .limit(1);
  if (!current?.api_token_pepper) {
    throw new Error(`Bot user ${botId} has no API token pepper`);
  }
  return current.api_token_pepper;
}
