import type {
  GatewayRequest,
  OpenRouterChatCompletionRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { toGeminiThinkingLevel } from '@kilocode/web-shared/lib/ai-gateway/providers/google';
import type OpenAI from 'openai';
import type { User } from '@kilocode/db';
import type {
  OrganizationPlan,
  OrganizationSettings,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  isCustomRouterModelId,
  isVirtualAutoModelId,
  parseCustomRouterModelId,
  type AutoRoutingDecision,
  type CustomRouterErrorCode,
  type CustomRouterReference,
} from '@kilocode/auto-routing-contracts';
import {
  CUSTOM_ROUTER_NOT_FOUND,
  type CustomRouterResolution,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model/custom-router';
import {
  AUTO_SMALL_TARGET_MODELS,
  KILO_AUTO_FREE_MODEL,
  KILO_AUTO_SMALL_MODEL,
  KILO_AUTO_BALANCED_MODEL,
  KILO_AUTO_EFFICIENT_MODEL,
  KILO_AUTO_FRONTIER_MODEL,
  type ResolvedAutoModel,
  ORG_AUTO_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import {
  type AutoFreeModel,
  PRIMARY_DEFAULT_MODEL,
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
import {
  emitAutoFreeResolution,
  type AutoFreePickSource,
  type AutoFreeResolutionTelemetry,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-resolution-telemetry';
import { getOpenRouterChatModelIdsFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { OrganizationFeaturesUnavailableError } from '@kilocode/web-shared/lib/ai-gateway/organization-features';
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
  clientIp: string | null;
  /** Correlation for the kilo-auto/free resolution line; never used for routing. */
  telemetry: AutoFreeResolutionTelemetry;
  isAutoFreeCandidateAllowed: ((modelId: string) => Promise<boolean>) | null;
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
async function getEligibleAutoFreeModels(apiKind: GatewayRequest['kind'] | null): Promise<{
  models: ReadonlyArray<AutoFreeModel>;
  /** True when the pool is the static fallback model, not a usable admin configuration. */
  staticFallback: boolean;
}> {
  const configuredModels = await getConfiguredAutoFreeModels();
  if (!configuredModels) return { models: [AUTO_FREE_FALLBACK_MODEL], staticFallback: true };

  const [openRouterModels, customLlmsById] = await Promise.all([
    getOpenRouterChatModelIdsFromDatabase(),
    getCustomLlmsById(),
  ]);
  const isEligible = async (model: string) => {
    const customLlm = customLlmsById.get(model.toLowerCase());
    if (!(await isAutoFreeEligibleModelId(model, customLlm))) return false;
    if (customLlm) {
      return apiKind === null || getCustomLlmApiKinds(customLlm.definition).includes(apiKind);
    }
    return (
      openRouterModels.has(model) ||
      ((await isVercelRoutingEnabledForModel(model)) && (await isVercelModel(model)))
    );
  };
  const eligible = await Promise.all(configuredModels.map(({ model }) => isEligible(model)));
  const eligibleModels = configuredModels.filter((_model, index) => eligible[index]);
  return eligibleModels.length > 0
    ? { models: eligibleModels, staticFallback: false }
    : { models: [AUTO_FREE_FALLBACK_MODEL], staticFallback: true };
}

export async function getAutoFreeCandidates(
  apiKind: GatewayRequest['kind'] | null
): Promise<ReadonlyArray<string>> {
  const { models } = await getEligibleAutoFreeModels(apiKind);
  return models.map(({ model }) => model).toSorted();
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
  userPromise: Promise<User | null>,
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
      userPromise,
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
  const variants = await getModelVariants(model, true);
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
  userPromise: Promise<User | null>,
  balancePromise: Promise<number>
): Promise<ResolveAutoModelResult> {
  const { model, sessionId, apiKind, clientIp } = params;
  if (model === ORG_AUTO_MODEL.id) {
    return await resolveOrganizationAutoModel(params, userPromise, balancePromise);
  }
  if (isCustomRouterModelId(model)) {
    return await resolveCustomRouterModel(params, parseCustomRouterModelId(model));
  }
  if (model === KILO_AUTO_FREE_MODEL.id) {
    // One identity seeds the weighted pick and keys the sticky model.
    const routingIdentityPromise = sessionId
      ? Promise.resolve(sessionId)
      : userPromise.then(user => user?.id ?? clientIp);
    // Started now so the local replica read overlaps the eligibility checks.
    const stickyPromise = routingIdentityPromise
      .then(async identity => {
        if (!identity) return null;
        const key = autoFreeStickyKey(identity);
        return { key, model: await readAutoFreeStickyModel(key) };
      })
      .catch(() => null);
    const eligible = await getEligibleAutoFreeModels(apiKind);
    let candidates = eligible.models;
    // Set by whichever eligibility step forced the static fallback pool.
    let usedStaticFallback = eligible.staticFallback;
    const isCandidateAllowed = params.isAutoFreeCandidateAllowed;
    if (isCandidateAllowed) {
      const decisions = await Promise.all(
        candidates.map(async candidate => ({
          candidate,
          allowed: await isCandidateAllowed(candidate.model),
        }))
      );
      candidates = decisions
        .filter(decision => decision.allowed)
        .map(decision => decision.candidate);
      if (
        candidates.length === 0 &&
        !decisions.some(decision => decision.candidate.model === AUTO_FREE_FALLBACK_MODEL.model) &&
        (await isCandidateAllowed(AUTO_FREE_FALLBACK_MODEL.model))
      ) {
        candidates = [AUTO_FREE_FALLBACK_MODEL];
        usedStaticFallback = true;
      }
    }
    if (candidates.length === 0) {
      return { kind: 'no_free_models_available' };
    }
    // Stay on the model that last answered while it is still a candidate.
    const sticky = await stickyPromise;
    const stickyModel = sticky?.model ?? null;
    const stickyCandidate = candidates.find(
      candidate => candidate.weight > 0 && candidate.model === stickyModel
    );
    const selectedCandidate =
      stickyCandidate ??
      selectAutoFreeCandidate(
        candidates.toSorted((a, b) => a.model.localeCompare(b.model)),
        'free_routing_' + (await routingIdentityPromise)
      );
    if (!selectedCandidate) return { kind: 'no_free_models_available' };
    const pickSource: AutoFreePickSource = usedStaticFallback
      ? 'fallback'
      : stickyCandidate
        ? 'sticky'
        : stickyModel
          ? 'sticky_miss_repick'
          : 'weighted';
    emitAutoFreeResolution({
      requestedModel: KILO_AUTO_FREE_MODEL.id,
      resolvedModel: selectedCandidate.model,
      pickSource,
      eligibleCount: candidates.length,
      apiKind,
      telemetry: params.telemetry,
    });
    return {
      kind: 'ok',
      resolved: {
        model: selectedCandidate.model,
        reasoning: { ...selectedCandidate.reasoning },
      },
      ...(sticky
        ? { autoFreeStickiness: { key: sticky.key, model: selectedCandidate.model } }
        : {}),
    };
  }
  if (model === KILO_AUTO_SMALL_MODEL.id) {
    return {
      kind: 'ok',
      resolved: {
        model:
          (await balancePromise) > 0
            ? AUTO_SMALL_TARGET_MODELS.paid
            : AUTO_SMALL_TARGET_MODELS.free,
      },
    };
  }
  if (model === KILO_AUTO_EFFICIENT_MODEL.id || model === KILO_AUTO_BALANCED_MODEL.id) {
    const fallbackModel = { model: PRIMARY_DEFAULT_MODEL };
    let decision: AutoRoutingDecision | null = null;
    if (params.efficientDecision) {
      try {
        decision = await params.efficientDecision();
      } catch (error) {
        if (error instanceof OrganizationFeaturesUnavailableError) throw error;
        return { kind: 'auto_routing_unavailable' };
      }
    }
    if (decision && !isVirtualAutoModelId(decision.model)) {
      const resolvedFromDecision = await resolveAutoRoutingDecisionModel(decision);
      if (resolvedFromDecision) {
        return {
          kind: 'ok',
          resolved: resolvedFromDecision,
          routingOutcome: decision.fallback ? 'fallback' : 'auto',
        };
      }
      // Exact catalog variant missing or removed: never serve the chosen model
      // with implicit defaults — use the same fallback as the no-decision path.
      return { kind: 'ok', resolved: fallbackModel, routingOutcome: 'fallback' };
    }
    // Static fallback when the worker is slow or unavailable.
    return { kind: 'ok', resolved: fallbackModel, routingOutcome: 'fallback' };
  }
  if (model === KILO_AUTO_FRONTIER_MODEL.id && params.frontierDecision) {
    let decision: AutoRoutingDecision | null = null;
    try {
      decision = await params.frontierDecision();
    } catch (error) {
      if (error instanceof OrganizationFeaturesUnavailableError) throw error;
      return { kind: 'auto_routing_unavailable' };
    }
    if (decision && !isVirtualAutoModelId(decision.model)) {
      const resolvedFromDecision = await resolveAutoRoutingDecisionModel(decision);
      if (resolvedFromDecision) {
        return {
          kind: 'ok',
          resolved: resolvedFromDecision,
          routingOutcome: decision.fallback ? 'fallback' : 'auto',
        };
      }
    }
  }
  return { kind: 'auto_routing_unavailable' };
}

export async function applyResolvedAutoModel(
  params: ResolveAutoModelParams,
  request: GatewayRequest,
  userPromise: Promise<User | null>,
  balancePromise: Promise<number>
): Promise<ResolveAutoModelResult> {
  const result = await resolveAutoModel(params, userPromise, balancePromise);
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
