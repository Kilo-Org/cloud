import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { byok_api_keys } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { UserByokProviderIdSchema } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';

/**
 * Deletes user-managed BYOK keys whose provider `UserByokProviderIdSchema`, the schema the BYOK
 * create path validates against, no longer accepts. Nothing can route to or edit them once their
 * provider is removed. Coding plan keys are kept, and so are keys created in the last 24 hours, so
 * a deploy that adds a provider cannot race a sync still running the previous provider list.
 * Returns the deleted keys' provider ids.
 */
export async function removeUnsupportedByokKeys(): Promise<string[]> {
  const conditions = and(
    eq(byok_api_keys.management_source, 'user'),
    lt(byok_api_keys.created_at, sql`now() - interval '24 hours'`)
  );
  const providerIds = await db
    .selectDistinct({ provider_id: byok_api_keys.provider_id })
    .from(byok_api_keys)
    .where(conditions);
  const unsupported = providerIds
    .map(row => row.provider_id)
    .filter(providerId => !UserByokProviderIdSchema.safeParse(providerId).success);
  if (unsupported.length === 0) return [];

  const deleted = await db
    .delete(byok_api_keys)
    .where(and(conditions, inArray(byok_api_keys.provider_id, unsupported)))
    .returning({ provider_id: byok_api_keys.provider_id });
  return deleted.map(row => row.provider_id);
}
