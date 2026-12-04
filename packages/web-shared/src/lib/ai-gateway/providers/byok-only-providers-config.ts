import { ai_gateway_config } from '@kilocode/db/schema';
import {
  ByokOnlyProvidersConfigSchema,
  type ByokOnlyProvidersConfig,
} from '@kilocode/db/schema-types';
import { eq } from 'drizzle-orm';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  DEFAULT_BYOK_ONLY_PROVIDERS_CONFIG,
  resolveByokOnlyProviders,
} from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';

/** Throws on an invalid stored config, so the cached getter keeps its last valid value. */
export async function readByokOnlyProvidersConfig(): Promise<ByokOnlyProvidersConfig> {
  const [row] = await readDb
    .select({ config: ai_gateway_config.byok_only_providers })
    .from(ai_gateway_config)
    .where(eq(ai_gateway_config.id, 1));
  if (!row?.config) return DEFAULT_BYOK_ONLY_PROVIDERS_CONFIG;
  return ByokOnlyProvidersConfigSchema.parse(row.config);
}

export const getByokOnlyProvidersConfig = createCachedFetch(
  readByokOnlyProvidersConfig,
  60_000,
  DEFAULT_BYOK_ONLY_PROVIDERS_CONFIG,
  { name: 'byokOnlyProvidersConfig' }
);

/**
 * The providers Kilo does not route the model to on its own accounts for this caller, from the
 * admin-configured BYOK-only providers. A user's own keys are not affected. See "Providers Kilo
 * does not route to" in `packages/web-shared/AGENTS.md` for the code that applies them.
 */
export async function getByokOnlyProviders(
  modelId: string,
  isNonTrialEnterprise: boolean
): Promise<string[]> {
  return resolveByokOnlyProviders(
    await getByokOnlyProvidersConfig(),
    modelId,
    isNonTrialEnterprise
  );
}
