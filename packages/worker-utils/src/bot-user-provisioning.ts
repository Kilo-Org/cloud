import { isBlockedAccount } from '@kilocode/app-shared/auth';
import type { WorkerDb } from '@kilocode/db/client';
import { kilocode_users, organization_memberships, type User } from '@kilocode/db/schema';
import { and, eq, isNull, or, sql } from 'drizzle-orm';

/**
 * Runtime-neutral bot user provisioning shared by the Next.js app and Cloudflare
 * Workers. Everything here uses Web Crypto so it runs unchanged in both.
 */

export const BOT_AVATAR_PLACEHOLDER =
  'data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iNDgiIGhlaWdodD0iNDgiIHZpZXdCb3g9IjAgMCA0OCA0OCIgZmlsbD0ibm9uZSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48Y2lyY2xlIGN4PSIyNCIgY3k9IjI0IiByPSIyNCIgZmlsbD0iIzY2NjY2NiIvPjwvc3ZnPg==';

const MAX_CAUSE_DEPTH = 5;
const PROVIDER_HASH_PREFIX = 'd20250815';
const OPENROUTER_TAG = 'henk is a boss';
const VERCEL_TAG = 'vercel';

export type BotUserRow = User;
export type BotUserIdentity = {
  id: string;
  email: string;
  displayName: string;
  /** Canonical synthetic email domain supplied by the caller's contract module. */
  emailDomain: string;
};

export type BotUserSelectDb = Pick<WorkerDb, 'select'>;
export type BotUserMembershipDb = Pick<WorkerDb, 'select' | 'insert'>;
export type BotUserProvisioningDb = Pick<WorkerDb, 'select' | 'insert' | 'update'>;

export type BotUserInsertHooks = {
  beforeBotUserInsert?: (identity: BotUserIdentity) => void;
  afterBotUserInsert?: (identity: BotUserIdentity) => void;
};

export type EnsureBotOrgMembershipOptions = {
  requireMemberRole?: boolean;
  createRoleMismatchError?: () => Error;
};

export type FindOrCreateBotUserOptions = BotUserInsertHooks & {
  select?: (id: string) => Promise<BotUserRow | undefined>;
  openRouterOrgId?: string | null;
};

export type ProvisionBotUserForOrgOptions = FindOrCreateBotUserOptions & {
  organizationId: string;
  identity: BotUserIdentity;
  /** Defaults to `Cannot use blocked bot user <id>`. */
  blockedMessage?: (botUserId: string) => string;
  /**
   * When true, a legacy bot row with a null or blank pepper gets an atomic
   * backfill guarded by null/blank `api_token_pepper`.
   */
  backfillNullPepper?: boolean;
  membershipEnsured?: (details: {
    botUserId: string;
    organizationId: string;
    added: boolean;
  }) => void;
};

export type ProvisionedBotUser = {
  user: BotUserRow;
  created: boolean;
  membershipAdded: boolean;
};

/**
 * Canonical email normalization for bot identities. Mirrors the rule in
 * `@kilocode/uts-contracts` without introducing a dependency on it, because
 * this module is consumed by both Node and Workers runtimes.
 */
export function normalizeEmail(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at === -1) return trimmed;

  let local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);

  const plusIndex = local.indexOf('+');
  if (plusIndex > 0) {
    local = local.slice(0, plusIndex);
  }

  if (domain !== 'gmail.com' && domain !== 'googlemail.com') {
    return `${local}@${domain}`;
  }

  const mailbox = local.replaceAll('.', '');
  return `${mailbox === '' ? local : mailbox}@gmail.com`;
}

function isMissingPepper(pepper: string | null | undefined): boolean {
  return pepper == null || pepper.trim().length === 0;
}

// Must match every code point removed by String.prototype.trim() so the SQL
// backfill guard and isMissingPepper agree on what counts as a blank pepper.
export const PEPPER_WHITESPACE_ESCAPES =
  ' \\t\\n\\r\\f\\013\\u00a0\\u1680\\u2000\\u2001\\u2002\\u2003\\u2004\\u2005\\u2006\\u2007\\u2008\\u2009\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff';

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function bytesToBase64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''));
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return new Uint8Array(digest);
}

async function providerSpecificHash(tag: string, value: string): Promise<string> {
  return bytesToBase64(await sha256Bytes(PROVIDER_HASH_PREFIX + tag + value));
}

async function openRouterUpstreamSafetyIdentifier(
  orgId: string | null | undefined,
  userId: string
): Promise<string | null> {
  if (!orgId) return null;
  const userHash = await providerSpecificHash(OPENROUTER_TAG, userId);
  return bytesToHex(await sha256Bytes(`${orgId}-${userHash}-${userHash}`));
}

export async function generateBotUserSafetyIdentifiers(
  userId: string,
  openRouterOrgId?: string | null
): Promise<{
  openrouter_upstream_safety_identifier: string | null;
  openrouter_downstream_safety_identifier: string;
  vercel_downstream_safety_identifier: string;
}> {
  const [upstream, downstream, vercel] = await Promise.all([
    openRouterUpstreamSafetyIdentifier(openRouterOrgId, userId),
    providerSpecificHash(OPENROUTER_TAG, userId),
    providerSpecificHash(VERCEL_TAG, userId),
  ]);
  return {
    openrouter_upstream_safety_identifier: upstream,
    openrouter_downstream_safety_identifier: downstream,
    vercel_downstream_safety_identifier: vercel,
  };
}

export async function buildBotUserInsertValues(
  identity: BotUserIdentity,
  options: { openRouterOrgId?: string | null } = {}
): Promise<typeof kilocode_users.$inferInsert> {
  const safetyIdentifiers = await generateBotUserSafetyIdentifiers(
    identity.id,
    options.openRouterOrgId
  );
  return {
    id: identity.id,
    google_user_email: identity.email,
    normalized_email: normalizeEmail(identity.email),
    email_domain: identity.emailDomain,
    google_user_name: identity.displayName,
    google_user_image_url: BOT_AVATAR_PLACEHOLDER,
    stripe_customer_id: `bot_stripe_${randomHex(8)}`,
    is_bot: true,
    api_token_pepper: randomHex(32),
    is_admin: false,
    auto_top_up_enabled: false,
    ...safetyIdentifiers,
  };
}

function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (current === null || typeof current !== 'object') return false;
    const candidate = current as { code?: unknown; cause?: unknown };
    if (candidate.code === '23505') return true;
    current = candidate.cause;
  }
  return false;
}

/**
 * Read a bot user by id. The `is_bot` filter is part of the identity: a row
 * that holds the generated id without being a bot is not the bot user.
 */
export async function selectBotUserById(
  db: BotUserSelectDb,
  id: string
): Promise<BotUserRow | undefined> {
  const [bot] = await db
    .select()
    .from(kilocode_users)
    .where(and(eq(kilocode_users.id, id), eq(kilocode_users.is_bot, true)))
    .limit(1);
  return bot;
}

/**
 * Read the bot user for `identity`, creating the row when it is absent. A
 * concurrent create is recovered by re-reading the row the winner inserted.
 * `select` is the caller's by-id read, so a caller that must not filter on
 * `is_bot` keeps its unfiltered read.
 */
export async function findOrCreateBotUser(
  db: BotUserProvisioningDb,
  identity: BotUserIdentity,
  options: FindOrCreateBotUserOptions = {}
): Promise<{ user: BotUserRow; created: boolean }> {
  const select = options.select ?? (id => selectBotUserById(db, id));
  const existing = await select(identity.id);
  if (existing) {
    return { user: existing, created: false };
  }

  options.beforeBotUserInsert?.(identity);
  try {
    const values = await buildBotUserInsertValues(identity, {
      openRouterOrgId: options.openRouterOrgId,
    });
    const [botUser] = await db.insert(kilocode_users).values(values).returning();
    if (!botUser) {
      throw new Error(`Failed to create bot user ${identity.id}`);
    }
    options.afterBotUserInsert?.(identity);
    return { user: botUser, created: true };
  } catch (error) {
    // A concurrent create won the insert; reuse its row.
    if (!isUniqueViolation(error)) throw error;
    const recovered = await select(identity.id);
    if (!recovered) throw error;
    return { user: recovered, created: false };
  }
}

/**
 * Ensure the bot user is a direct member of the organization. A membership row
 * for the pair is reused; concurrent inserts are a no-op via the unique index.
 */
export async function ensureBotOrgMembership(
  db: BotUserMembershipDb,
  botUserId: string,
  organizationId: string,
  options: EnsureBotOrgMembershipOptions = {}
): Promise<{ added: boolean }> {
  const createRoleMismatchError =
    options.createRoleMismatchError ?? (() => new Error('Bot does not have a direct member role'));
  const membershipQuery = () =>
    db
      .select({ role: organization_memberships.role })
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(organization_memberships.kilo_user_id, botUserId)
        )
      )
      .limit(1);

  const [existing] = await membershipQuery();
  if (existing) {
    if (options.requireMemberRole && existing.role !== 'member') {
      throw createRoleMismatchError();
    }
    return { added: false };
  }

  const [inserted] = await db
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
    const [concurrent] = await membershipQuery();
    if (concurrent?.role !== 'member') {
      throw createRoleMismatchError();
    }
  }

  return { added: Boolean(inserted) };
}

/**
 * Get or create a bot user for an organization and ensure it is a member.
 * Blocked bot users are refused before any membership or pepper write.
 */
export async function provisionBotUserForOrg(
  db: BotUserProvisioningDb,
  options: ProvisionBotUserForOrgOptions
): Promise<ProvisionedBotUser> {
  const { identity, organizationId } = options;
  const { user: found, created } = await findOrCreateBotUser(db, identity, {
    select: options.select,
    openRouterOrgId: options.openRouterOrgId,
    beforeBotUserInsert: options.beforeBotUserInsert,
    afterBotUserInsert: options.afterBotUserInsert,
  });

  if (isBlockedAccount(found)) {
    const message = options.blockedMessage?.(found.id) ?? `Cannot use blocked bot user ${found.id}`;
    throw new Error(message);
  }

  const { added } = await ensureBotOrgMembership(db, found.id, organizationId);
  options.membershipEnsured?.({
    botUserId: found.id,
    organizationId,
    added,
  });

  let user = found;
  if (options.backfillNullPepper && isMissingPepper(user.api_token_pepper)) {
    const newPepper = randomHex(32);
    const [updated] = await db
      .update(kilocode_users)
      .set({ api_token_pepper: newPepper })
      .where(
        and(
          eq(kilocode_users.id, user.id),
          or(
            isNull(kilocode_users.api_token_pepper),
            sql`btrim(${kilocode_users.api_token_pepper}, E'${sql.raw(PEPPER_WHITESPACE_ESCAPES)}') = ''`
          )
        )
      )
      .returning();
    if (updated) {
      user = updated;
    } else {
      const current = await (options.select ?? (id => selectBotUserById(db, id)))(user.id);
      if (current) user = current;
    }
  }

  return { user, created, membershipAdded: added };
}
