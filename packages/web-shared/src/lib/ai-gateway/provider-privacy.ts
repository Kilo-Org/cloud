import { ClassifierProviderSchema } from '@kilocode/auto-routing-contracts';
import { z } from 'zod';
import type { OpenRouterProviderConfig } from './providers/openrouter/types';
import type { OrganizationSettings } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  canonicalInferenceProviderId,
  compileProviderPreferences,
} from './providers/openrouter/inference-provider-id';

export const providerPrivacySchema = z.object(ClassifierProviderSchema.shape);

const providerIdsSchema = z
  .array(z.string())
  .nullish()
  .transform(value => value ?? undefined);

/**
 * Validates the request `provider` fields the gateway reads itself. Parsing strips other fields,
 * so callers forward the original object to keep the remaining OpenRouter options.
 */
export const providerPreferencesSchema = providerPrivacySchema.extend({
  order: providerIdsSchema,
  only: providerIdsSchema,
  ignore: providerIdsSchema,
});

/**
 * The provider preferences the gateway forwards upstream: the caller's own object with the
 * organization's requirements applied over it. `none` means no provider satisfies both the
 * caller's list and the organization's routes, so no upstream may serve the request.
 */
export type ComposedProviderPreferences =
  | { kind: 'eligible'; provider: OpenRouterProviderConfig | undefined }
  | { kind: 'none' };

/**
 * Composes the caller's provider object with the organization's provider policy.
 *
 * The caller keeps every field it sent. The organization's data-collection policy and route
 * ceiling take precedence: `effectivePrivacy` overrides the privacy fields, and `only` becomes
 * the caller's list intersected with the organization's routes, minus every provider the caller
 * ignores. A caller's empty `only` list means no restriction, matching how upstreams read it.
 */
export function composeProviderPreferences(params: {
  requestProvider: OpenRouterProviderConfig | undefined;
  /** The organization's eligible provider routes, without the virtual provider. */
  organizationOnly: readonly string[] | undefined;
  effectivePrivacy: Pick<OpenRouterProviderConfig, 'data_collection' | 'zdr'>;
}): ComposedProviderPreferences {
  const { requestProvider, organizationOnly, effectivePrivacy } = params;
  const requestOnly = requestProvider?.only?.length ? requestProvider.only : undefined;
  const requestMatcher = compileProviderPreferences(requestProvider);
  const organizationMatcher = organizationOnly
    ? compileProviderPreferences({ only: organizationOnly })
    : undefined;
  let only: string[] | undefined;
  if (requestOnly) {
    only = [];
    for (const requestProviderId of requestOnly) {
      if (!requestMatcher.allows(requestProviderId)) continue;
      if (organizationMatcher) {
        const canonicalProviderId = canonicalInferenceProviderId(requestProviderId);
        if (!organizationMatcher.only?.has(canonicalProviderId)) continue;
        const organizationRoute = organizationOnly?.find(
          route => canonicalInferenceProviderId(route) === canonicalProviderId
        );
        if (organizationRoute !== undefined) only.push(organizationRoute);
      } else {
        only.push(requestProviderId);
      }
    }
  } else if (organizationOnly) {
    only = organizationOnly.filter(route => requestMatcher.allows(route));
  } else {
    only = undefined;
  }
  if (only?.length === 0) return { kind: 'none' };
  if (!requestProvider && !only && Object.keys(effectivePrivacy).length === 0) {
    return { kind: 'eligible', provider: undefined };
  }
  return {
    kind: 'eligible',
    provider: { ...requestProvider, ...effectivePrivacy, ...(only !== undefined ? { only } : {}) },
  };
}

export function getEffectiveProviderPrivacy(
  requestProvider: Pick<OpenRouterProviderConfig, 'data_collection' | 'zdr'> | undefined,
  organizationDataCollection?: OpenRouterProviderConfig['data_collection'] | null
): Pick<OpenRouterProviderConfig, 'data_collection' | 'zdr'> {
  const dataCollection =
    requestProvider?.data_collection === 'deny' || organizationDataCollection === 'deny'
      ? 'deny'
      : (organizationDataCollection ?? requestProvider?.data_collection);

  return {
    ...(dataCollection !== undefined && { data_collection: dataCollection }),
    ...(requestProvider?.zdr !== undefined && { zdr: requestProvider.zdr }),
  };
}

/**
 * The organization's data collection setting as an upstream provider config.
 * Enterprise model and provider restrictions are not applied here: the member
 * model-access decision enforces them, including group grants that extend the
 * organization baseline.
 */
export function getOrganizationProviderPrivacy(
  settings: OrganizationSettings | undefined
): OpenRouterProviderConfig | undefined {
  if (!settings) return undefined;
  const providerConfig = getEffectiveProviderPrivacy(undefined, settings.data_collection);
  return Object.keys(providerConfig).length > 0 ? providerConfig : undefined;
}
