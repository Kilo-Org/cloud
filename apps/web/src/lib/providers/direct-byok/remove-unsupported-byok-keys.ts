import { and, eq, like, lt, not, notInArray, sql } from 'drizzle-orm';
import { byok_api_keys } from '@kilocode/db/schema';
import { BYOK_PRIVATE_PROVIDER_ID_PREFIX } from '@kilocode/db/schema-types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  DirectUserByokInferenceProviderIdSchema,
  GatewayUserByokProviderIdSchema,
  VercelUserByokInferenceProviderIdSchema,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';

const SUPPORTED_BYOK_PROVIDER_IDS: ReadonlyArray<string> = [
  ...new Set([
    ...VercelUserByokInferenceProviderIdSchema.options,
    ...DirectUserByokInferenceProviderIdSchema.options,
    ...GatewayUserByokProviderIdSchema.options,
  ]),
];

/**
 * Deletes user-managed BYOK keys whose provider is no longer supported. Nothing can route to or
 * edit them once their provider is removed. Private provider keys and coding plan keys are kept,
 * and so are keys created in the last 24 hours, so a deploy that adds a provider cannot race a
 * sync still running the previous provider list.
 * Returns the deleted keys' provider ids.
 */
export async function removeUnsupportedByokKeys(): Promise<string[]> {
  const deleted = await db
    .delete(byok_api_keys)
    .where(
      and(
        eq(byok_api_keys.management_source, 'user'),
        notInArray(byok_api_keys.provider_id, [...SUPPORTED_BYOK_PROVIDER_IDS]),
        not(like(byok_api_keys.provider_id, `${BYOK_PRIVATE_PROVIDER_ID_PREFIX}%`)),
        lt(byok_api_keys.created_at, sql`now() - interval '24 hours'`)
      )
    )
    .returning({ provider_id: byok_api_keys.provider_id });
  return deleted.map(row => row.provider_id);
}
