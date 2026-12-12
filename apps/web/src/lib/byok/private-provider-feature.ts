import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  isOrganizationFeatureEnabled,
  readOrganizationFeatures,
} from '@kilocode/web-shared/lib/ai-gateway/organization-features';

/**
 * BYOK private providers, an organization's own OpenAI- or Anthropic-compatible
 * upstreams, can be added only by organizations an admin enabled the
 * `byok_private_providers` organization feature for in the gateway configuration.
 */
export async function isByokPrivateProvidersEnabled(
  organizationId: string | null | undefined
): Promise<boolean> {
  if (!organizationId) return false;
  return isOrganizationFeatureEnabled(
    await readOrganizationFeatures(db),
    'byok_private_providers',
    organizationId
  );
}
