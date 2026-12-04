import { isOpenAiModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openai-model';

/**
 * Model and provider pairs Kilo never routes on its own accounts, although the provider serves the
 * model: only the organization's own key for that provider can serve them. Hardcoded to mirror
 * `getIgnoredProviders` in `packages/web-shared/src/lib/ai-gateway/providers/apply-provider-specific-logic.ts`;
 * see "Providers Kilo does not route to" in `packages/web-shared/AGENTS.md`. The plan-dependent
 * Anthropic rule for Claude is not shown here.
 */
export function isKiloByokOnlyOffering(modelId: string, providerSlug: string): boolean {
  return providerSlug === 'amazon-bedrock' && isOpenAiModel(modelId);
}

export const KILO_BYOK_ONLY_OFFERING_DESCRIPTION =
  'Kilo does not route this model to this provider with Kilo credits. Only your organization’s own API key for this provider serves it.';
