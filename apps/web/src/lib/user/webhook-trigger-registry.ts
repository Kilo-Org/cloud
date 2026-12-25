import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { cloud_agent_webhook_triggers } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';

export function organizationTriggerKey(organizationId: string, triggerId: string): string {
  return JSON.stringify([organizationId, triggerId]);
}

/** Personal trigger ids that still have a registry row for `userId`. */
export async function listRegisteredPersonalTriggerIds(
  userId: string,
  triggerIds: readonly string[]
): Promise<Set<string>> {
  if (triggerIds.length === 0) return new Set();
  const rows = await db
    .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
    .from(cloud_agent_webhook_triggers)
    .where(
      and(
        eq(cloud_agent_webhook_triggers.user_id, userId),
        inArray(cloud_agent_webhook_triggers.trigger_id, [...triggerIds])
      )
    );
  return new Set(rows.map(row => row.triggerId));
}

/**
 * Current registry row ids for the given organization triggers, keyed by
 * organization and trigger.
 */
export async function listRegisteredOrganizationTriggerIds(
  entries: readonly { organizationId: string; triggerId: string }[]
): Promise<Map<string, string>> {
  if (entries.length === 0) return new Map();
  const organizationIds = [...new Set(entries.map(entry => entry.organizationId))];
  const triggerIds = [...new Set(entries.map(entry => entry.triggerId))];
  const rows = await db
    .select({
      id: cloud_agent_webhook_triggers.id,
      triggerId: cloud_agent_webhook_triggers.trigger_id,
      organizationId: cloud_agent_webhook_triggers.organization_id,
    })
    .from(cloud_agent_webhook_triggers)
    .where(
      and(
        isNotNull(cloud_agent_webhook_triggers.organization_id),
        inArray(cloud_agent_webhook_triggers.organization_id, organizationIds),
        inArray(cloud_agent_webhook_triggers.trigger_id, triggerIds)
      )
    );
  const registered = new Map<string, string>();
  for (const row of rows) {
    if (row.organizationId === null) continue;
    registered.set(organizationTriggerKey(row.organizationId, row.triggerId), row.id);
  }
  return registered;
}

/** Marks organization trigger registry rows inactive after their worker configs were disabled. */
export async function deactivateOrganizationWebhookTriggers(
  registryIds: readonly string[]
): Promise<void> {
  if (registryIds.length === 0) return;
  await db
    .update(cloud_agent_webhook_triggers)
    .set({ is_active: false })
    .where(inArray(cloud_agent_webhook_triggers.id, [...registryIds]));
}
