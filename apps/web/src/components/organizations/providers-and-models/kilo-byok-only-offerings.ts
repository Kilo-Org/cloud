import {
  byokOnlyProvidersForModel,
  type ByokOnlyProviderMatch,
} from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';

/**
 * Whether Kilo never routes the model to the provider on its own accounts, although the provider
 * serves the model: only the organization's own key for that provider can serve it. Rules match the
 * routing ID, so pass the ID with its variant (`getSnapshotModelVariantId`).
 */
export type IsKiloByokOnlyOffering = (modelId: string, providerSlug: string) => boolean;

export const NO_KILO_BYOK_ONLY_OFFERINGS: IsKiloByokOnlyOffering = () => false;

/**
 * The offerings of the BYOK-only provider rules that apply to the organization, from
 * `organizations.settings.getKiloByokOnlyProviderRules`; see "Providers Kilo does not route to" in
 * `packages/web-shared/AGENTS.md`.
 */
export function kiloByokOnlyOfferings(
  rules: readonly ByokOnlyProviderMatch[]
): IsKiloByokOnlyOffering {
  if (rules.length === 0) return NO_KILO_BYOK_ONLY_OFFERINGS;
  return (modelId, providerSlug) =>
    byokOnlyProvidersForModel(rules, modelId).includes(providerSlug);
}

export const KILO_BYOK_ONLY_OFFERING_DESCRIPTION =
  'Kilo does not route this model to this provider with Kilo credits. Only your organization’s own API key for this provider serves it.';

export const KILO_BYOK_ONLY_PROVIDER_DESCRIPTION =
  'Kilo does not route any model to this provider with Kilo credits. Only your organization’s own API key for this provider serves its models.';
