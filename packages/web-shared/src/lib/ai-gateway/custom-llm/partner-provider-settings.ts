import type { PartnerCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import type { OpenRouterProviderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

/** Whether the provider settings let the partner's provider serve the request. */
export function providerSettingsAllowPartner(
  partner: PartnerCustomLlm,
  provider: OpenRouterProviderConfig | undefined,
  allowedProviders: ReadonlySet<string> | undefined
): boolean {
  // The slug schema keeps partner slugs lowercase; callers may send provider ids in any case.
  const slug = partner.definition.partner.inference_provider;
  const names = (providerIds: Iterable<string>) =>
    [...providerIds].some(providerId => providerId.toLowerCase() === slug);
  if (allowedProviders && !names(allowedProviders)) return false;
  if (!provider) return true;
  if (provider.only?.length && !names(provider.only)) return false;
  if (provider.ignore && names(provider.ignore)) return false;
  if (provider.allow_fallbacks === false && provider.order?.length && !names(provider.order)) {
    return false;
  }
  // The partner bills its own pricing, which a price ceiling does not cover.
  if (provider.max_price) return false;
  // Kilo does not vouch for zero data retention on any custom LLM, partners included.
  if (provider.zdr === true) return false;
  return provider.data_collection !== 'deny' || partner.definition.may_train_on_prompts === false;
}
