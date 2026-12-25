import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  cloud_agent_webhook_triggers,
  kilocode_users,
  kiloclaw_instances,
  organizations,
  organization_memberships,
} from '@kilocode/db/schema';
import type { TriggerConfig } from '../dos/TriggerDO';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import {
  supportsSkipIfRunning,
  triggerChatIdSchema,
  webhookTriggerTargetSchema,
} from '@kilocode/worker-utils/webhook-trigger-target';
import { parseStoredWebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import {
  BOT_EMAIL_DOMAIN,
  WEBHOOK_BOT_TYPE,
  productBotDisplayName,
  productBotUserEmail,
  productBotUserId,
} from '@kilocode/uts-contracts';
import { eq, and, isNull } from 'drizzle-orm';

export { getWorkerDb, type WorkerDb };

export type CanonicalTriggerConfigRow = typeof cloud_agent_webhook_triggers.$inferSelect;

function parseTriggerNamespace(
  namespace: string
): { userId: string; organizationId: null } | { userId: null; organizationId: string } {
  if (namespace.startsWith('org/')) {
    return { userId: null, organizationId: namespace.slice(4) };
  }
  if (namespace.startsWith('user/')) {
    return { userId: namespace.slice(5), organizationId: null };
  }
  return { userId: namespace, organizationId: null };
}

/**
 * Find the canonical PostgreSQL configuration for a trigger. Legacy rows with
 * a null prompt_template are not canonical and return null so callers keep
 * reading the TriggerDO SQLite mirror.
 */
export async function findCanonicalTriggerConfig(
  db: WorkerDb,
  namespace: string,
  triggerId: string
): Promise<CanonicalTriggerConfigRow | null> {
  const owner = parseTriggerNamespace(namespace);
  const ownerFilter =
    owner.organizationId !== null
      ? eq(cloud_agent_webhook_triggers.organization_id, owner.organizationId)
      : and(
          eq(cloud_agent_webhook_triggers.user_id, owner.userId),
          isNull(cloud_agent_webhook_triggers.organization_id)
        );
  const rows = await db
    .select()
    .from(cloud_agent_webhook_triggers)
    .where(and(eq(cloud_agent_webhook_triggers.trigger_id, triggerId), ownerFilter))
    .limit(1);
  const row = rows[0];
  return row && row.prompt_template !== null ? row : null;
}

export function canonicalTriggerConfigFromRow(
  row: CanonicalTriggerConfigRow,
  namespace: string
): TriggerConfig {
  const targetType = webhookTriggerTargetSchema.parse(row.target_type);
  const sandboxAllocation =
    row.sandbox_allocation === null
      ? undefined
      : sandboxAllocationSchema.parse(row.sandbox_allocation);
  return {
    triggerId: row.trigger_id,
    namespace,
    userId: row.user_id,
    orgId: row.organization_id,
    executionUserId: row.execution_user_id,
    createdAt: row.created_at,
    isActive: row.is_active,
    targetType,
    ...(row.cloud_agent_session_id
      ? { cloudAgentSessionId: triggerChatIdSchema.parse(row.cloud_agent_session_id) }
      : {}),
    kiloclawInstanceId: row.kiloclaw_instance_id ?? null,
    githubRepo: row.github_repo ?? null,
    mode: row.mode ?? null,
    model: row.model ?? null,
    variant: row.variant ?? undefined,
    sandboxAllocation,
    environmentId: row.environment_id ?? null,
    promptTemplate: row.prompt_template ?? '',
    profileId: row.profile_id ?? null,
    bodySchema: row.body_schema == null ? null : parseStoredWebhookBodySchema(row.body_schema),
    autoCommit: row.auto_commit !== null ? row.auto_commit : undefined,
    condenseOnComplete: row.condense_on_complete !== null ? row.condense_on_complete : undefined,
    skipIfRunning: row.skip_if_running === true && supportsSkipIfRunning(targetType),
    webhookAuthHeader: row.webhook_auth_header ?? undefined,
    webhookAuthSecretHash: row.webhook_auth_secret_hash ?? undefined,
    activationMode: row.activation_mode === 'scheduled' ? 'scheduled' : 'webhook',
    cronExpression: row.cron_expression ?? null,
    cronTimezone: row.cron_timezone ?? 'UTC',
    lastScheduledAt: null,
    nextScheduledAt: null,
  };
}

/**
 * Prefer canonical PostgreSQL configuration while preserving DO-local runtime
 * fields (work grant and schedule timestamps) that only TriggerDO owns.
 */
export function mergeCanonicalTriggerConfig(
  doConfig: TriggerConfig | null,
  canonicalRow: CanonicalTriggerConfigRow | null,
  namespace: string
): TriggerConfig | null {
  if (!canonicalRow) return doConfig;
  if (!doConfig) return null;
  const canonical = canonicalTriggerConfigFromRow(canonicalRow, namespace);
  return {
    ...canonical,
    utsWorkGrantId:
      doConfig.utsWorkGrantId === undefined ? canonical.utsWorkGrantId : doConfig.utsWorkGrantId,
    lastScheduledAt:
      doConfig.lastScheduledAt === undefined ? canonical.lastScheduledAt : doConfig.lastScheduledAt,
    nextScheduledAt:
      doConfig.nextScheduledAt === undefined ? canonical.nextScheduledAt : doConfig.nextScheduledAt,
  };
}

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

const BOT_AVATAR_PLACEHOLDER =
  'data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iNDgiIGhlaWdodD0iNDgiIHZpZXdCb3g9IjAgMCA0OCA0OCIgZmlsbD0ibm9uZSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48Y2lyY2xlIGN4PSIyNCIgY3k9IjI0IiByPSIyNCIgZmlsbD0iIzY2NjY2NiIvPjwvc3ZnPg==';

export function generateBotUserId(organizationId: string): string {
  return productBotUserId(organizationId, WEBHOOK_BOT_TYPE);
}

export function generateBotUserEmail(organizationId: string): string {
  return productBotUserEmail(organizationId, WEBHOOK_BOT_TYPE);
}

function generateApiTokenPepper(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

function generateBotStripeCustomerId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return `bot_stripe_${Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')}`;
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
    .where(and(eq(organizations.id, orgId), isNull(organizations.deleted_at)))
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
      and(
        eq(organization_memberships.organization_id, orgId),
        eq(organization_memberships.kilo_user_id, userId)
      )
    )
    .where(and(eq(organizations.id, orgId), isNull(organizations.deleted_at)))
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

export async function isDirectOrgMember(
  db: WorkerDb,
  orgId: string,
  userId: string
): Promise<boolean> {
  const rows = await db
    .select({ id: organization_memberships.id })
    .from(organization_memberships)
    .where(
      and(
        eq(organization_memberships.organization_id, orgId),
        eq(organization_memberships.kilo_user_id, userId)
      )
    )
    .limit(1);
  return rows.length > 0;
}

export async function ensureBotUserForOrg(db: WorkerDb, orgId: string): Promise<BotUserForToken> {
  const botId = generateBotUserId(orgId);
  const botEmail = generateBotUserEmail(orgId);

  const existingRows = await db
    .select({
      id: kilocode_users.id,
      api_token_pepper: kilocode_users.api_token_pepper,
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(and(eq(kilocode_users.id, botId), eq(kilocode_users.is_bot, true)))
    .limit(1);

  if (existingRows.length > 0) {
    const existing = existingRows[0];

    await ensureBotIsOrgMember(db, existing.id, orgId);

    if (existing.api_token_pepper) {
      return {
        id: existing.id,
        api_token_pepper: existing.api_token_pepper,
        blocked_at: existing.blocked_at,
        blocked_reason: existing.blocked_reason,
      };
    }

    const newPepper = generateApiTokenPepper();
    await db
      .update(kilocode_users)
      .set({ api_token_pepper: newPepper })
      .where(eq(kilocode_users.id, existing.id));

    return {
      id: existing.id,
      api_token_pepper: newPepper,
      blocked_at: existing.blocked_at,
      blocked_reason: existing.blocked_reason,
    };
  }

  const apiTokenPepper = generateApiTokenPepper();
  const stripeCustomerId = generateBotStripeCustomerId();

  await db.insert(kilocode_users).values({
    id: botId,
    google_user_email: botEmail,
    normalized_email: botEmail.toLowerCase(),
    email_domain: BOT_EMAIL_DOMAIN,
    google_user_name: productBotDisplayName(WEBHOOK_BOT_TYPE),
    google_user_image_url: BOT_AVATAR_PLACEHOLDER,
    stripe_customer_id: stripeCustomerId,
    is_bot: true,
    api_token_pepper: apiTokenPepper,
  });

  await ensureBotIsOrgMember(db, botId, orgId);

  return { id: botId, api_token_pepper: apiTokenPepper, blocked_at: null, blocked_reason: null };
}

async function ensureBotIsOrgMember(db: WorkerDb, botUserId: string, orgId: string) {
  const existingRows = await db
    .select({ id: organization_memberships.id })
    .from(organization_memberships)
    .where(
      and(
        eq(organization_memberships.organization_id, orgId),
        eq(organization_memberships.kilo_user_id, botUserId)
      )
    )
    .limit(1);

  if (existingRows.length > 0) return;

  await db.insert(organization_memberships).values({
    id: crypto.randomUUID(),
    organization_id: orgId,
    kilo_user_id: botUserId,
    role: 'member',
  });
}
