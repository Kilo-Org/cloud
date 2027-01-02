import type {
  GatewayRequest,
  OpenRouterChatCompletionRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { toGeminiThinkingLevel } from '@kilocode/web-shared/lib/ai-gateway/providers/google';
import type OpenAI from 'openai';
import type {
  OrganizationPlan,
  OrganizationSettings,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  isCustomRouterModelId,
  isVirtualAutoModelId,
  parseCustomRouterModelId,
  type AutoRouter,
  type AutoRoutingDecision,
  type CustomRouterErrorCode,
  type CustomRouterReference,
} from '@kilocode/auto-routing-contracts';
import {
  CUSTOM_ROUTER_NOT_FOUND,
  type CustomRouterResolution,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model/custom-router';
import {
  AUTO_ROUTING_FALLBACK_MODELS,
  AUTO_SMALL_TARGET_MODELS,
  autoModelTier,
  KILO_AUTO_FREE_MODEL,
  KILO_AUTO_SMALL_MODEL,
  type ResolvedAutoModel,
  ORG_AUTO_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import {
  type AutoFreeModel,
  selectAutoFreeCandidate,
} from '@kilocode/web-shared/lib/ai-gateway/models';
import {
  AUTO_FREE_FALLBACK_MODEL,
  getConfiguredAutoFreeModels,
  isAutoFreeEligibleModelId,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-config';
import {
  autoFreeStickyKey,
  readAutoFreeStickyModel,
  type AutoFreeStickiness,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-stickiness';
import { getFreeModelCooldownGateways } from '@kilocode/web-shared/lib/ai-gateway/providers/free-model-upstream-error-cache';
import {
  getOpenRouterChatModelIdsFromDatabase,
  resolveOpenRouterModelAlias,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { isLatestAliasId } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import {
  isVercelModel,
  isVercelRoutingEnabledForModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import { getCustomLlmsById } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { getCustomLlmApiKinds } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/api-kinds';
import {
  getOrganizationAutoRoute,
  isOrganizationAutoTargetModel,
  validateOrganizationAutoTarget,
  type OrganizationAutoTargetValidationResult,
} from '@kilocode/web-shared/lib/organizations/organization-auto-model';
import { getModelVariants } from '@kilocode/web-shared/lib/ai-gateway/providers/model-settings';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import type { OpenCodeVariant } from '@kilocode/db/schema-types';

type ResolveAutoModelParams = {
  model: string;
  modeHeader: string | null;
  sessionId: string | null;
  apiKind: GatewayRequest['kind'] | null;
  isAutoFreeCandidateAllowed: ((modelId: string) => Promise<boolean>) | null;
  isSmallCandidateAllowed?: (modelId: string) => Promise<boolean>;
  /** The organization's gateway settings turn OpenRouter off, directly or by inference region. */
  openRouterDisabled?: boolean;
  /**
   * Which of Kilo's gateways would actually serve a free candidate for this request, following
   * provider selection's endpoint restrictions and Vercel routing rules. Read only for candidates
   * with remembered cooldown state.
   */
  getAutoFreeRouteGateways?: (modelId: string) => Promise<{
    openRouter: boolean;
    vercel: boolean;
  }>;
  /** Picks the first fallback the caller admits, instead of only the tier's static alias. */
  resolveFallback?: (tier: AutoRouter) => Promise<string | null>;
  // Decisions are lazy so only the selected router captures the request body.
  efficientDecision?: () => Promise<AutoRoutingDecision | null>;
  frontierDecision?: () => Promise<AutoRoutingDecision | null>;
  customRouterDecision?: (reference: CustomRouterReference) => Promise<CustomRouterResolution>;
  organizationContext?: Promise<{
    organizationId?: string;
    settings?: OrganizationSettings;
    plan?: OrganizationPlan;
  }>;
};

/**
 * Returns the eligible models for kilo-auto/free routing from the admin
 * configuration, falling back to `openrouter/free` when nothing is
 * configured, the configuration is invalid, or no configured model is eligible.
 *
 * Other free models are only eligible when they appear in the OpenRouter
 * models cache, or when Vercel serves them and Kilo currently routes them to
 * Vercel. Public custom LLMs are eligible when they serve the
 * current `apiKind`; when `apiKind` is null no API-kind filtering is applied.
 */
type EligibleAutoFreeCandidate = {
  candidate: AutoFreeModel;
  openRouterServed: boolean;
  /** Vercel eligibility when known up front; null until a cooling check needs it. */
  vercelServed: boolean | null;
};

const FALLBACK_AUTO_FREE_CANDIDATE: EligibleAutoFreeCandidate = {
  candidate: AUTO_FREE_FALLBACK_MODEL,
  openRouterServed: true,
  vercelServed: false,
};

async function getEligibleAutoFreeModels(
  apiKind: GatewayRequest['kind'] | null
): Promise<ReadonlyArray<EligibleAutoFreeCandidate>> {
  const configuredModels = await getConfiguredAutoFreeModels();
  if (!configuredModels) return [FALLBACK_AUTO_FREE_CANDIDATE];

  const [openRouterModels, customLlmsById] = await Promise.all([
    getOpenRouterChatModelIdsFromDatabase(),
    getCustomLlmsById(),
  ]);
  const classify = async (candidate: AutoFreeModel): Promise<EligibleAutoFreeCandidate | null> => {
    const { model, weight } = candidate;
    if (weight === 0) return null;
    const customLlm = customLlmsById.get(model.toLowerCase());
    if (!(await isAutoFreeEligibleModelId(model, customLlm))) return null;
    if (customLlm) {
      return apiKind === null || getCustomLlmApiKinds(customLlm.definition).includes(apiKind)
        ? { candidate, openRouterServed: false, vercelServed: false }
        : null;
    }
    if (openRouterModels.has(model)) {
      return { candidate, openRouterServed: true, vercelServed: null };
    }
    const vercelServed =
      (await isVercelRoutingEnabledForModel(model)) && (await isVercelModel(model));
    return vercelServed ? { candidate, openRouterServed: false, vercelServed: true } : null;
  };
  const classified = await Promise.all(configuredModels.map(classify));
  const eligible = classified.filter((entry): entry is EligibleAutoFreeCandidate => entry !== null);
  return eligible.length > 0 ? eligible : [FALLBACK_AUTO_FREE_CANDIDATE];
}

export async function getAutoFreeCandidates(
  apiKind: GatewayRequest['kind'] | null
): Promise<ReadonlyArray<string>> {
  const models = await getEligibleAutoFreeModels(apiKind);
  return models.map(({ candidate }) => candidate.model).toSorted();
}

type OrganizationAutoContext = {
  organizationId?: string;
  settings?: OrganizationSettings;
  plan?: OrganizationPlan;
};

function resolveOrganizationAutoRouteTarget(
  settings: OrganizationSettings,
  modeHeader: string | null
): string | undefined {
  const mode = modeHeader?.trim() ?? '';
  const normalizedMode = mode.toLowerCase();
  const exactRoute = getOrganizationAutoRoute(settings, normalizedMode);

  if (exactRoute) {
    return exactRoute;
  }

  if (normalizedMode === 'build') {
    return getOrganizationAutoRoute(settings, 'code') ?? settings.org_auto_model?.fallback_model;
  }

  if (normalizedMode === 'plan') {
    return (
      getOrganizationAutoRoute(settings, 'architect') ?? settings.org_auto_model?.fallback_model
    );
  }

  return settings.org_auto_model?.fallback_model;
}

/**
 * Which route served an Auto Efficient or Frontier request: the router's pick, or the static
 * fallback when there was no usable pick. Unset for every other auto model.
 */
export type BuiltInRoutingOutcome = 'auto' | 'fallback';

export type ResolveAutoModelResult =
  | {
      kind: 'ok';
      resolved: ResolvedAutoModel;
      routingTarget?: string;
      routingOutcome?: BuiltInRoutingOutcome;
      /** Set for a kilo-auto/free request with a routing identity; remembered on a 2xx answer. */
      autoFreeStickiness?: AutoFreeStickiness;
    }
  | { kind: 'no_free_models_available' }
  | { kind: 'organization_auto_configuration_error'; message: string }
  | { kind: 'custom_router_error'; code: CustomRouterErrorCode; message: string }
  | { kind: 'auto_routing_unavailable' };

async function resolveOrganizationAutoModel(
  params: ResolveAutoModelParams,
  balancePromise: Promise<number>
): Promise<ResolveAutoModelResult> {
  const organizationContext: OrganizationAutoContext = await (params.organizationContext ??
    Promise.resolve({}));

  if (!organizationContext.organizationId || organizationContext.plan !== 'enterprise') {
    return {
      kind: 'organization_auto_configuration_error',
      message: 'Organization Auto is not available for this account.',
    };
  }

  if (!organizationContext.settings?.org_auto_model) {
    return {
      kind: 'organization_auto_configuration_error',
      message: 'Organization Auto is not configured for this organization.',
    };
  }

  if (organizationContext.settings.default_model !== ORG_AUTO_MODEL.id) {
    return {
      kind: 'organization_auto_configuration_error',
      message: 'Organization Auto is not enabled for this organization.',
    };
  }

  const targetModelId = resolveOrganizationAutoRouteTarget(
    organizationContext.settings,
    params.modeHeader
  );
  if (!targetModelId) {
    return {
      kind: 'organization_auto_configuration_error',
      message: 'Organization Auto has no configured fallback model.',
    };
  }

  let validation: OrganizationAutoTargetValidationResult;
  try {
    // The gateway runs in `sfo1`, so validation reads the US replica; web routers validate inside
    // their transaction and keep the primary they just wrote to.
    validation = await validateOrganizationAutoTarget(
      {
        id: organizationContext.organizationId,
        plan: organizationContext.plan,
        settings: organizationContext.settings,
      },
      targetModelId,
      { apiKind: params.apiKind ?? undefined, read: { fromDb: readDb } }
    );
  } catch {
    return {
      kind: 'organization_auto_configuration_error',
      message:
        'Organization Auto could not validate this route target against the current model catalog.',
    };
  }
  if (validation.kind === 'error') {
    return { kind: 'organization_auto_configuration_error', message: validation.message };
  }

  if (validation.modelId === ORG_AUTO_MODEL.id) {
    // Keep this fail-closed guard at the recursion boundary even though validation rejects self-targets.
    return {
      kind: 'organization_auto_configuration_error',
      message: 'Organization Auto cannot target itself.',
    };
  }

  if (
    isOrganizationAutoTargetModel(validation.modelId) ||
    isCustomRouterModelId(validation.modelId)
  ) {
    const nestedResult = await resolveAutoModel(
      {
        ...params,
        model: validation.modelId,
      },
      balancePromise
    );
    if (nestedResult.kind === 'ok') {
      return { ...nestedResult, routingTarget: validation.modelId };
    }
    return nestedResult;
  }

  return {
    kind: 'ok',
    resolved: { model: validation.modelId },
    routingTarget: validation.modelId,
  };
}

/**
 * Resolve exact catalog variants, rejecting missing variants rather than
 * serving implicit defaults.
 */
export async function resolveCatalogVariant(
  model: string,
  variant: string | null
): Promise<ResolvedAutoModel | null> {
  if (variant === null) return { model };
  const variants = await getModelVariants(model);
  const variantSettings: OpenCodeVariant | undefined = variants?.[variant];
  if (!variantSettings) {
    return null;
  }
  return {
    model,
    ...(variantSettings.reasoning ? { reasoning: { ...variantSettings.reasoning } } : {}),
    ...(variantSettings.verbosity ? { verbosity: variantSettings.verbosity } : {}),
  };
}

async function resolveAutoRoutingDecisionModel(
  decision: AutoRoutingDecision
): Promise<ResolvedAutoModel | null> {
  if (decision.variant != null) {
    return await resolveCatalogVariant(decision.model, decision.variant);
  }

  // Legacy effort-only decisions (old workers during rolling deploy).
  return {
    model: decision.model,
    ...(decision.reasoningEffort
      ? { reasoning: { enabled: true, effort: decision.reasoningEffort } }
      : {}),
  };
}

async function resolveCustomRouterModel(
  params: ResolveAutoModelParams,
  reference: CustomRouterReference | null
): Promise<ResolveAutoModelResult> {
  const resolution =
    reference && params.customRouterDecision
      ? await params.customRouterDecision(reference)
      : CUSTOM_ROUTER_NOT_FOUND;
  if (resolution.kind === 'unavailable') return { kind: 'auto_routing_unavailable' };
  if (resolution.kind === 'rejected') {
    return { kind: 'custom_router_error', code: resolution.code, message: resolution.message };
  }
  const resolved = await resolveAutoRoutingDecisionModel(resolution.decision);
  if (!resolved) {
    return {
      kind: 'custom_router_error',
      code: 'custom_router_unavailable',
      message: `The selected variant of ${resolution.decision.model} is not in the model catalog`,
    };
  }
  return { kind: 'ok', resolved };
}

export async function resolveAutoModel(
  params: ResolveAutoModelParams,
  balancePromise: Promise<number>
): Promise<ResolveAutoModelResult> {
  const { model, sessionId, apiKind } = params;
  if (model === ORG_AUTO_MODEL.id) {
    return await resolveOrganizationAutoModel(params, balancePromise);
  }
  if (isCustomRouterModelId(model)) {
    return await resolveCustomRouterModel(params, parseCustomRouterModelId(model));
  }
  if (model === KILO_AUTO_FREE_MODEL.id) {
    const stickyKey = sessionId ? autoFreeStickyKey(sessionId) : null;
    // Started now so the local replica read overlaps the eligibility checks.
    const stickyModelPromise = stickyKey ? readAutoFreeStickyModel(stickyKey) : null;
    let candidates = await getEligibleAutoFreeModels(apiKind);
    const isCandidateAllowed = params.isAutoFreeCandidateAllowed;
    if (isCandidateAllowed) {
      const decisions = await Promise.all(
        candidates.map(async entry => ({
          entry,
          allowed: await isCandidateAllowed(entry.candidate.model),
        }))
      );
      candidates = decisions.filter(decision => decision.allowed).map(decision => decision.entry);
      if (
        candidates.length === 0 &&
        !decisions.some(
          decision => decision.entry.candidate.model === AUTO_FREE_FALLBACK_MODEL.model
        ) &&
        (await isCandidateAllowed(AUTO_FREE_FALLBACK_MODEL.model))
      ) {
        candidates = [FALLBACK_AUTO_FREE_CANDIDATE];
      }
    }
    if (candidates.length === 0) {
      return { kind: 'no_free_models_available' };
    }
    const policyAllowed = candidates;
    const cooldownModels = policyAllowed.map(({ candidate }) => candidate.model);
    if (
      params.openRouterDisabled !== true &&
      !cooldownModels.includes(AUTO_FREE_FALLBACK_MODEL.model)
    ) {
      cooldownModels.push(AUTO_FREE_FALLBACK_MODEL.model);
    }
    const coolingGateways = await getFreeModelCooldownGateways(cooldownModels);
    const health = await Promise.all(
      policyAllowed.map(async entry => {
        const { candidate } = entry;
        const cooling = coolingGateways.get(candidate.model.toLowerCase());
        if (!cooling || cooling.size === 0) return true;
        const gateways = params.getAutoFreeRouteGateways
          ? await params.getAutoFreeRouteGateways(candidate.model)
          : {
              openRouter: entry.openRouterServed && params.openRouterDisabled !== true,
              vercel: entry.vercelServed === true,
            };
        return (
          (gateways.openRouter && !cooling.has('openrouter')) ||
          (gateways.vercel && !cooling.has('vercel'))
        );
      })
    );
    const healthy = policyAllowed.filter((_, index) => health[index]);
    if (healthy.length > 0) {
      candidates = healthy;
    } else {
      // A healthy fallback beats a cooling candidate that `sendUpstreamAttempt` would turn away.
      // Keep the cooling policy-allowed list only when the fallback is disallowed or also cooling;
      // the cooldown is best-effort routing memory, not a hard availability decision.
      const fallbackCooling = coolingGateways
        .get(AUTO_FREE_FALLBACK_MODEL.model.toLowerCase())
        ?.has('openrouter');
      const fallbackAllowed =
        params.openRouterDisabled !== true &&
        (policyAllowed.some(entry => entry.candidate.model === AUTO_FREE_FALLBACK_MODEL.model) ||
          !isCandidateAllowed ||
          (await isCandidateAllowed(AUTO_FREE_FALLBACK_MODEL.model)));
      const fallbackRoutable =
        fallbackAllowed &&
        !fallbackCooling &&
        (!params.getAutoFreeRouteGateways ||
          (await params.getAutoFreeRouteGateways(AUTO_FREE_FALLBACK_MODEL.model)).openRouter);
      if (fallbackRoutable) {
        candidates = [FALLBACK_AUTO_FREE_CANDIDATE];
      }
    }
    // Stay on the model that last answered while it is still a candidate.
    const stickyModel = await stickyModelPromise;
    const stickyEntry = candidates.find(({ candidate }) => candidate.model === stickyModel);
    const selectedCandidate =
      stickyEntry?.candidate ??
      selectAutoFreeCandidate(candidates.map(({ candidate }) => candidate));
    return selectedCandidate
      ? {
          kind: 'ok',
          resolved: {
            model: selectedCandidate.model,
            reasoning: { ...selectedCandidate.reasoning },
          },
          ...(stickyKey
            ? { autoFreeStickiness: { key: stickyKey, model: selectedCandidate.model } }
            : {}),
        }
      : { kind: 'no_free_models_available' };
  }
  if (model === KILO_AUTO_SMALL_MODEL.id) {
    if ((await balancePromise) <= 0) {
      return { kind: 'ok', resolved: { model: AUTO_SMALL_TARGET_MODELS.free } };
    }
    const isAllowed = params.isSmallCandidateAllowed;
    for (const target of AUTO_SMALL_TARGET_MODELS.paid) {
      const candidate = await resolveOpenRouterModelAlias(target);
      if (isLatestAliasId(candidate) || isVirtualAutoModelId(candidate)) continue;
      if (!isAllowed || (await isAllowed(candidate))) {
        return { kind: 'ok', resolved: { model: candidate } };
      }
    }
    // Nothing is admitted, so admission refuses the preferred model with the specific reason.
    return {
      kind: 'ok',
      resolved: { model: await resolveOpenRouterModelAlias(AUTO_SMALL_TARGET_MODELS.paid[0]) },
    };
  }
  const tier = autoModelTier(model);
  if (!tier) return { kind: 'auto_routing_unavailable' };

  const decide = tier === 'frontier' ? params.frontierDecision : params.efficientDecision;
  let decision: AutoRoutingDecision | null;
  try {
    decision = (await decide?.()) ?? null;
  } catch {
    // A failed policy lookup must not be treated as an unavailable worker (null).
    return { kind: 'auto_routing_unavailable' };
  }
  if (decision && !isVirtualAutoModelId(decision.model)) {
    const resolved = await resolveAutoRoutingDecisionModel(decision);
    if (resolved) {
      return { kind: 'ok', resolved, routingOutcome: decision.fallback ? 'fallback' : 'auto' };
    }
  }
  // Bind the fallback once so policy, provider selection and spending checks use the same model.
  let fallback: string | null;
  try {
    fallback = params.resolveFallback
      ? await params.resolveFallback(tier)
      : await resolveOpenRouterModelAlias(AUTO_ROUTING_FALLBACK_MODELS[tier]);
  } catch {
    return { kind: 'auto_routing_unavailable' };
  }
  if (!fallback || isLatestAliasId(fallback) || isVirtualAutoModelId(fallback)) {
    return { kind: 'auto_routing_unavailable' };
  }
  return {
    kind: 'ok',
    resolved: { model: fallback },
    routingOutcome: 'fallback',
  };
}

export async function applyResolvedAutoModel(
  params: ResolveAutoModelParams,
  request: GatewayRequest,
  balancePromise: Promise<number>
): Promise<ResolveAutoModelResult> {
  const result = await resolveAutoModel(params, balancePromise);
  if (result.kind === 'ok') {
    applyResolvedModel(request, result.resolved);
  }
  return result;
}

export function applyResolvedModel(request: GatewayRequest, resolved: ResolvedAutoModel): void {
  request.body.model = resolved.model;
  if (resolved.reasoning) {
    if (request.kind === 'messages') {
      request.body.thinking = { type: resolved.reasoning.enabled ? 'adaptive' : 'disabled' };
    } else if (request.kind === 'generate_content') {
      const { enabled, effort } = resolved.reasoning;
      request.body.generationConfig = {
        ...request.body.generationConfig,
        thinkingConfig:
          enabled === false || effort === 'none'
            ? { thinkingBudget: 0 }
            : {
                includeThoughts: true,
                ...(effort ? { thinkingLevel: toGeminiThinkingLevel(effort) } : {}),
              },
      };
    } else {
      request.body.reasoning = { ...resolved.reasoning };
      if (request.kind === 'chat_completions') {
        delete request.body.reasoning_effort;
      }
    }
  }
  if (resolved.verbosity) {
    if (request.kind === 'messages') {
      request.body.output_config = {
        ...request.body.output_config,
        effort: resolved.verbosity,
      };
    } else if (request.kind === 'generate_content') {
      // `generateContent` has no verbosity setting.
    } else if (request.kind === 'responses') {
      request.body.text = {
        ...request.body.text,
        verbosity: resolved.verbosity as OpenAI.Responses.ResponseTextConfig['verbosity'],
      };
    } else {
      request.body.verbosity = resolved.verbosity as OpenRouterChatCompletionRequest['verbosity'];
    }
  }
}
