import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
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

export type WebhookTriggerConfigRow = typeof cloud_agent_webhook_triggers.$inferSelect;

/**
 * Resolve a trigger's canonical configuration row by its Durable Object
 * namespace (`user/<id>` or `org/<id>`) and trigger id. Returns null when no
 * PostgreSQL row exists for that owner/trigger pair.
 */
export async function findWebhookTriggerConfigRow(
  db: WorkerDb,
  namespace: string,
  triggerId: string
): Promise<WebhookTriggerConfigRow | null> {
  let ownerFilter;
  if (namespace.startsWith('user/')) {
    ownerFilter = and(
      eq(cloud_agent_webhook_triggers.user_id, namespace.slice(5)),
      isNull(cloud_agent_webhook_triggers.organization_id)
    );
  } else if (namespace.startsWith('org/')) {
    ownerFilter = and(
      eq(cloud_agent_webhook_triggers.organization_id, namespace.slice(4)),
      isNull(cloud_agent_webhook_triggers.user_id)
    );
  } else {
    return null;
  }
  const [row] = await db
    .select()
    .from(cloud_agent_webhook_triggers)
    .where(and(eq(cloud_agent_webhook_triggers.trigger_id, triggerId), ownerFilter))
    .limit(1);
  return row ?? null;
}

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
