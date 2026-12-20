import { getOrganizationProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/provider-privacy';
import {
  composeProviderPreferences,
  type getEffectiveProviderPrivacy,
} from '@kilocode/web-shared/lib/ai-gateway/provider-privacy';
import type { OpenRouterProviderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { withoutVirtualProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';
import {
  normalizeInferenceProviderId,
  openRouterToVercelInferenceProviderId,
} from './providers/openrouter/inference-provider-id';
import type { OrganizationSettings } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  getEffectiveModelDecision,
  type EffectiveModelDecision,
  type EffectiveOrganizationModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import type { ProviderLookup } from '@kilocode/web-shared/lib/model-allow.server';

/** Shares a per-model policy decision lookup across concurrent checks. */
export type ModelDecisionLookup = (modelId: string) => Promise<EffectiveModelDecision>;

export type ModelProviderAccess = {
  /** The member's decision for the model, or undefined outside an organization policy. */
  groupDecision: EffectiveModelDecision | undefined;
  /** The providers the policy lets serve the model, or undefined when it restricts none. */
  allowedProviders: ReadonlySet<string> | undefined;
  /** The provider routing settings the request runs under, when the organization changes them. */
  effectiveProviderConfig: OpenRouterProviderConfig | undefined;
  /** The organization's providers and the request's own leave no provider to route to. */
  providerPreferencesExhausted: boolean;
};

/** Auto candidate providers use OpenRouter slugs, but the request can also name Vercel ids. */
export function autoProviderPreferences(
  provider: Pick<OpenRouterProviderConfig, 'only' | 'ignore'> | undefined
) {
  const only = provider?.only?.length
    ? new Set(provider.only.map(id => normalizeInferenceProviderId(id)))
    : undefined;
  // Ignoring an endpoint (deepinfra/turbo) leaves the provider's other endpoints eligible.
  const ignored = new Set(
    (provider?.ignore ?? [])
      .filter(id => !id.includes('/'))
      .map(id => normalizeInferenceProviderId(id))
  );
  const matches = (set: ReadonlySet<string>, id: string) =>
    set.has(id) || set.has(openRouterToVercelInferenceProviderId(id));
  return {
    ignoredVercel: new Set([...ignored].map(openRouterToVercelInferenceProviderId)),
    ignores: (id: string) => matches(ignored, id),
    allows: (id: string) => !only || matches(only, id),
  };
}

/**
 * The provider restrictions a request for `model` routes under: the member's policy decision and
 * the organization's privacy and provider routes composed over the request's own provider object.
 * Provider selection and the inference region auto-routing check both derive them here.
 */
export async function resolveModelProviderAccess(params: {
  model: string;
  groupPolicy: EffectiveOrganizationModelPolicy | null;
  settings: OrganizationSettings | undefined;
  requestProvider: OpenRouterProviderConfig | undefined;
  effectivePrivacy: ReturnType<typeof getEffectiveProviderPrivacy>;
  /** A shared decision lookup, so concurrent denial branches evaluate each model once. */
  getDecision?: ModelDecisionLookup;
  /** The request's batched provider slug lookup. */
  providerLookup?: ProviderLookup;
}): Promise<ModelProviderAccess> {
  const {
    model,
    groupPolicy,
    settings,
    requestProvider,
    effectivePrivacy,
    getDecision,
    providerLookup,
  } = params;
  const groupDecision = groupPolicy
    ? getDecision
      ? await getDecision(model)
      : providerLookup
        ? await getEffectiveModelDecision(groupPolicy, model, providerLookup)
        : await getEffectiveModelDecision(groupPolicy, model)
    : undefined;
  // An `organization_provider` denial means no allowed provider serves the model.
  const allowedProviders = groupDecision
    ? groupDecision.allowed
      ? groupDecision.eligibleProviderRoutes
      : new Set<string>()
    : undefined;
  const organizationOnly = groupDecision?.eligibleProviderRoutes
    ? withoutVirtualProvider([...groupDecision.eligibleProviderRoutes])
    : undefined;
  if (!getOrganizationProviderPrivacy(settings) && !organizationOnly) {
    return {
      groupDecision,
      allowedProviders,
      effectiveProviderConfig: undefined,
      providerPreferencesExhausted: false,
    };
  }
  const composed = composeProviderPreferences({
    requestProvider,
    organizationOnly,
    effectivePrivacy,
  });
  return composed.kind === 'none'
    ? {
        groupDecision,
        allowedProviders,
        effectiveProviderConfig: undefined,
        providerPreferencesExhausted: true,
      }
    : {
        groupDecision,
        allowedProviders,
        effectiveProviderConfig: composed.provider,
        providerPreferencesExhausted: false,
      };
}
