import type { OpenRouterProviderConfig } from './providers/openrouter/types';
import { canonicalInferenceProviderId } from './providers/openrouter/inference-provider-id';

export { canonicalInferenceProviderId };

export type ProviderPreferenceConfig = Pick<OpenRouterProviderConfig, 'only' | 'ignore'>;

/** Whether two provider ids name the same provider across OpenRouter and Vercel spellings. */
export function providerIdsMatch(a: string, b: string): boolean {
  return canonicalInferenceProviderId(a) === canonicalInferenceProviderId(b);
}

/** Whether any id in `providerIds` names the provider `providerId`. */
export function providerIdsInclude(providerIds: Iterable<string>, providerId: string): boolean {
  const canonical = canonicalInferenceProviderId(providerId);
  for (const id of providerIds) {
    if (canonicalInferenceProviderId(id) === canonical) return true;
  }
  return false;
}

/**
 * The canonical ids in an `ignore` list that exclude a whole provider. Endpoint-scoped entries
 * such as `deepinfra/turbo` name one endpoint and leave the provider's other endpoints eligible.
 */
export function getIgnoredProviderIds(
  ignoreProviders: readonly string[] | undefined
): ReadonlySet<string> {
  const ignored = new Set<string>();
  for (const providerId of ignoreProviders ?? []) {
    if (providerId.includes('/')) continue;
    const canonical = canonicalInferenceProviderId(providerId);
    if (canonical) ignored.add(canonical);
  }
  return ignored;
}

/**
 * The canonical ids in an `only` list, or undefined when the list does not restrict providers.
 * An absent or empty list means no restriction; a non-empty list whose entries name no provider
 * returns an empty set that rejects every provider.
 */
export function getOnlyProviderIds(
  onlyProviders: readonly string[] | undefined
): ReadonlySet<string> | undefined {
  if (!onlyProviders || onlyProviders.length === 0) return undefined;
  const only = new Set<string>();
  for (const providerId of onlyProviders) {
    const canonical = canonicalInferenceProviderId(providerId);
    if (canonical) only.add(canonical);
  }
  return only;
}

/** Whether the `only` list restricts a provider out. */
export function providerPreferenceOnlyAllows(
  providerId: string,
  provider: ProviderPreferenceConfig | undefined
): boolean {
  const only = getOnlyProviderIds(provider?.only);
  return !only || only.has(canonicalInferenceProviderId(providerId));
}

/** Whether an endpoint-scoped or provider-level `ignore` entry excludes the whole provider. */
export function providerPreferenceIgnores(
  providerId: string,
  provider: ProviderPreferenceConfig | undefined
): boolean {
  return getIgnoredProviderIds(provider?.ignore).has(canonicalInferenceProviderId(providerId));
}
