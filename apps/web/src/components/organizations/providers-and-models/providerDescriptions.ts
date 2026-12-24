import { VIRTUAL_PROVIDER } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';

/** Explains catalog entries that are not a company running inference. */
const PROVIDER_DESCRIPTIONS: ReadonlyMap<string, string> = new Map([
  ['stealth', 'Early-access models from providers that have not revealed their identity.'],
  [
    VIRTUAL_PROVIDER.slug,
    'Routers that pick a model and provider for each request. They only use your other enabled providers.',
  ],
]);

export function getProviderDescription(providerSlug: string): string | undefined {
  return PROVIDER_DESCRIPTIONS.get(providerSlug);
}
