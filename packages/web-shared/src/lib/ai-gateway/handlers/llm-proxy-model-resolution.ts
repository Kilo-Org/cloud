import {
  isOrganizationBot,
  resolveGatewayPrincipalUserId,
} from '@kilocode/web-shared/lib/ai-gateway/organization-bot';
import { GatewayRoutingConfigUnavailableError } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-config';
import { after, type NextResponse } from 'next/server';
import {
  AUTO_DECISION_HEADER,
  AUTO_ROUTING_CLASSIFIER_MODEL,
  customRouterModelId,
  isCustomRouterModelId,
  isVirtualAutoModelId,
  type AutoRouter,
  type CustomRouterErrorCode,
  type CustomRouterReference,
  type redactProviderHints,
} from '@kilocode/auto-routing-contracts';
import {
  AUTO_ROUTING_FALLBACK_MODELS,
  AUTO_ROUTING_REGIONAL_FALLBACK_ALIASES,
  isKiloAutoModel,
  KILO_AUTO_BALANCED_MODEL,
  KILO_AUTO_EFFICIENT_MODEL,
  KILO_AUTO_FRONTIER_MODEL,
  ORG_AUTO_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import {
  applyResolvedAutoModel,
  applyResolvedModel,
  type BuiltInRoutingOutcome,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model/resolution';
import type { AutoFreeStickiness } from '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-stickiness';
import { gatewaySessionId } from '@kilocode/web-shared/lib/ai-gateway/session-cache';
import { toRoutingUsageMetadata } from '@kilocode/web-shared/lib/ai-gateway/auto-model/routing-usage-metadata';
import { ROUTING_OUTCOME_CODES } from '@kilocode/usage-contracts';
import { decideCustomRouter } from '@kilocode/web-shared/lib/ai-gateway/auto-model/custom-router';
import {
  checkAutoDecision,
  type AutoDecisionRejection,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-decision';
import {
  fetchCustomRouterDecision,
  fetchEfficientAutoDecision,
  type DecisionRoutingUsage,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-decision';
import {
  candidateModelIdsFromTable,
  collectDataCollectionRequiredAutoRoutingModelIds,
  collectDeniedAutoRoutingModelIds,
  createPolicyEvaluationMemo,
  dataCollectionRequiredAutoRoutingCandidates,
  deniedAutoRoutingCandidates,
  policyNeedsCandidateEvaluation,
  type PolicyEvaluationMemo,
  type PrivacyCandidateOptions,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-denied-models';
import {
  getConfiguredUnavailableModelIdSet,
  isConfiguredUnavailableModel,
} from '@kilocode/web-shared/lib/ai-gateway/unavailable-models';
import { getPermittedClassifiers } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-classifier-policy';
import { getCachedRoutingTable } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-table-cache';
import { resolveOpenRouterModelAlias } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { byokOnlyIneligibleCandidates } from '@kilocode/web-shared/lib/ai-gateway/byok-only-candidates';
import {
  gatewaySettingsIneligibleCandidates,
  type GatewaySettingsRouting,
} from '@kilocode/web-shared/lib/ai-gateway/gateway-settings-candidates';
import {
  createBatchedProviderLookup,
  resolveModelProviderAccess,
} from '@kilocode/web-shared/lib/ai-gateway/model-provider-access';
import { openRouterServesAllowedProvider as openRouterServesAllowedProviderForRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/free-model-route-eligibility';
import { withIgnoredProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/apply-provider-specific-logic';
import { getByokOnlyProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config';
import { shouldRouteToVercel } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import { isLatestAliasId } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { isNonTrialEnterpriseOrganization } from '@kilocode/web-shared/lib/organizations/non-trial-enterprise';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { AUTO_ROUTING_DECISION_SECRET } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  createDirectByokReferenceResolver,
  getDirectByokModel,
  supportsCatalogMode,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import {
  enabledStoredByokKeys,
  type StoredByokKeys,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { isByokPrivateModelId } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider';
import type { getEffectiveProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/provider-privacy';
import { isDataCollectionExplicitlyDisallowed } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  paidModelAuthRequiredResponse,
  temporarilyUnavailableResponse,
} from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
import { getOrganizationGatewaySettings } from '@kilocode/web-shared/lib/ai-gateway/providers/organization-gateway-settings';
import {
  autoRoutingUnavailableResponse,
  customRouterErrorResponse,
  invalidAutoDecisionResponse,
  noFreeModelsAvailableResponse,
  organizationAutoConfigurationResponse,
} from '@kilocode/web-shared/lib/ai-gateway/model-routing-responses';
import { logMicrodollarUsage } from '@kilocode/web-shared/lib/ai-gateway/processUsage';
import type {
  AnswerRoutingUsage,
  MicrodollarUsageContext,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import { toMicrodollars } from '@kilocode/web-shared/lib/microdollars';
import type {
  GatewayCaller,
  gatewayUsageContextBase,
} from '@kilocode/web-shared/lib/ai-gateway/gateway-admission';
import type { BalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import {
  getEffectiveModelDecision,
  type EffectiveOrganizationModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import type {
  LlmProxyRequestHeaders,
  ValidatedGatewayRequest,
} from '@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy-request';

type AutoRoutingFailure =
  | { kind: 'caller_rejected'; response: NextResponse }
  | { kind: 'auth_required' }
  | { kind: 'decision_secret_missing' }
  | { kind: 'invalid_auto_decision'; reason: AutoDecisionRejection }
  | { kind: 'no_free_models_available' }
  | { kind: 'organization_auto_configuration'; message: string }
  | { kind: 'custom_router'; code: CustomRouterErrorCode; message: string }
  | { kind: 'unavailable' };

type ModelResolution =
  | { kind: 'direct' }
  | {
      kind: 'routed';
      autoModel: string;
      /**
       * Organization Auto can resolve through an intermediate route target before reaching a
       * concrete model. Kept for direct-BYOK ownership validation.
       */
      routingTarget: string | null;
      /** Original signed pool entry model id when redemption rewrote an alias to its concrete target. */
      signedEntryModel?: string;
      /**
       * Efficient/balanced, Frontier and custom routers pick from a pool, so a policy denial of the picked
       * model is an auto-routing failure rather than a plain model-not-allowed error.
       */
      poolRouted: boolean;
      /** Positive only for auto-routing workers still on the protocol that leaves billing to us. */
      classifierCostUsd: number;
      /** Reporting fields for an Auto Efficient or Frontier answer; null for every other route. */
      routingUsage: AnswerRoutingUsage | null;
      /** The kilo-auto/free session's sticky model, remembered once the upstream answers. */
      autoFreeStickiness?: AutoFreeStickiness;
    }
  | {
      kind: 'rejected';
      failure: AutoRoutingFailure;
      autoModel: string | null;
      classifierCostUsd: number;
    };

export type AdmittedModelResolution = Exclude<ModelResolution, { kind: 'rejected' }>;

type ModelResolutionContext = {
  request: ValidatedGatewayRequest;
  requestBodyText?: string;
  autoDecisionToken: string | null;
  headers: LlmProxyRequestHeaders;
  providerHints: ReturnType<typeof redactProviderHints>;
  effectivePrivacy: ReturnType<typeof getEffectiveProviderPrivacy>;
  callerPromise: Promise<GatewayCaller>;
  balanceAndSettingsPromise: Promise<BalanceAndOrgSettings>;
  organizationGroupPolicyPromise: Promise<EffectiveOrganizationModelPolicy | null>;
  /** The caller's stored keys, read at most once per request and shared with provider selection. */
  loadStoredByokKeys: () => Promise<StoredByokKeys>;
  /** Whether the request carries a spending cap, which keeps Kilo's route off Vercel. */
  boundedSpending: boolean;
  /** The validated product feature, copied onto the worker's classifier usage. */
  feature: string | null;
};

type RoutingCaller = { userId: string; organizationId: string | null; botId?: string };

function rejected(
  failure: AutoRoutingFailure,
  autoModel: string | null = null,
  classifierCostUsd = 0
): ModelResolution {
  return { kind: 'rejected', failure, autoModel, classifierCostUsd };
}

/** The principal every personal accounting field of this request names. */
function routingPrincipalKiloUserId(caller: RoutingCaller): string {
  return resolveGatewayPrincipalUserId(caller);
}

// Custom routers and signed CLI decisions bill an account, so they never fall through to
// anonymous handling.
async function authenticatedRoutingCaller(
  callerPromise: ModelResolutionContext['callerPromise']
): Promise<{ caller: RoutingCaller } | { failure: AutoRoutingFailure }> {
  const caller = await callerPromise;
  if (caller.kind === 'rejected')
    return { failure: { kind: 'caller_rejected', response: caller.response } };
  if (caller.kind === 'anonymous') return { failure: { kind: 'auth_required' } };
  return {
    caller: {
      userId: caller.user.id,
      organizationId: caller.organizationId ?? null,
      botId: caller.botId,
    },
  };
}

/**
 * How the request routes under the organization's gateway settings, or null when they leave
 * OpenRouter on, so every Kilo route stays open.
 */
async function resolveGatewaySettingsRouting(
  ctx: ModelResolutionContext
): Promise<GatewaySettingsRouting | null> {
  const caller = await ctx.callerPromise;
  if (caller.kind !== 'signed-in' || !caller.organizationId) return null;
  const organizationId = caller.organizationId;
  const { plan, settings } = await ctx.balanceAndSettingsPromise;
  const { openRouterDisabled, dataRegion } = getOrganizationGatewaySettings({
    id: organizationId,
    plan,
    settings,
  });
  // An inference region always turns OpenRouter off.
  if (!openRouterDisabled) return null;
  let isNonTrialEnterprise: Promise<boolean> | undefined;
  return {
    region: dataRegion,
    apiKind: ctx.request.kind,
    policy: await ctx.organizationGroupPolicyPromise,
    settings,
    requestProvider: ctx.request.body.provider,
    effectivePrivacy: ctx.effectivePrivacy,
    isNonTrialEnterprise: () =>
      (isNonTrialEnterprise ??=
        plan === 'enterprise'
          ? isNonTrialEnterpriseOrganization(organizationId, readDb)
          : Promise.resolve(false)),
    caller: { userId: caller.user.id, organizationId, botId: caller.botId },
    loadStoredByokKeys: ctx.loadStoredByokKeys,
  };
}

async function builtInRouteDenials(
  ctx: ModelResolutionContext,
  routing: GatewaySettingsRouting | null,
  candidateIds: () => Promise<readonly string[]>,
  free = false,
  memo?: PolicyEvaluationMemo
) {
  const sharedPolicy = memo
    ? {
        getModelDecision: memo.getDecision,
        ...(memo.providerLookup && { providerLookup: memo.providerLookup }),
      }
    : {};
  // With OpenRouter off, the Vercel eligibility check already applies BYOK-only rules.
  if (routing) {
    const routingWithPolicy = { ...routing, ...sharedPolicy };
    return gatewaySettingsIneligibleCandidates(
      free ? { ...routingWithPolicy, loadStoredByokKeys: null } : routingWithPolicy,
      await candidateIds()
    );
  }
  const caller = await ctx.callerPromise;
  return byokOnlyIneligibleCandidates(
    {
      apiKind: ctx.request.kind,
      policy: await ctx.organizationGroupPolicyPromise,
      effectivePrivacy: ctx.effectivePrivacy,
      requestProvider: ctx.request.body.provider,
      ...sharedPolicy,
      caller:
        caller.kind === 'signed-in'
          ? { userId: caller.user.id, organizationId: caller.organizationId, botId: caller.botId }
          : null,
      loadStoredByokKeys: free || caller.kind !== 'signed-in' ? null : ctx.loadStoredByokKeys,
    },
    candidateIds
  );
}

async function autoRoutingDenials(
  ctx: ModelResolutionContext,
  fromPolicy: (
    policy: EffectiveOrganizationModelPolicy,
    memo?: PolicyEvaluationMemo
  ) => Promise<string[]>,
  fromPrivacy: (options: PrivacyCandidateOptions) => Promise<string[]>,
  fromRoutes: (memo?: PolicyEvaluationMemo) => Promise<string[]>,
  candidateIds: () => Promise<readonly string[]>
): Promise<string[]> {
  const groupPolicy = await ctx.organizationGroupPolicyPromise;
  const checkPrivacy = isDataCollectionExplicitlyDisallowed(ctx.effectivePrivacy);
  const memo = groupPolicy
    ? createPolicyEvaluationMemo(groupPolicy, createBatchedProviderLookup(candidateIds))
    : undefined;
  const [deniedFromPolicy, deniedFromPrivacy, deniedFromGatewaySettings, configuredUnavailable] =
    await Promise.all([
      groupPolicy ? fromPolicy(groupPolicy, memo) : [],
      checkPrivacy
        ? fromPrivacy({
            zdr: ctx.effectivePrivacy.zdr === true,
            policy: groupPolicy,
            requestProvider: ctx.request.body.provider,
            apiKind: ctx.request.kind,
            memo,
          })
        : [],
      fromRoutes(memo),
      getConfiguredUnavailableModelIdSet(),
    ]);
  return [
    ...new Set([
      ...deniedFromPolicy,
      ...deniedFromPrivacy,
      ...deniedFromGatewaySettings,
      ...configuredUnavailable,
    ]),
  ];
}

function decisionRequest(ctx: ModelResolutionContext, caller: RoutingCaller) {
  return {
    apiKind: ctx.request.kind,
    body: ctx.request.body,
    providerHints: ctx.providerHints,
    classifierProvider: ctx.effectivePrivacy,
    bodyBytes: Buffer.byteLength(
      ctx.requestBodyText === undefined ? JSON.stringify(ctx.request.body) : ctx.requestBodyText
    ),
    userId: caller.userId,
    organizationId: caller.organizationId,
    sessionId: ctx.headers.sessionId,
    machineId: ctx.headers.machineId,
    clientRequestId: ctx.headers.clientRequestId,
    mode: ctx.headers.mode,
    userAgent: ctx.headers.userAgent,
    feature: ctx.feature,
    parentSessionId: ctx.headers.parentSessionId,
  };
}

async function resolveSignedDecision(
  ctx: ModelResolutionContext,
  token: string
): Promise<ModelResolution> {
  const auth = await authenticatedRoutingCaller(ctx.callerPromise);
  if ('failure' in auth) return rejected(auth.failure);
  let secret: string;
  try {
    secret = await readServerSecret('AUTO_ROUTING_DECISION_SECRET', AUTO_ROUTING_DECISION_SECRET);
  } catch {
    return rejected({ kind: 'decision_secret_missing' });
  }
  if (!secret) {
    console.error(`${AUTO_DECISION_HEADER} received but AUTO_ROUTING_DECISION_SECRET is unset`);
    return rejected({ kind: 'decision_secret_missing' });
  }
  const check = await checkAutoDecision({
    token,
    secret,
    nowMs: Date.now(),
    userId: auth.caller.userId,
    organizationId: auth.caller.organizationId,
    model: ctx.request.body.model,
    organizationBot: isOrganizationBot(auth.caller.botId),
  });
  if (check.kind === 'rejected') {
    return rejected({ kind: 'invalid_auto_decision', reason: check.reason });
  }
  const signedEntryModel = ctx.request.body.model;
  applyResolvedModel(ctx.request, check.resolved);
  return {
    kind: 'routed',
    autoModel: check.routerModelId,
    routingTarget: null,
    ...(signedEntryModel !== check.resolved.model ? { signedEntryModel } : {}),
    poolRouted: false,
    classifierCostUsd: 0,
    routingUsage: null,
  };
}

async function resolveAutoModelId(
  ctx: ModelResolutionContext,
  autoModel: string
): Promise<ModelResolution> {
  const requestedModel = ctx.request.body.model;
  if (isCustomRouterModelId(autoModel)) {
    const auth = await authenticatedRoutingCaller(ctx.callerPromise);
    if ('failure' in auth) return rejected(auth.failure, autoModel);
  }
  const isAutoEfficientId =
    autoModel === KILO_AUTO_EFFICIENT_MODEL.id || autoModel === KILO_AUTO_BALANCED_MODEL.id;
  // Set by whichever decision runs; resolution only sees the decision itself.
  let classifierCostUsd = 0;
  // The built-in decision's reporting fields, kept even when the gateway then serves its fallback.
  let builtInDecision: { tier: string; routingUsage: DecisionRoutingUsage | null } | null = null;
  let gatewaySettingsRouting: Promise<GatewaySettingsRouting | null> | undefined;
  const getGatewaySettingsRouting = () =>
    (gatewaySettingsRouting ??= resolveGatewaySettingsRouting(ctx));
  const routerDenials = new Map<
    AutoRouter,
    { deniedModelIds: string[]; tableCandidateIds: Promise<string[]> | undefined }
  >();
  const loadPermittedClassifiers = async () => {
    const [caller, { plan }, policy, routing] = await Promise.all([
      ctx.callerPromise,
      ctx.balanceAndSettingsPromise,
      ctx.organizationGroupPolicyPromise,
      getGatewaySettingsRouting(),
    ]);
    // Settings are not loaded for a member who cannot spend, such as a billing manager.
    if (caller.kind === 'signed-in' && caller.organizationId && !plan) {
      return { allowedClassifiers: {} };
    }
    return await getPermittedClassifiers({
      policy,
      privacy: ctx.effectivePrivacy,
      openRouterDisabled: routing !== null,
      dataRegion: routing?.region ?? null,
    });
  };

  const decisionForRouter = async (router: AutoRouter) => {
    const tier = router === 'frontier' ? KILO_AUTO_FRONTIER_MODEL.id : KILO_AUTO_EFFICIENT_MODEL.id;
    builtInDecision = { tier, routingUsage: null };
    const caller = await ctx.callerPromise;
    // The classifier uses Kilo's paid credential. Unauthenticated callers
    // must never spend classification without a user to attribute it to.
    if (caller.kind !== 'signed-in') return null;
    const routingCaller = {
      userId: caller.user.id,
      organizationId: caller.organizationId ?? null,
      botId: caller.botId,
    };
    const owner = {
      userId: routingPrincipalKiloUserId(routingCaller),
      organizationId: caller.organizationId ?? null,
    };
    // The candidates the denials evaluated, set only when one of them reads the routing table.
    let tableCandidateIds: Promise<string[]> | undefined;
    const getTableCandidateIds = () =>
      (tableCandidateIds ??= getCachedRoutingTable(router)
        .then(candidateModelIdsFromTable)
        .catch(() => []));
    const [deniedModelIds, permittedClassifiers] = await Promise.all([
      autoRoutingDenials(
        ctx,
        (policy, memo) => {
          if (policyNeedsCandidateEvaluation(policy)) void getTableCandidateIds();
          return memo
            ? collectDeniedAutoRoutingModelIds(policy, router, memo)
            : collectDeniedAutoRoutingModelIds(policy, router);
        },
        options => {
          void getTableCandidateIds();
          return collectDataCollectionRequiredAutoRoutingModelIds(router, options);
        },
        async memo =>
          builtInRouteDenials(
            ctx,
            await getGatewaySettingsRouting(),
            getTableCandidateIds,
            false,
            memo
          ),
        getTableCandidateIds
      ),
      loadPermittedClassifiers(),
    ]);
    routerDenials.set(router, { deniedModelIds, tableCandidateIds });
    const decisionParams = {
      ...decisionRequest(ctx, owner),
      ...(router === 'frontier' ? { router } : {}),
      requestedModel,
      deniedModelIds,
      ...permittedClassifiers,
    };
    const result = ctx.headers.traceContext
      ? await fetchEfficientAutoDecision(decisionParams, {
          traceContext: ctx.headers.traceContext,
        })
      : await fetchEfficientAutoDecision(decisionParams);
    classifierCostUsd = result?.costUsd ?? 0;
    builtInDecision = { tier, routingUsage: result?.routingUsage ?? null };
    const decision = result?.decision ?? null;
    if (!decision || isVirtualAutoModelId(decision.model)) return decision;
    if (deniedModelIds.includes(decision.model)) return null;
    // The worker can pick from a newer routing table than the gateway's cached copy, or from
    // any table when the gateway's is unavailable, so the denials above may not cover its pick.
    if (tableCandidateIds && (await tableCandidateIds).includes(decision.model)) return decision;
    const pick = [decision.model];
    const pickDenied = await autoRoutingDenials(
      ctx,
      (policy, memo) =>
        memo
          ? deniedAutoRoutingCandidates(policy, pick, memo)
          : deniedAutoRoutingCandidates(policy, pick),
      options => dataCollectionRequiredAutoRoutingCandidates(pick, options),
      async memo =>
        builtInRouteDenials(ctx, await getGatewaySettingsRouting(), async () => pick, false, memo),
      async () => pick
    );
    // Configured unavailability can include models other than this pick.
    return pickDenied.includes(decision.model) ? null : decision;
  };
  const resolveFallbackForRouter = async (router: AutoRouter): Promise<string | null> => {
    const state = routerDenials.get(router);
    const [tableCandidateIds, fallbackAlias, regionalAliases] = await Promise.all([
      state?.tableCandidateIds ??
        getCachedRoutingTable(router)
          .then(candidateModelIdsFromTable)
          .catch(() => []),
      resolveOpenRouterModelAlias(AUTO_ROUTING_FALLBACK_MODELS[router]),
      Promise.all(
        AUTO_ROUTING_REGIONAL_FALLBACK_ALIASES.map(alias => resolveOpenRouterModelAlias(alias))
      ),
    ]);
    const candidates = [
      ...new Set([fallbackAlias, ...regionalAliases, ...tableCandidateIds]),
    ].filter(id => !isLatestAliasId(id) && !isVirtualAutoModelId(id));
    if (candidates.length === 0) return null;
    const denied = new Set(state?.deniedModelIds ?? []);
    const tableCandidateSet = state?.tableCandidateIds
      ? new Set(tableCandidateIds)
      : new Set<string>();
    for (const candidate of candidates) {
      if (denied.has(candidate)) continue;
      if (tableCandidateSet.has(candidate)) return candidate;
      const pick = [candidate];
      const pickDenied = await autoRoutingDenials(
        ctx,
        (policy, memo) =>
          memo
            ? deniedAutoRoutingCandidates(policy, pick, memo)
            : deniedAutoRoutingCandidates(policy, pick),
        options => dataCollectionRequiredAutoRoutingCandidates(pick, options),
        async memo =>
          builtInRouteDenials(
            ctx,
            await getGatewaySettingsRouting(),
            async () => pick,
            false,
            memo
          ),
        async () => pick
      );
      if (!pickDenied.includes(candidate)) return candidate;
      denied.add(candidate);
    }
    return null;
  };
  const isStaticCandidateAllowed = async (modelId: string, free: boolean) => {
    const [policy, routing] = await Promise.all([
      ctx.organizationGroupPolicyPromise,
      getGatewaySettingsRouting(),
    ]);
    if (policy) {
      const denied = free
        ? !(await getEffectiveModelDecision(policy, modelId)).allowed
        : (await deniedAutoRoutingCandidates(policy, [modelId])).length > 0;
      if (denied) return false;
    }
    if (await isConfiguredUnavailableModel(modelId)) return false;
    if (
      isDataCollectionExplicitlyDisallowed(ctx.effectivePrivacy) &&
      (
        await dataCollectionRequiredAutoRoutingCandidates([modelId], {
          zdr: ctx.effectivePrivacy.zdr === true,
          policy,
          requestProvider: ctx.request.body.provider,
          apiKind: ctx.request.kind,
        })
      ).length > 0
    ) {
      return false;
    }
    return (await builtInRouteDenials(ctx, routing, async () => [modelId], free)).length === 0;
  };
  const customRouterDecision = async (reference: CustomRouterReference) => {
    const auth = await authenticatedRoutingCaller(ctx.callerPromise);
    if ('failure' in auth) {
      return {
        kind: 'rejected',
        code: 'unauthorized',
        message: 'Custom routers require an authenticated user',
      } as const;
    }
    const { caller } = auth;
    return await decideCustomRouter({
      reference,
      ...caller,
      organizationBot: isOrganizationBot(caller.botId),
      // The gateway serves an entry stored with a bespoke id of a catalog-mode key under its catalog
      // id, so that id is what policy checks; the worker still knows the entry by its stored id.
      deniedModelIds: async candidateIds => {
        const servedIds = await resolveCatalogModeReferences(candidateIds, ctx);
        const denied = new Set(
          await autoRoutingDenials(
            ctx,
            (policy, memo) =>
              memo
                ? deniedAutoRoutingCandidates(policy, servedIds, memo)
                : deniedAutoRoutingCandidates(policy, servedIds),
            options => dataCollectionRequiredAutoRoutingCandidates(servedIds, options),
            async memo => {
              const routing = await getGatewaySettingsRouting();
              if (!routing) return [];
              // Check pins and live targets separately; denying an alias would block a usable pin.
              return gatewaySettingsIneligibleCandidates(
                {
                  ...routing,
                  ...(memo && { getModelDecision: memo.getDecision }),
                  ...(memo?.providerLookup && { providerLookup: memo.providerLookup }),
                },
                servedIds.filter(id => !isLatestAliasId(id))
              );
            },
            async () => servedIds
          )
        );
        return candidateIds.filter((_, index) => denied.has(servedIds[index]));
      },
      decide: async (router, deniedModelIds, aliasTargets) => {
        const params = {
          ...decisionRequest(ctx, {
            ...caller,
            userId: routingPrincipalKiloUserId(caller),
          }),
          router: router.baseRouter,
          customRouter: reference,
          // The same definition the deny policy above was derived from, so the worker cannot
          // dispatch a target this gateway did not check (and vice versa).
          customRouterDefinition: router,
          // The alias targets from that same snapshot, so a denied live target routes around in
          // the worker instead of being ranked here and refused after it is picked.
          customRouterAliasTargets: aliasTargets,
          requestedModel: customRouterModelId(router.ownerType, router.slug),
          deniedModelIds,
          ...(await loadPermittedClassifiers()),
        };
        const outcome = ctx.headers.traceContext
          ? await fetchCustomRouterDecision(params, { traceContext: ctx.headers.traceContext })
          : await fetchCustomRouterDecision(params);
        if (outcome.kind === 'ok') classifierCostUsd = outcome.costUsd;
        return outcome;
      },
    });
  };

  const openRouterDisabled = (await getGatewaySettingsRouting()) !== null;
  const getAutoFreeRouteGateways = async (candidateModel: string) => {
    const [{ settings, plan }, groupPolicy, caller, routing] = await Promise.all([
      ctx.balanceAndSettingsPromise,
      ctx.organizationGroupPolicyPromise,
      ctx.callerPromise,
      getGatewaySettingsRouting(),
    ]);
    const access = await resolveModelProviderAccess({
      model: candidateModel,
      groupPolicy,
      settings,
      requestProvider: ctx.request.body.provider,
      effectivePrivacy: ctx.effectivePrivacy,
    });
    if (access.providerPreferencesExhausted) {
      return { openRouter: false, vercel: false };
    }
    const organizationId = caller.kind === 'signed-in' ? caller.organizationId : undefined;
    let isNonTrialEnterprise = false;
    if (organizationId && plan === 'enterprise') {
      isNonTrialEnterprise = await isNonTrialEnterpriseOrganization(organizationId, readDb);
    }
    const kiloIgnoredProviders = await getByokOnlyProviders(candidateModel, isNonTrialEnterprise);
    const routingProvider = withIgnoredProviders(
      access.effectiveProviderConfig ?? ctx.request.body.provider,
      kiloIgnoredProviders
    );
    const gatewayOpenRouterDisabled = routing !== null;
    const [openRouter, vercel] = await Promise.all([
      gatewayOpenRouterDisabled
        ? Promise.resolve(false)
        : openRouterServesAllowedProviderForRequest({
            requestedModel: candidateModel,
            getRoutingProviderConfig: async () =>
              access.effectiveProviderConfig ?? ctx.request.body.provider,
            kiloIgnoredProviders,
          }),
      shouldRouteToVercel(
        {
          requestedModel: candidateModel,
          request: ctx.request,
          boundedSpending: ctx.boundedSpending,
          openRouterDisabled: gatewayOpenRouterDisabled,
        },
        async () => routingProvider
      ).catch(error => {
        if (error instanceof GatewayRoutingConfigUnavailableError) return false;
        throw error;
      }),
    ]);
    return { openRouter, vercel };
  };
  const result = await applyResolvedAutoModel(
    {
      model: autoModel,
      openRouterDisabled,
      getAutoFreeRouteGateways,
      modeHeader: ctx.headers.mode,
      sessionId: gatewaySessionId(ctx.request, ctx.headers.sessionId),
      apiKind: ctx.request.kind,
      efficientDecision:
        isAutoEfficientId || autoModel === ORG_AUTO_MODEL.id
          ? () => decisionForRouter('efficient')
          : undefined,
      frontierDecision:
        autoModel === KILO_AUTO_FRONTIER_MODEL.id || autoModel === ORG_AUTO_MODEL.id
          ? () => decisionForRouter('frontier')
          : undefined,
      customRouterDecision,
      resolveFallback: resolveFallbackForRouter,
      organizationContext: Promise.all([ctx.callerPromise, ctx.balanceAndSettingsPromise]).then(
        ([caller, { settings, plan }]) => ({
          organizationId: caller.kind === 'signed-in' ? caller.organizationId : undefined,
          settings,
          plan,
        })
      ),
      isAutoFreeCandidateAllowed: modelId => isStaticCandidateAllowed(modelId, true),
      isSmallCandidateAllowed: modelId => isStaticCandidateAllowed(modelId, false),
    },
    ctx.request,
    ctx.balanceAndSettingsPromise.then(res => res.balance)
  );
  switch (result.kind) {
    case 'ok':
      return {
        kind: 'routed',
        autoModel,
        routingTarget: result.routingTarget ?? null,
        poolRouted:
          isAutoEfficientId ||
          autoModel === KILO_AUTO_FRONTIER_MODEL.id ||
          isCustomRouterModelId(autoModel),
        classifierCostUsd,
        routingUsage: answerRoutingUsage(builtInDecision, result.routingOutcome),
        ...(result.autoFreeStickiness ? { autoFreeStickiness: result.autoFreeStickiness } : {}),
      };
    case 'no_free_models_available':
      return rejected({ kind: 'no_free_models_available' }, autoModel, classifierCostUsd);
    case 'organization_auto_configuration_error':
      return rejected(
        { kind: 'organization_auto_configuration', message: result.message },
        autoModel,
        classifierCostUsd
      );
    case 'custom_router_error':
      return rejected(
        { kind: 'custom_router', code: result.code, message: result.message },
        autoModel,
        classifierCostUsd
      );
    case 'auto_routing_unavailable':
      return rejected({ kind: 'unavailable' }, autoModel, classifierCostUsd);
  }
}

/**
 * The answer's routing fields: the built-in decision's mapped fields, or unknowns when no decision
 * arrived, with the route the gateway actually served. Null when no built-in router served.
 */
function answerRoutingUsage(
  builtInDecision: { tier: string; routingUsage: DecisionRoutingUsage | null } | null,
  outcome: BuiltInRoutingOutcome | undefined
): AnswerRoutingUsage | null {
  if (!builtInDecision || !outcome) return null;
  return {
    ...(builtInDecision.routingUsage ?? toRoutingUsageMetadata(builtInDecision.tier, null)),
    routing_outcome: ROUTING_OUTCOME_CODES[outcome],
  };
}

/** Whether `model` may be a bespoke id of a key that could be in catalog mode. */
async function mayNameCatalogModeKeyModel(model: string): Promise<boolean> {
  // Only the caller's keys know its private providers, which can all serve catalog ids.
  if (isByokPrivateModelId(model.toLowerCase())) return true;
  const directByok = await getDirectByokModel(model.toLowerCase());
  return directByok !== null && supportsCatalogMode(directByok.provider);
}

/**
 * The id the gateway serves each of `modelIds` under: the catalog id of a bespoke id whose key is
 * in catalog mode, and otherwise the id itself, including a bespoke id with no catalog id.
 */
async function resolveCatalogModeReferences(
  modelIds: ReadonlyArray<string>,
  ctx: ModelResolutionContext
): Promise<string[]> {
  const mayResolve = await Promise.all(modelIds.map(mayNameCatalogModeKeyModel));
  if (!mayResolve.includes(true)) return [...modelIds];
  const resolveReference = createDirectByokReferenceResolver(
    enabledStoredByokKeys(await ctx.loadStoredByokKeys())
  );
  return await Promise.all(
    modelIds.map(async (modelId, index) =>
      mayResolve[index] ? ((await resolveReference(modelId)) ?? modelId) : modelId
    )
  );
}

/**
 * The catalog id that replaces an auto-routed bespoke direct BYOK or private provider id when the caller's
 * key for it is in catalog mode. Null when the id needs no replacement or has no catalog id; an
 * unmapped id then gets the catalog-only error from `getProvider`.
 */
async function catalogModeModelForRoutedModel(
  model: string,
  ctx: ModelResolutionContext
): Promise<string | null> {
  if (!(await mayNameCatalogModeKeyModel(model))) return null;
  const caller = await ctx.callerPromise;
  if (caller.kind !== 'signed-in') return null;
  const resolveReference = createDirectByokReferenceResolver(
    enabledStoredByokKeys(await ctx.loadStoredByokKeys())
  );
  const resolved = await resolveReference(model);
  return resolved === model ? null : resolved;
}

/**
 * Resolves Kilo Auto ids and signed auto decisions to a concrete model, writing it to the request
 * body. Direct model ids pass through unchanged.
 */
export async function resolveModel(ctx: ModelResolutionContext): Promise<ModelResolution> {
  const requestedModelLowerCased = ctx.request.body.model.toLowerCase();
  let resolution: ModelResolution = { kind: 'direct' };
  if (ctx.autoDecisionToken !== null) {
    resolution = await resolveSignedDecision(ctx, ctx.autoDecisionToken);
  } else if (isKiloAutoModel(requestedModelLowerCased)) {
    resolution = await resolveAutoModelId(ctx, requestedModelLowerCased);
  }
  if (resolution.kind === 'routed') {
    const catalogModelId = await catalogModeModelForRoutedModel(ctx.request.body.model, ctx);
    if (catalogModelId) ctx.request.body.model = catalogModelId;
  }
  return resolution;
}

export function autoRoutingFailureResponse(failure: AutoRoutingFailure, requestedModel: string) {
  switch (failure.kind) {
    case 'caller_rejected':
      return failure.response;
    case 'auth_required':
      return paidModelAuthRequiredResponse();
    case 'decision_secret_missing':
      return temporarilyUnavailableResponse();
    case 'invalid_auto_decision':
      return invalidAutoDecisionResponse(failure.reason);
    case 'no_free_models_available':
      return noFreeModelsAvailableResponse();
    case 'organization_auto_configuration':
      return organizationAutoConfigurationResponse(failure.message);
    case 'custom_router':
      return customRouterErrorResponse(failure.code, failure.message);
    case 'unavailable':
      return autoRoutingUnavailableResponse(requestedModel);
  }
}

/**
 * New workers persist classifier usage themselves and return zero. Retain positive-cost billing
 * only for workers still running the previous protocol.
 */
export function billLegacyClassifierCost(
  resolution: ModelResolution,
  usage: ReturnType<typeof gatewayUsageContextBase>['context'] &
    Pick<MicrodollarUsageContext, 'api_kind' | 'requested_model' | 'feature' | 'clientRequestId'>
): void {
  if (resolution.kind === 'direct' || !(resolution.classifierCostUsd > 0)) return;
  const costMicrodollars = toMicrodollars(resolution.classifierCostUsd);
  after(
    (async () => {
      try {
        await logMicrodollarUsage(
          {
            messageId: null,
            model: AUTO_ROUTING_CLASSIFIER_MODEL,
            responseContent: '',
            hasError: false,
            inference_provider: null,
            finish_reason: null,
            latency: null,
            generation_time: null,
            streamed: false,
            cancelled: false,
            status_code: 200,
            cost_mUsd: costMicrodollars,
            inputTokens: 0,
            outputTokens: 0,
            cacheWriteTokens: 0,
            cacheHitTokens: 0,
            is_byok: false,
          },
          {
            ...usage,
            provider: 'openrouter',
            is_free: false,
            isStreaming: false,
            // No posthog_distinct_id: this internal overhead row must not emit
            // the generic first_usage / first_microdollar_usage lifecycle
            // events (those are gated on posthog_distinct_id in processUsage).
            // Otherwise the classifier row could race the primary usage row and
            // mis-attribute `auto-routing/classifier` as the user's first model.
            // DB billing is unaffected — it keys on kiloUserId.
            posthog_distinct_id: undefined,
            status_code: 200,
            user_byok: false,
            has_tools: false,
            auto_model: resolution.autoModel,
          }
        );
      } catch (error) {
        console.error('Failed to bill classifier cost for auto routing', error);
      }
    })()
  );
}
