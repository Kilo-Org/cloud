import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  cloud_agent_environments,
  cloud_agent_webhook_triggers,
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
import { provisionBotUserForOrg } from '@kilocode/worker-utils/account-access';
import {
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

export type WebhookTriggerConfigRecord = Pick<
  typeof cloud_agent_webhook_triggers.$inferSelect,
  | 'trigger_id'
  | 'user_id'
  | 'organization_id'
  | 'target_type'
  | 'cloud_agent_session_id'
  | 'kiloclaw_instance_id'
  | 'activation_mode'
  | 'cron_expression'
  | 'cron_timezone'
  | 'github_repo'
  | 'is_active'
  | 'profile_id'
  | 'execution_user_id'
  | 'mode'
  | 'model'
  | 'variant'
  | 'sandbox_allocation'
  | 'environment_id'
  | 'prompt_template'
  | 'body_schema'
  | 'auto_commit'
  | 'condense_on_complete'
  | 'skip_if_running'
>;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function webhookTriggerOwnerCondition(namespace: string) {
  if (namespace.startsWith('org/')) {
    return and(
      eq(cloud_agent_webhook_triggers.organization_id, namespace.slice(4)),
      isNull(cloud_agent_webhook_triggers.user_id)
    );
  }
  const userId = namespace.startsWith('user/') ? namespace.slice(5) : namespace;
  return and(
    eq(cloud_agent_webhook_triggers.user_id, userId),
    isNull(cloud_agent_webhook_triggers.organization_id)
  );
}

/**
 * Read the canonical PostgreSQL projection for one trigger. Legacy rows have a
 * null `prompt_template` and are projected over only after their first write.
 */
export async function findWebhookTriggerConfig(
  db: WorkerDb,
  namespace: string,
  triggerId: string
): Promise<WebhookTriggerConfigRecord | null> {
  // A malformed organization namespace cannot match a uuid column and would
  // otherwise fail the query with invalid input syntax instead of returning no row.
  if (namespace.startsWith('org/') && !UUID_PATTERN.test(namespace.slice(4))) {
    return null;
  }
  const rows = await db
    .select({
      trigger_id: cloud_agent_webhook_triggers.trigger_id,
      user_id: cloud_agent_webhook_triggers.user_id,
      organization_id: cloud_agent_webhook_triggers.organization_id,
      target_type: cloud_agent_webhook_triggers.target_type,
      cloud_agent_session_id: cloud_agent_webhook_triggers.cloud_agent_session_id,
      kiloclaw_instance_id: cloud_agent_webhook_triggers.kiloclaw_instance_id,
      activation_mode: cloud_agent_webhook_triggers.activation_mode,
      cron_expression: cloud_agent_webhook_triggers.cron_expression,
      cron_timezone: cloud_agent_webhook_triggers.cron_timezone,
      github_repo: cloud_agent_webhook_triggers.github_repo,
      is_active: cloud_agent_webhook_triggers.is_active,
      profile_id: cloud_agent_webhook_triggers.profile_id,
      execution_user_id: cloud_agent_webhook_triggers.execution_user_id,
      mode: cloud_agent_webhook_triggers.mode,
      model: cloud_agent_webhook_triggers.model,
      variant: cloud_agent_webhook_triggers.variant,
      sandbox_allocation: cloud_agent_webhook_triggers.sandbox_allocation,
      environment_id: cloud_agent_webhook_triggers.environment_id,
      prompt_template: cloud_agent_webhook_triggers.prompt_template,
      body_schema: cloud_agent_webhook_triggers.body_schema,
      auto_commit: cloud_agent_webhook_triggers.auto_commit,
      condense_on_complete: cloud_agent_webhook_triggers.condense_on_complete,
      skip_if_running: cloud_agent_webhook_triggers.skip_if_running,
    })
    .from(cloud_agent_webhook_triggers)
    .where(
      and(
        eq(cloud_agent_webhook_triggers.trigger_id, triggerId),
        webhookTriggerOwnerCondition(namespace)
      )
    )
    .limit(1);

  return rows[0] ?? null;
}

/** Whether a trigger's selected environment still exists. */
export async function environmentExists(db: WorkerDb, environmentId: string): Promise<boolean> {
  if (!UUID_PATTERN.test(environmentId)) return false;
  const rows = await db
    .select({ id: cloud_agent_environments.id })
    .from(cloud_agent_environments)
    .where(eq(cloud_agent_environments.id, environmentId))
    .limit(1);

  return rows.length > 0;
}

export async function ensureBotUserForOrg(db: WorkerDb, orgId: string): Promise<BotUserForToken> {
  const botId = generateBotUserId(orgId);
  const botEmail = generateBotUserEmail(orgId);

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
