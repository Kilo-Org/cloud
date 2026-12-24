import type { NextResponse as NextResponseType } from 'next/server';
import type { User } from '@kilocode/db';
import { isOrganizationBot } from '@kilocode/web-shared/lib/ai-gateway/organization-bot';
import {
  getProvider,
  type GetProviderResult,
  type ProviderRoute,
} from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import type { ProviderType } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import type { FailoverRoute } from '@kilocode/web-shared/lib/ai-gateway/providers/route-failover';
import type { AiProviderMetadataCapture } from '@kilocode/web-shared/lib/r2/kilo-routing-decision';
import {
  getOrganizationGatewaySettings,
  type OrganizationGatewaySettings,
} from '@kilocode/web-shared/lib/ai-gateway/providers/organization-gateway-settings';
import {
  dataCollectionPolicyRejection,
  gatewaySettingsRejection,
  paidUsageRejection,
} from '@kilocode/web-shared/lib/ai-gateway/gateway-admission';
import { GatewayRoutingConfigUnavailableError } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-config';
import { temporarilyUnavailableResponse } from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
import { resolveOpenRouterModelAlias } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  remainingOnlyProviders,
  withIgnoredProviders,
} from '@kilocode/web-shared/lib/ai-gateway/providers/apply-provider-specific-logic';
import { canRouteToVercelInRegionForAdmission } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import { getByokOnlyProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config';
import {
  isGatewayBackend,
  tracksByokCost,
} from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';
import { getProviderSlugsForModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import { withoutVirtualProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';
import { isNonTrialEnterpriseOrganization } from '@kilocode/web-shared/lib/organizations/non-trial-enterprise';
import {
  getDirectByokModel,
  type DirectByokPolicyTarget,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import {
  isInferenceProviderUserByok,
  type StoredByokKeys,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import {
  isVercelUserByokProviderAllowed,
  normalizeInferenceProviderId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import type { CustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { resolveByokKiloCreditsFallback } from '@kilocode/web-shared/lib/ai-gateway/byok/kilo-credits-fallback';
import {
  allowedInferenceProviders,
  apiKindNotSupportedResponse,
  efficientPoolBlockedResponse,
  inferenceProvidersNotAllowedResponse,
  inferenceRegionRefusedResponse,
  unknownModelResponse,
  modelNotAllowedResponse,
  organizationAutoConfigurationResponse,
  unavailableModelResponse,
} from '@kilocode/web-shared/lib/ai-gateway/model-routing-responses';
import {
  byokKiloCreditsFallbackRefusedResponse,
  claudeBillingReconnectResponse,
  claudeBillingUnavailableResponse,
  credentialUnreadableResponse,
  directByokCatalogOnlyMessage,
  directByokCatalogOnlyResponse,
  kiloCreditsFallbackHint,
} from '@kilocode/web-shared/lib/ai-gateway/byok-error-responses';
import type { BalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import type { OpenRouterProviderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { isAnonymousContext, type AnonymousUserContext } from '@kilocode/web-shared/lib/anonymous';
import {
  isConfiguredUnavailableModel,
  isUnavailableModel,
} from '@kilocode/web-shared/lib/ai-gateway/unavailable-models';
import { ORG_AUTO_MODEL } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { resolveModelProviderAccess } from '@kilocode/web-shared/lib/ai-gateway/model-provider-access';
import {
  allowsInferenceProviderUserByok,
  isModelAllowedForProviderKey,
  type EffectiveOrganizationModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import type { getEffectiveProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/provider-privacy';
import type { ValidatedGatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy-request';
import type { AdmittedModelResolution } from '@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy-model-resolution';
import { ISOLATED_INFERENCE_MODEL } from './isolated-inference';

/**
 * The OpenRouter provider slug each delegated route stands for in the organization provider
 * policy. A delegated route serves the request from its own upstream, so the policy is compared
 * with that provider directly.
 */
const DELEGATED_ROUTE_POLICY_PROVIDER_ID: Partial<Record<ProviderType, string>> = {
  'claude-billing': 'anthropic',
  'openai-chatgpt': 'openai',
};

type ProviderPolicyInput = {
  request: ValidatedGatewayRequest;
  /** The resolved model id, lowercased. */
  model: string;
  /** The request's own provider object, before privacy and organization policy replaced it. */
  requestProvider: OpenRouterProviderConfig | undefined;
  customLlm: CustomLlm | null;
  modelResolution: AdmittedModelResolution;
  user: User | AnonymousUserContext;
  organizationId: string | undefined;
  botId: string | undefined;
  countryCode: string | null;
  /** The `x-kilocode-taskid` header. */
  taskId: string | null;
  boundedSpending: boolean;
  providerMetadataCapture: AiProviderMetadataCapture | undefined;
  effectivePrivacy: ReturnType<typeof getEffectiveProviderPrivacy>;
  balanceAndSettingsPromise: Promise<BalanceAndOrgSettings>;
  organizationGroupPolicyPromise: Promise<EffectiveOrganizationModelPolicy | null>;
  /** A benchmark measurement: Kilo's own route only, no stored key and no subscription route. */
  managedRoutesOnly?: boolean;
  isolated?: boolean;
  /**
   * Tags an authoritative pre-provider payer refusal with the Worker's reason so it can rotate
   * to another payer. Only identity, membership and balance/allowance refusals qualify: they
   * prove no provider call. A raw provider 402 never passes here.
   */
  markPayerRefusal?: (reason: 'payment_refused' | 'payer_unavailable') => NextResponseType<unknown>;
  /** The caller's stored keys, read at most once per request (see `GetProviderInput`). */
  loadStoredByokKeys?: () => Promise<StoredByokKeys>;
};

type ProviderPolicyResult =
  | {
      ok: true;
      /** The first of `getProvider`'s routes, which the policy admits. */
      route: ProviderRoute;
      /** `getProvider`'s later routes, each resolving to null when the policy refuses it. */
      failoverRoutes: readonly FailoverRoute[];
      isNonTrialEnterprise: boolean;
      /**
       * The organization's inference region. Only a route Kilo pays for through the Vercel AI
       * Gateway is pinned to it (see `getRouteInferenceRegion`).
       */
      dataRegion: OrganizationGatewaySettings['dataRegion'];
    }
  | { ok: false; response: NextResponseType<unknown> };

async function resolveAccessCheck(input: ProviderPolicyInput) {
  const { settings } = await input.balanceAndSettingsPromise;
  const { groupDecision, allowedProviders, effectiveProviderConfig, providerPreferencesExhausted } =
    await resolveModelProviderAccess({
      model: input.model,
      groupPolicy: await input.organizationGroupPolicyPromise,
      settings,
      requestProvider: input.requestProvider,
      effectivePrivacy: input.effectivePrivacy,
    });
  return {
    allowedProviders,
    effectiveProviderConfig,
    groupModelAllowed: groupDecision?.allowed ?? true,
    groupModelAllowedForInferenceProviderUserByok: groupDecision
      ? allowsInferenceProviderUserByok(groupDecision)
      : true,
    // A public custom LLM answers its own provider_not_allowed response, which names the
    // providers the model needs, so it keeps that answer instead of the generic refusal.
    groupProvidersAllowed: !providerPreferencesExhausted || !!input.customLlm?.definition.public,
    providerPreferencesExhausted,
  };
}

/** The providers that serve the model on Kilo's own accounts, for a refusal to name. */
async function kiloServableProviders(
  model: string,
  kiloIgnoredProviders: readonly string[]
): Promise<string[]> {
  const ignored = new Set(kiloIgnoredProviders);
  return withoutVirtualProvider([...(await getProviderSlugsForModel(model))])
    .filter(provider => !ignored.has(provider))
    .sort();
}

async function resolveIsNonTrialEnterprise(input: ProviderPolicyInput): Promise<boolean> {
  if (!input.organizationId) return false;
  const { plan } = await input.balanceAndSettingsPromise;
  if (plan !== 'enterprise') return false;
  return await isNonTrialEnterpriseOrganization(input.organizationId, readDb);
}

/**
 * Selects the provider for the resolved model and applies balance, organization, data-collection
 * and custom LLM provider policy, rewriting the request's provider object to match.
 */
export async function resolveProviderAndPolicy(
  input: ProviderPolicyInput
): Promise<ProviderPolicyResult> {
  const { request, model, user, modelResolution } = input;
  const reject = (response: NextResponseType<unknown>) => ({ ok: false, response }) as const;
  const orgAutoRouteTarget =
    modelResolution.kind === 'routed' && modelResolution.autoModel === ORG_AUTO_MODEL.id
      ? modelResolution.routingTarget
      : null;
  const poolRouted = modelResolution.kind === 'routed' && modelResolution.poolRouted;

  let accessCheck: ReturnType<typeof resolveAccessCheck> | undefined;
  const getAccessCheck = () => (accessCheck ??= resolveAccessCheck(input));
  const isAnonymous = isAnonymousContext(user);
  /** Whether the organization policy admits the model served by this one provider. */
  const isModelAllowedForPolicyProvider = async (policyProviderId: string) => {
    const groupPolicy = await input.organizationGroupPolicyPromise;
    return (
      !groupPolicy || (await isModelAllowedForProviderKey(groupPolicy, model, policyProviderId))
    );
  };
  /**
   * Whether the organization policy admits the model served by a catalog-mode direct BYOK key. The
   * organization configured its own private providers, so its provider allow-lists do not restrict them.
   */
  const isDirectByokServingAllowed = async (target: DirectByokPolicyTarget) =>
    target.kind === 'provider'
      ? isModelAllowedForPolicyProvider(target.providerSlug)
      : !isAnonymous &&
        !!input.organizationId &&
        (await getAccessCheck()).groupModelAllowedForInferenceProviderUserByok;

  const isNonTrialEnterprise = await resolveIsNonTrialEnterprise(input);
  const kiloIgnoredProviders = await getByokOnlyProviders(model, isNonTrialEnterprise);
  const organizationAccount = input.organizationId
    ? await input.balanceAndSettingsPromise
    : undefined;
  const byokKiloCreditsFallback = isAnonymousContext(user)
    ? false
    : resolveByokKiloCreditsFallback(
        input.organizationId
          ? { kind: 'organization', settings: organizationAccount?.settings }
          : { kind: 'user', user }
      );
  const organizationGatewaySettings = getOrganizationGatewaySettings({
    id: input.organizationId,
    plan: organizationAccount?.plan,
    settings: organizationAccount?.settings,
  });
  let getProviderResult: GetProviderResult;
  try {
    if (input.isolated) {
      if (model !== ISOLATED_INFERENCE_MODEL || isAnonymous)
        return reject(modelNotAllowedResponse());
      getProviderResult = {
        kind: 'provider',
        routes: [
          () =>
            Promise.resolve({
              provider: { ...OPENROUTER, refuseRedirects: true },
              userByok: null,
              isFree: false,
              bypassAccessCheck: false,
            }),
        ],
      };
    } else
      getProviderResult = await getProvider({
        requestedModel: model,
        request,
        user,
        organizationId: input.organizationId,
        botId: input.botId,
        boundedSpending: input.boundedSpending,
        countryCode: input.countryCode,
        taskId: input.taskId,
        getRoutingProviderConfig: async () =>
          (isAnonymous ? undefined : (await getAccessCheck()).effectiveProviderConfig) ??
          request.body.provider,
        getAllowedProviders: async () =>
          isAnonymous ? undefined : (await getAccessCheck()).allowedProviders,
        isDirectByokProviderAllowed: isDirectByokServingAllowed,
        kiloIgnoredProviders,
        openRouterDisabled: organizationGatewaySettings.openRouterDisabled,
        managedRoutesOnly: input.managedRoutesOnly,
        onDecision: decision => input.providerMetadataCapture?.captureRoutingDecision(decision),
        loadStoredByokKeys: input.loadStoredByokKeys,
        byokKiloCreditsFallback,
        // An auto model always may fall back; see `GetProviderInput.autoModel`.
        autoModel: modelResolution.kind === 'routed',
      });
  } catch (error) {
    if (error instanceof GatewayRoutingConfigUnavailableError) {
      return reject(temporarilyUnavailableResponse());
    }
    throw error;
  }
  if (getProviderResult.kind === 'chatgpt-connection-unreadable') {
    return reject(
      credentialUnreadableResponse('chatgpt', kiloCreditsFallbackHint(input.organizationId))
    );
  }
  if (getProviderResult.kind === 'byok-key-unreadable') {
    return reject(
      credentialUnreadableResponse(
        'byok',
        // A provider's own model id has no other route, whatever the setting.
        getProviderResult.providerModelId ? null : kiloCreditsFallbackHint(input.organizationId)
      )
    );
  }
  if (getProviderResult.kind === 'byok-kilo-credits-fallback-refused') {
    // A configured BYOK route could not serve, and the owner does not allow Kilo credits instead.
    return reject(
      byokKiloCreditsFallbackRefusedResponse(getProviderResult.reasons, input.organizationId)
    );
  }
  if (getProviderResult.kind === 'custom-llm-credential-unreadable') {
    // Only a caller who may use the custom LLM gets here, so the response reveals nothing new.
    return reject(credentialUnreadableResponse('custom-llm', null));
  }
  if (getProviderResult.kind === 'claude-billing-reconnect') {
    // The organization's Claude link was connected by a person who is gone.
    // Only an owner reconnecting it changes the outcome.
    return reject(claudeBillingReconnectResponse(getProviderResult.message, input.organizationId));
  }
  if (getProviderResult.kind === 'claude-billing-unavailable') {
    // The owner's Claude billing connection cannot bill. Never serve it on
    // another payer's allowance without telling them.
    return reject(
      claudeBillingUnavailableResponse(
        getProviderResult.message,
        getProviderResult.retryable === true,
        input.organizationId
      )
    );
  }
  if (getProviderResult.kind === 'byok-private-provider-unavailable' && orgAutoRouteTarget) {
    // The organization chose the target itself, so it may learn why its private provider cannot serve it.
    return reject(
      organizationAutoConfigurationResponse(
        `Organization Auto route target '${orgAutoRouteTarget}' is unavailable because no enabled private provider of this organization serves it.`
      )
    );
  }
  if (
    getProviderResult.kind === 'custom-llm-unavailable' ||
    getProviderResult.kind === 'byok-private-provider-unavailable'
  ) {
    // Same response as an unknown model id, so callers cannot probe for custom LLMs or private providers.
    return reject(unknownModelResponse(model));
  }
  if (getProviderResult.kind === 'direct-byok-catalog-only') {
    // Falling through to the managed gateway would fail later with a misleading unknown-model error.
    const message = directByokCatalogOnlyMessage({
      model,
      keyLabel: getProviderResult.keyLabel,
      catalogModelId: getProviderResult.catalogModelId,
    });
    return reject(
      orgAutoRouteTarget
        ? organizationAutoConfigurationResponse(
            `Organization Auto route target '${orgAutoRouteTarget}' is unavailable: ${message}`
          )
        : directByokCatalogOnlyResponse(message)
    );
  }
  if (getProviderResult.kind === 'direct-byok-unsupported-api-kind') {
    return reject(
      apiKindNotSupportedResponse(
        request.kind,
        getProviderResult.supportedApiKinds,
        getProviderResult.keyLabel
      )
    );
  }
  /** Why the policy refuses the route, or null when it may serve the request. */
  const routeRejection = async (
    route: ProviderRoute
  ): Promise<NextResponseType<unknown> | null> => {
    const providerType = route.provider.type;
    const delegatedPolicyProviderId = DELEGATED_ROUTE_POLICY_PROVIDER_ID[providerType];
    if (
      delegatedPolicyProviderId &&
      !(await isModelAllowedForPolicyProvider(delegatedPolicyProviderId))
    ) {
      return modelNotAllowedResponse();
    }
    const gatewayRejection = gatewaySettingsRejection(organizationGatewaySettings, {
      provider: {
        type: providerType,
        apiUrl: route.provider.apiUrlOverrides[request.kind] ?? route.provider.apiUrl,
      },
      userByok: route.userByok,
    });
    if (gatewayRejection) return gatewayRejection;
    const dataRegion = organizationGatewaySettings.dataRegion;
    if (dataRegion !== null && route.provider.type === 'vercel' && route.userByok === null) {
      const routingProvider =
        isAnonymous || route.bypassAccessCheck
          ? request.body.provider
          : ((await getAccessCheck()).effectiveProviderConfig ?? request.body.provider);
      const admitted = await canRouteToVercelInRegionForAdmission(
        model,
        withIgnoredProviders(routingProvider, kiloIgnoredProviders),
        dataRegion,
        'language'
      );
      if (!admitted) {
        return poolRouted
          ? efficientPoolBlockedResponse()
          : inferenceRegionRefusedResponse(dataRegion);
      }
    }
    if (orgAutoRouteTarget) {
      try {
        const directByokTarget = await getDirectByokModel(orgAutoRouteTarget);
        if (directByokTarget && route.provider.type !== 'direct-byok') {
          return organizationAutoConfigurationResponse(
            `Organization Auto route target '${orgAutoRouteTarget}' is unavailable because this organization does not have an enabled BYOK credential for ${directByokTarget.provider.id}.`
          );
        }
      } catch {
        return organizationAutoConfigurationResponse(
          'Organization Auto could not validate this route target against the current model catalog.'
        );
      }
    }

    if (!route.provider.supportedChatApis.includes(request.kind)) {
      return apiKindNotSupportedResponse(
        request.kind,
        route.provider.supportedChatApis,
        route.provider.directByokKeyLabel
      );
    }

    const unavailableCheck =
      modelResolution.kind === 'direct' ? isUnavailableModel : isConfiguredUnavailableModel;
    const resolvedUnavailableTarget = input.isolated
      ? model
      : await resolveOpenRouterModelAlias(model);
    const signedEntryModel =
      modelResolution.kind === 'routed' ? modelResolution.signedEntryModel : undefined;
    if (
      (await unavailableCheck(model)) ||
      (resolvedUnavailableTarget !== model &&
        (await unavailableCheck(resolvedUnavailableTarget))) ||
      (signedEntryModel !== undefined &&
        signedEntryModel !== model &&
        (await unavailableCheck(signedEntryModel)))
    ) {
      console.warn(`Request resolved to unavailable model ${model}; rejecting.`);
      return unavailableModelResponse();
    }

    // Skip balance/org checks for anonymous users - they can only use free models
    if (!isAnonymousContext(user)) {
      const creditsBlocked = paidUsageRejection({
        user,
        organizationId: input.organizationId,
        account: await input.balanceAndSettingsPromise,
        funding:
          route.isFree || route.skipBalanceCheck
            ? 'exempt'
            : !route.userByok
              ? 'credits'
              : tracksByokCost(providerType, !!route.pricing)
                ? 'tracked-byok'
                : 'exempt',
        organizationBot: isOrganizationBot(input.botId),
      });
      if (creditsBlocked) {
        // A benchmark payer that cannot fund this call is a trusted pre-provider refusal: the
        // Worker may detach it and try the next payer.
        if (input.markPayerRefusal) return input.markPayerRefusal('payment_refused');
        return await creditsBlocked();
      }
    }

    // Organization model and provider policies cover catalog ids. The exemption here is
    // intentional: a bespoke direct-BYOK id, a non-public custom LLM and the local fake LLM
    // already require explicit admin opt-in. `llm-proxy.ts` merges the organization provider
    // privacy into `request.body.provider` before routing, so the data-collection policy below
    // still applies to these routes.
    if (isAnonymous || route.bypassAccessCheck) return null;
    const {
      allowedProviders,
      groupModelAllowed,
      groupModelAllowedForInferenceProviderUserByok,
      groupProvidersAllowed,
    } = await getAccessCheck();

    if (route.provider.type === 'direct-byok') {
      // A catalog-mode direct BYOK key is the request's only route, so the policy is checked
      // against its target alone: the key's provider, or for the organization's own private provider, only
      // the model policy. Routing already skips keys it rejects.
      if (
        !route.directByokPolicyTarget ||
        !(await isDirectByokServingAllowed(route.directByokPolicyTarget))
      ) {
        return poolRouted ? efficientPoolBlockedResponse() : modelNotAllowedResponse();
      }
      return null;
    }
    const modelAllowed = isInferenceProviderUserByok(route.userByok)
      ? groupModelAllowedForInferenceProviderUserByok
      : groupModelAllowed;
    if (!modelAllowed) {
      return poolRouted ? efficientPoolBlockedResponse() : modelNotAllowedResponse();
    }
    if (!groupProvidersAllowed) return modelNotAllowedResponse();
    if (route.userByok === null && isGatewayBackend(providerType)) {
      // Kilo's ignored providers would leave the upstream no provider to route to, so refuse here
      // and name the providers that could serve the model instead.
      const { effectiveProviderConfig } = await getAccessCheck();
      const routingProvider = effectiveProviderConfig ?? request.body.provider;
      // Without an organization allow-list, the request's own `ignore` is not folded into `only`.
      // An endpoint such as `deepinfra/turbo` leaves the provider's other endpoints eligible.
      const requestIgnored = (routingProvider?.ignore ?? [])
        .filter(provider => !provider.includes('/'))
        .map(provider => normalizeInferenceProviderId(provider))
        .filter(provider => !kiloIgnoredProviders.includes(provider));
      const requestRemaining = remainingOnlyProviders(routingProvider?.only, requestIgnored);
      if (
        requestRemaining?.length &&
        remainingOnlyProviders(requestRemaining, kiloIgnoredProviders)?.length === 0
      ) {
        return poolRouted
          ? efficientPoolBlockedResponse()
          : inferenceProvidersNotAllowedResponse(
              await kiloServableProviders(model, kiloIgnoredProviders)
            );
      }
    }
    if (
      route.provider.type === 'vercel' &&
      route.userByok?.some(
        byok => !isVercelUserByokProviderAllowed(byok.providerId, allowedProviders)
      )
    ) {
      return modelNotAllowedResponse();
    }
    return null;
  };

  const [resolveFirstRoute, ...resolveFailoverRoutes] = getProviderResult.routes;
  let route;
  try {
    route = await resolveFirstRoute();
  } catch (error) {
    if (error instanceof GatewayRoutingConfigUnavailableError) {
      return reject(temporarilyUnavailableResponse());
    }
    throw error;
  }
  const rejection = await routeRejection(route);
  if (rejection) return reject(rejection);

  // Exempt routes already carry the organization provider privacy that `llm-proxy.ts` applied
  // before routing, so the data-collection policy below reads the same preference on both paths.
  if (!isAnonymous && !route.bypassAccessCheck) {
    const { effectiveProviderConfig } = await getAccessCheck();
    if (effectiveProviderConfig) {
      request.body.provider = effectiveProviderConfig;
    }
  }

  // Privacy restrictions follow the model receiving the prompt, even for a paid alias.
  // Direct BYOK routes drop the provider object before the request leaves, so Kilo neither
  // verifies nor enforces `zdr` or prompt retention at an organization's private provider, even
  // when it serves a catalog id.
  if (!input.isolated) {
    const dataCollectionModel = await resolveOpenRouterModelAlias(model);
    const dataCollectionRejected = await dataCollectionPolicyRejection(
      dataCollectionModel,
      request.body.provider,
      route.provider.type
    );
    if (dataCollectionRejected) return reject(dataCollectionRejected);
  }

  if (input.customLlm?.definition.public) {
    // Organization policy composes the forwarded provider object, so intersect the caller's own
    // only/ignore lists, the organization's, and the declared providers, and forward only that
    // intersection.
    const declaredProviders = input.customLlm.definition.public.inference_providers;
    const providerPreferencesExhausted =
      !isAnonymous && (await getAccessCheck()).providerPreferencesExhausted;
    const eligibleProviders = providerPreferencesExhausted
      ? []
      : allowedInferenceProviders(declaredProviders, input.requestProvider, request.body.provider);
    if (eligibleProviders.length === 0) {
      return reject(inferenceProvidersNotAllowedResponse(declaredProviders));
    }
    if (eligibleProviders.length < declaredProviders.length) {
      request.body.provider = { ...request.body.provider, only: eligibleProviders };
    }
  }

  const failoverRoutes = resolveFailoverRoutes.map(
    resolveRoute => async (): Promise<ProviderRoute | null> => {
      let failoverRoute: ProviderRoute | null;
      try {
        failoverRoute = await resolveRoute();
      } catch (error) {
        if (error instanceof GatewayRoutingConfigUnavailableError) throw error;
        console.error('[route-failover] Skipping a failover route that could not be resolved', {
          errorType: error instanceof Error ? error.name : 'unknown',
        });
        return null;
      }
      if (!failoverRoute) {
        console.error(
          '[route-failover] Skipping a failover route whose key could not be decrypted'
        );
        return null;
      }
      if (await routeRejection(failoverRoute)) {
        console.warn('[route-failover] Skipping a failover route the policy refuses', {
          providerIds: failoverRoute.userByok?.map(byok => byok.providerId) ?? [],
        });
        return null;
      }
      return failoverRoute;
    }
  );

  return {
    ok: true,
    route,
    failoverRoutes,
    isNonTrialEnterprise,
    dataRegion: organizationGatewaySettings.dataRegion,
  };
}
