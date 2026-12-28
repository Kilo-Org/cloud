import * as z from 'zod';
import type { OrganizationDataRegion } from '@kilocode/db/schema-types';
import {
  type GatewayRequest,
  type OpenRouterProviderConfig,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  applyMistralModelSettings,
  applyMistralThinkingRequestTransform,
  isMistralModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/mistral';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import {
  AUTO_SMALL_FREE_MODEL_UPSTREAM_ID,
  isAutoSmallFreeModel,
} from '@kilocode/web-shared/lib/ai-gateway/auto-small-free-model';
import { applyVercelSettings } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import { applyAnthropicModelSettings } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/model-settings';
import { isClaudeModel } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/claude-model';
import {
  applyOpenAiModelSettings,
  isOpenAiModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openai';
import {
  compileProviderPreferences,
  isGatewayUserByokProviderId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  applyMoonshotModelSettings,
  isKimiModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/moonshotai';
import { readCachedWithSource } from '@kilocode/web-shared/lib/cached-fetch';
import { resolvePreferredProviderOrder } from '@kilocode/web-shared/lib/ai-gateway/providers/preferred-provider-order';
import { getPreferredProviderOrderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/preferred-provider-order-config';
import { GatewayRoutingConfigUnavailableError } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-config';
import type {
  ByokOnlyProvidersConfig,
  PreferredProviderOrderConfig,
} from '@kilocode/db/schema-types';
import { resolveByokOnlyProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';
import { getByokOnlyProvidersConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config';
import {
  ReasoningDetailsTransform,
  type BYOKResult,
  type Provider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import type { FraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import { resolveAdmissionModel } from '@kilocode/web-shared/lib/ai-gateway/model-admission';
import { withOpenRouterTrainingPolicy } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/training-policy';
import type { NextResponse } from 'next/server';
import { applyTrackingIds } from '@kilocode/web-shared/lib/ai-gateway/providerHash';
import {
  repairChatCompletionsTools,
  repairMessagesTools,
  sanitizeBinaryToolResults,
} from '@kilocode/web-shared/lib/ai-gateway/tool-calling';
import { fixOpenCodeDuplicateReasoning } from '@kilocode/web-shared/lib/ai-gateway/providers/fixOpenCodeDuplicateReasoning';
import {
  enableReasoningSummaries,
  fixResponsesRequest,
  mapReasoningDetailsToReasoning,
  mapReasoningDetailsToReasoningContent,
  scrubOpenCodeSpecificProperties,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/request-helpers';
import { replaceReasoningObjectWithReasoningEffort } from '@kilocode/web-shared/lib/ai-gateway/providers/request-helpers';
import { getChatReasoningEffort } from '@kilocode/web-shared/lib/ai-gateway/providers/reasoning-effort';
import { isGeminiModel } from '@kilocode/web-shared/lib/ai-gateway/providers/google';
import {
  applyGeminiReasoningRequestTransform,
  stripOpenRouterGeminiSignatureSuffixes,
} from '@kilocode/web-shared/lib/ai-gateway/providers/google-reasoning';
import { sanitizeJsonRefToolResults } from '@kilocode/web-shared/lib/ai-gateway/providers/sanitize-json-ref-tool-results';
import {
  dropMuseReasoningDisable,
  dropMuseTools,
  isMuseModel,
  normalizeMuseToolChoice,
} from '@kilocode/web-shared/lib/ai-gateway/providers/meta';
import { addMissingToolSchemaEnumTypes } from '@kilocode/web-shared/lib/ai-gateway/providers/add-missing-tool-schema-enum-types';
import { removeRecursiveToolSchemaRefs } from '@kilocode/web-shared/lib/ai-gateway/providers/remove-recursive-tool-schema-refs';
import { removeTopLevelToolSchemaCombinators } from '@kilocode/web-shared/lib/ai-gateway/providers/remove-top-level-tool-schema-combinators';
import { repairGeminiToolSchemas } from '@kilocode/web-shared/lib/ai-gateway/providers/repair-gemini-tool-schemas';
import { moveInvalidToolPropertyKeys } from '@kilocode/web-shared/lib/ai-gateway/providers/move-invalid-tool-property-keys';
import { removePaidServerFeatures } from '@kilocode/web-shared/lib/ai-gateway/providers/remove-paid-server-features';
import { removeWhitespaceOnlyMessages } from '@kilocode/web-shared/lib/ai-gateway/providers/remove-whitespace-only-messages';
import {
  addReflectionReasoningPlaceholders,
  isReflectionModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/reflection';
import { isGatewayBackend } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';

/**
 * The providers in `only` that `ignoredProviders` leaves, or null when `only` does not restrict
 * the providers. An empty result means Kilo's route has no provider left to serve the request.
 */
export function remainingOnlyProviders(
  only: readonly string[] | undefined,
  ignoredProviders: readonly string[]
): string[] | null {
  if (!only || only.length === 0) return null;
  const matcher = compileProviderPreferences({ ignore: ignoredProviders });
  return only.filter(provider => matcher.allows(provider));
}

export function withIgnoredProviders(
  provider: OpenRouterProviderConfig | undefined,
  ignoredProviders: string[]
): OpenRouterProviderConfig | undefined {
  if (ignoredProviders.length === 0) {
    return provider;
  }
  return { ...provider, ignore: [...new Set([...(provider?.ignore ?? []), ...ignoredProviders])] };
}

export function applyPreferredProvider(
  preferredProviderOrderConfig: PreferredProviderOrderConfig,
  byokOnlyProvidersConfig: ByokOnlyProvidersConfig,
  requestedModel: string,
  requestToMutate: GatewayRequest['body'],
  isNonTrialEnterprise: boolean
) {
  const preferredProviderOrder = resolvePreferredProviderOrder(
    preferredProviderOrderConfig,
    requestedModel
  );
  const ignoredProviders = resolveByokOnlyProviders(
    byokOnlyProvidersConfig,
    requestedModel,
    isNonTrialEnterprise
  );
  if (preferredProviderOrder.length === 0 && ignoredProviders.length === 0) {
    return;
  }
  const provider = isRecord(requestToMutate.provider) ? requestToMutate.provider : {};
  if (preferredProviderOrder.length > 0 && !provider.order) {
    console.debug(
      `[applyPreferredProvider] Preferentially routing ${requestedModel} to ${preferredProviderOrder.join()}`
    );
    provider.order = preferredProviderOrder;
  }
  requestToMutate.provider = withIgnoredProviders(provider, ignoredProviders);
}

/**
 * Fallback models are not supported: a request for a free model could fall
 * back to a paid model and be served without being charged. OpenRouter accepts
 * them as `models` on every API and as `fallbacks` on the Messages API.
 */
export function removeModelsFallback(requestedModel: string, requestToMutate: GatewayRequest) {
  const { models, fallbacks } = requestToMutate.body;
  delete requestToMutate.body.models;
  delete requestToMutate.body.fallbacks;

  if (!hasFallbackModels(models) && !hasFallbackModels(fallbacks)) {
    return;
  }
  console.warn('[applyProviderSpecificLogic] Removed caller-provided fallback models', {
    model: requestedModel,
    requestKind: requestToMutate.kind,
    modelsPresent: hasFallbackModels(models),
    modelsCount: Array.isArray(models) ? models.length : null,
    fallbacksPresent: hasFallbackModels(fallbacks),
    fallbacksCount: Array.isArray(fallbacks) ? fallbacks.length : null,
  });
}

function hasFallbackModels(value: unknown) {
  return value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0);
}

/**
 * Service tiers the log may name. Every other value, including non-strings and
 * names inherited from `Object.prototype`, is recorded as `unrecognized` rather
 * than as the client-supplied value.
 */
const loggedServiceTierSchema = z.enum(['auto', 'default', 'flex', 'priority', 'scale']);

function serviceTierForLog(serviceTier: unknown) {
  const parsed = loggedServiceTierSchema.safeParse(serviceTier);
  return parsed.success ? parsed.data : 'unrecognized';
}

export function removeUnsupportedRequestServiceTier(
  requestedModel: string,
  requestToMutate: GatewayRequest
) {
  const reason = isAutoSmallFreeModel(requestedModel) ? 'auto small free model' : null;
  if (requestToMutate.kind === 'generate_content') return;
  const serviceTier = requestToMutate.body.service_tier;
  if (!reason || serviceTier === undefined) {
    return;
  }

  console.warn('[applyProviderSpecificLogic] Removed unsupported request-level service tier', {
    model: requestedModel,
    requestKind: requestToMutate.kind,
    serviceTier: serviceTierForLog(serviceTier),
    reason,
  });
  delete requestToMutate.body.service_tier;
}

/**
 * Inverse of the reasoning-content and reasoning response transforms: folds
 * client-supplied `reasoning_details` back into the `reasoning_content` or
 * `reasoning` string the upstream speaks, so reasoning survives the round trip.
 * These upstreams are OpenAI-compatible, so OpenRouter's `reasoning` object is
 * also replaced with `reasoning_effort`.
 */
export function applyReasoningDetailsTransform(
  provider: Provider,
  requestToMutate: GatewayRequest
) {
  if (requestToMutate.kind !== 'chat_completions') {
    return;
  }

  switch (provider.responseTransforms) {
    case ReasoningDetailsTransform.GeminiThought:
      applyGeminiReasoningRequestTransform(requestToMutate.body);
      break;
    case ReasoningDetailsTransform.ReasoningContent:
      replaceReasoningObjectWithReasoningEffort(requestToMutate);
      mapReasoningDetailsToReasoningContent(requestToMutate.body);
      break;
    case ReasoningDetailsTransform.Reasoning:
      replaceReasoningObjectWithReasoningEffort(requestToMutate);
      mapReasoningDetailsToReasoning(requestToMutate.body);
      break;
    case ReasoningDetailsTransform.MistralThinking:
      applyMistralThinkingRequestTransform(requestToMutate);
      break;
    case null:
      break;
  }
}

/**
 * Whose account the upstream provider bills, as the request-level routing and
 * billing rules see it. Not the `Payer` of a routing decision
 * (`providers/routing-decision.ts`), which names the selected route: that one
 * has no user-gateway-key case, so the two vocabularies stay separate.
 */
type RequestPayer = 'kilo' | 'user_gateway' | 'user_byok';

export type ApplyProviderSpecificLogicInput = {
  provider: Provider;
  requestedModel: string;
  requestToMutate: GatewayRequest;
  extraHeaders: Record<string, string>;
  userByok: BYOKResult[] | null;
  originalHeaders: FraudDetectionHeaders;
  userId: string;
  organizationId: string | null;
  sessionId: string | null;
  taskId: string | null;
  isNonTrialEnterprise: boolean;
  dataRegion: OrganizationDataRegion | null;
};

export async function applyProviderSpecificLogic({
  provider,
  requestedModel,
  requestToMutate,
  extraHeaders,
  userByok,
  originalHeaders,
  userId,
  organizationId,
  sessionId,
  taskId,
  isNonTrialEnterprise,
  dataRegion,
}: ApplyProviderSpecificLogicInput): Promise<NextResponse | void> {
  // A user's own gateway key bills their account, so Kilo's routing preferences
  // do not override what the request and their account ask for, and the
  // gateway's paid server features bill that account rather than Kilo's.
  const usesUserGatewayKey =
    userByok?.some(byok => isGatewayUserByokProviderId(byok.providerId)) ?? false;
  // The three payer cases, named once: Kilo pays, the user's own gateway key
  // pays, or another user BYOK key pays. Every billing- and routing-sensitive
  // branch below reads this classification instead of re-deriving the case from
  // the two raw inputs.
  const payer: RequestPayer =
    userByok === null ? 'kilo' : usesUserGatewayKey ? 'user_gateway' : 'user_byok';
  // The alias cache can refresh between admission and an upstream attempt, including failover.
  const {
    resolvedModel: servedModel,
    isFree,
    rejection,
  } = await resolveAdmissionModel(requestedModel);
  if (rejection) return rejection;

  removeModelsFallback(requestedModel, requestToMutate);
  // Filter client features before custom LLMs apply extra_body. A user's own
  // gateway key keeps paid features on non-free models because that account pays.
  if (isFree || payer === 'user_byok') {
    removePaidServerFeatures(provider, requestedModel, requestToMutate, userId);
  }
  applyTrackingIds(requestToMutate, provider, userId, sessionId ?? taskId);

  sanitizeBinaryToolResults(requestToMutate);

  if (isGeminiModel(requestedModel)) {
    sanitizeJsonRefToolResults(requestToMutate);
    // Gemini rejects tools with "schema specified other fields alongside any_of. When using any_of, it must be the only field set."
    repairGeminiToolSchemas(requestToMutate);
  }

  // Resolve client aliases once. Provider configuration and its reasoning transform
  // determine the upstream format, so don't normalize again after they run.
  if (
    requestToMutate.kind === 'chat_completions' &&
    requestToMutate.body.reasoning_effort != null
  ) {
    const effort = getChatReasoningEffort(requestToMutate.body);
    if (effort !== null) requestToMutate.body.reasoning_effort = effort;
  }

  const isMuse = isMuseModel(servedModel.toLowerCase());
  let clientAskedForNoMuseTools = false;
  if (isMuse) {
    dropMuseReasoningDisable(requestToMutate);
    // Meta rejects tools with "Recursive JSON schemas are not currently supported"
    removeRecursiveToolSchemaRefs(requestToMutate);
    // Meta accepts only "auto" for tool_choice, and a client that sends "none" asks for no tool.
    clientAskedForNoMuseTools = normalizeMuseToolChoice(requestToMutate);
  }

  if (isClaudeModel(requestedModel)) {
    // Anthropic rejects tools with "input_schema does not support oneOf, allOf, or anyOf at the top level"
    removeTopLevelToolSchemaCombinators(requestToMutate);
    // Anthropic rejects tools with "input_schema.properties: Property keys should match pattern '^[a-zA-Z0-9_.-]{1,64}$'"
    moveInvalidToolPropertyKeys(requestToMutate);
  }

  if (isKimiModel(requestedModel)) {
    // Moonshot rejects tools with "tools.function.parameters is not a valid moonshot flavored json schema, details: <At path '...': type is not defined>"
    addMissingToolSchemaEnumTypes(requestToMutate);
  }

  if (requestToMutate.kind === 'chat_completions') {
    scrubOpenCodeSpecificProperties(requestToMutate.body);

    repairChatCompletionsTools(requestToMutate.body);

    if (provider.type !== 'openrouter') {
      // A conversation that OpenRouter served earlier carries signatures only it can read.
      stripOpenRouterGeminiSignatureSuffixes(requestToMutate.body, provider.type);
    }

    if (isClaudeModel(requestedModel)) {
      // Workaround for older clients corrupting Claude reasoning, resulting in:
      // `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified
      // It also drops reasoning other models produced, which Claude rejects as an invalid signature.
      fixOpenCodeDuplicateReasoning(requestedModel, requestToMutate.body, taskId ?? undefined);
    }
  }

  if (requestToMutate.kind === 'messages') {
    repairMessagesTools(requestToMutate.body);
    removeWhitespaceOnlyMessages(requestToMutate.body);
  }

  if (requestToMutate.kind === 'responses') {
    fixResponsesRequest(requestToMutate.body);
  }

  enableReasoningSummaries(requestToMutate);

  removeUnsupportedRequestServiceTier(requestedModel, requestToMutate);
  if (isAutoSmallFreeModel(requestedModel)) {
    requestToMutate.body.model = AUTO_SMALL_FREE_MODEL_UPSTREAM_ID;
  }
  if (provider.type === 'openrouter' && requestedModel.startsWith('~')) {
    // Kilo pins a latest alias to its stored target, so OpenRouter serves that target rather than
    // the newest model it would pick.
    requestToMutate.body.model = servedModel;
  }

  if (isClaudeModel(requestedModel)) {
    applyAnthropicModelSettings(requestToMutate, extraHeaders);
  }

  if (isOpenAiModel(requestedModel)) {
    applyOpenAiModelSettings(requestToMutate);
  }

  // Kilo's provider order and exclusions only shape routes Kilo pays for, never a user's own keys.
  if (payer === 'kilo' && isGatewayBackend(provider.type)) {
    const [preferredProviderOrder, byokOnlyProviders] = await Promise.all([
      readCachedWithSource(getPreferredProviderOrderConfig),
      readCachedWithSource(getByokOnlyProvidersConfig),
    ]);
    if (preferredProviderOrder.coldDefault) {
      throw new GatewayRoutingConfigUnavailableError('preferredProviderOrderConfig');
    }
    if (byokOnlyProviders.coldDefault) {
      throw new GatewayRoutingConfigUnavailableError('byokOnlyProvidersConfig');
    }
    applyPreferredProvider(
      preferredProviderOrder.value,
      byokOnlyProviders.value,
      requestedModel,
      requestToMutate.body,
      isNonTrialEnterprise
    );
  }

  if (isKimiModel(requestedModel)) {
    applyMoonshotModelSettings(requestToMutate);
  }

  if (isMistralModel(requestedModel)) {
    applyMistralModelSettings(requestToMutate);
  }

  if (isReflectionModel(requestedModel)) {
    addReflectionReasoningPlaceholders(requestedModel, requestToMutate);
  }

  if (provider.type === 'vercel') {
    // A user's own Vercel AI Gateway key is shaped like a managed request: the
    // user's account pays and the provider routing settings still apply.
    // The inference region pins only a route Kilo pays for; a user's own key is exempt.
    await applyVercelSettings(
      isFree ? servedModel : requestedModel,
      requestToMutate,
      payer === 'user_gateway' ? null : userByok,
      payer === 'kilo' ? dataRegion : null
    );
    const vercelSessionId = requestToMutate.body.providerOptions?.gateway?.sessionId;
    if (typeof vercelSessionId === 'string' && /^[\x21-\x7e]+$/.test(vercelSessionId)) {
      extraHeaders['x-session-affinity'] = vercelSessionId;
    }
  }

  await provider.transformRequest({
    provider,
    model: requestedModel,
    request: requestToMutate,
    originalHeaders,
    extraHeaders,
    userByok,
    kilo_user_id: userId,
    organization_id: organizationId,
    session_id: sessionId,
  });

  applyReasoningDetailsTransform(provider, requestToMutate);

  const { body } = requestToMutate;
  if (typeof body.model === 'string') {
    const preferences = await withOpenRouterTrainingPolicy(
      provider.type,
      body.model,
      body.provider
    );
    if (preferences !== body.provider) body.provider = preferences;
  }

  if (isMuse) {
    // Provider transforms such as `extra_body` can reintroduce disabled reasoning or tools.
    dropMuseReasoningDisable(requestToMutate);
    if (clientAskedForNoMuseTools) dropMuseTools(requestToMutate);
  }
}
