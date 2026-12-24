import type { CustomLlmDefinition } from '@kilocode/db/schema-types';
import type { PartnerCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { customLlmMayTrainOnPrompts } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { compileProviderPreferences } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  getGatewaySettingsRefusal,
  type OrganizationGatewaySettings,
} from '@kilocode/web-shared/lib/ai-gateway/providers/organization-gateway-settings';
import type { OpenRouterProviderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

/**
 * Whether the organization's gateway settings admit the custom LLM, judged by its `base_url`. For
 * secure proxy credentials that is the proxy; only routing, which decrypts them, sees the upstream.
 */
export function gatewaySettingsAllowCustomLlm(
  definition: Pick<CustomLlmDefinition, 'base_url'>,
  settings: OrganizationGatewaySettings
): boolean {
  return (
    getGatewaySettingsRefusal(settings, {
      provider: { type: 'custom', apiUrl: definition.base_url },
      userByok: null,
    }) === null
  );
}

/** Whether the provider settings let the partner's provider serve the request. */
export function providerSettingsAllowPartner(
  partner: PartnerCustomLlm,
  provider: OpenRouterProviderConfig | undefined,
  allowedProviders: ReadonlySet<string> | undefined,
  isFree: boolean
): boolean {
  // The slug schema keeps partner slugs lowercase; callers may send provider ids in any case.
  const slug = partner.definition.partner.inference_provider;
  const partnerMatcher = compileProviderPreferences({ only: [slug] });
  const names = (providerIds: Iterable<string>) =>
    [...providerIds].some(providerId => partnerMatcher.allows(providerId));
  if (allowedProviders && !names(allowedProviders)) return false;
  if (!provider) return true;
  if (!compileProviderPreferences(provider).allows(slug)) return false;
  if (provider.allow_fallbacks === false && provider.order && !names(provider.order)) {
    return false;
  }
  // The partner bills its own pricing, which a price ceiling does not cover.
  if (provider.max_price) return false;
  // Kilo does not vouch for zero data retention on any custom LLM, partners included.
  if (provider.zdr === true) return false;
  if (
    provider.data_collection === 'deny' &&
    customLlmMayTrainOnPrompts(partner.definition, isFree)
  ) {
    return false;
  }
  return true;
}
