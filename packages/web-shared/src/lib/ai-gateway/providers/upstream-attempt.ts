import { after, NextResponse } from 'next/server';
import { captureMessage } from '@sentry/nextjs';

import {
  getToolsAvailable,
  getToolsUsed,
} from '@kilocode/web-shared/lib/ai-gateway/o11y/api-metrics.server';
import { OPENAI_CHATGPT_PROVIDER_ID } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/provider-id';
import { CLAUDE_BILLING_PROVIDER_ID } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/provider-id';
import { invalidateClaudeOperatorToken } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/operator';
import {
  CLAUDE_BILLING_REFUSALS,
  claudeBillingRefusalCodeFor,
  isClaudeBillingConnectionDead,
  isClaudeBillingRefusedStatus,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/refusal';
import {
  clearClaudeBillingRefusal,
  markClaudeBillingUnavailable,
  recordClaudeBillingRefusal,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import {
  isChatGptTokenRevoked,
  isChatGptUserNotEligible,
  OPENAI_CHATGPT_NOT_ELIGIBLE_MESSAGE,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/eligibility';
import { OPENAI_CHATGPT_RECONNECT_MESSAGE } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/refresh';
import { OPENAI_ON_BEHALF_OF_TOKEN_HEADER } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import {
  clearOpenAiChatGptUsageLimit,
  markOpenAiChatGptNotEligible,
  recordOpenAiChatGptUsageLimit,
  type OpenAiChatGptOwner,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import {
  readChatGptUsageLimit,
  chatGptUsageLimitFromMetadata,
  type ChatGptSharingLimitCode,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/usage-limit';
import {
  readAdmissionError,
  type StreamAdmissionError,
} from '@kilocode/web-shared/lib/ai-gateway/providers/stream-admission-error';
import { isUpstreamAuthErrorCode } from '@kilocode/web-shared/lib/ai-gateway/upstream-error-codes';
import {
  hasEncryptedReasoning,
  INVALID_ENCRYPTED_CONTENT,
  stripEncryptedReasoning,
} from '@kilocode/web-shared/lib/ai-gateway/providers/encrypted-reasoning';
import { isAutoSmallFreeModel } from '@kilocode/web-shared/lib/ai-gateway/auto-small-free-model';
import { readBoundedErrorBody } from '@kilocode/web-shared/lib/ai-gateway/bounded-error-body';
import {
  ANTHROPIC_USER_PROFILE_HEADER,
  isAnthropicUserProfileRoute,
} from '@kilocode/web-shared/lib/ai-gateway/anthropic-user-profiles/gateway';
import { isClaudeModel } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/claude-model';
import { applyProviderSpecificLogic } from '@kilocode/web-shared/lib/ai-gateway/providers/apply-provider-specific-logic';
import { temporarilyUnavailableResponse } from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
import { GatewayRoutingConfigUnavailableError } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-config';
import type { ProviderRoute } from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';
import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { isLikelySubscription } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';
import {
  isFreeModelUpstreamCoolingDown,
  isFreeGatewayRoute,
  recordFreeModelUpstream503,
} from '@kilocode/web-shared/lib/ai-gateway/providers/free-model-upstream-error-cache';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import { isValidOpenRouterModelId } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { isValidVercelModelId } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { getReasoningEffort } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/request-helpers';
import {
  MIN_RETRY_BUDGET_MS,
  upstreamRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-request';
import { enforceRequestCostLimit } from '@kilocode/web-shared/lib/ai-gateway/request-cost-limit';
import type { FraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import type { OrganizationDataRegion } from '@kilocode/db/schema-types';
import type { TraceContext } from '@kilocode/ai-gateway-secure-proxy-contracts';

export type SendUpstreamAttemptInput = {
  providerContext: ProviderRoute;
  requestedModel: string;
  request: GatewayRequest;
  fraudHeaders: FraudDetectionHeaders;
  userId: string;
  organizationId: string | null;
  sessionId: string | null;
  taskId: string | null;
  isNonTrialEnterprise: boolean;
  search: string;
  method: string;
  signal?: AbortSignal;
  vercelRequestId?: string | null;
  /** Validated incoming W3C trace context, propagated to the upstream hop. */
  traceContext?: TraceContext;
  costLimit?: { maximumMicrodollars: string; availableBalanceMicrodollars: number };
  dataRegion: OrganizationDataRegion | null;
  /** What remains of `UPSTREAM_DURATION_BUDGET_MS` for this attempt. */
  upstreamDurationBudgetMs: number;
  /** Whether another route is authorized to serve the request on an admission failure. */
  hasFailoverRoute?: boolean;
  /** Keep later attempts from restoring the rejected history. */
  onEncryptedReasoningStripped?: () => void;
  /** Sent on Kilo-paid Claude attempts; BYOK and subscription routes never carry it. */
  anthropicUserProfileId?: string | null;
};

export type SendUpstreamAttemptResult =
  | { type: 'unknown-gateway-model' }
  | {
      type: 'error';
      response: NextResponse;
      /** The gateway proved nothing was dialled; see `UpstreamFetchResult['notInvoked']`. */
      notInvoked?: true;
      /** No route can serve the requested model under the admitted terms. */
      modelUnavailable?: true;
    }
  | {
      type: 'success';
      response: Response;
      streamErrorCode?: string;
      /** A limit seen while forwarding the final response updates the notice, never triggers a retry. */
      onUsageLimit?: (code: ChatGptSharingLimitCode) => void;
      toolsAvailable: string[];
      toolsUsed: string[];
    };

/** Whether the request's gateway lists the model. Other providers are not checked. */
async function gatewayServesModel(provider: Provider, requestedModel: string) {
  switch (provider.type) {
    case 'openrouter':
      return isValidOpenRouterModelId(requestedModel);
    case 'vercel':
      return isValidVercelModelId(requestedModel);
    default:
      return true;
  }
}

function hasCallerProviderRestrictions(request: GatewayRequest): boolean {
  const provider = request.body.provider;
  if (!isRecord(provider)) return false;
  for (const [key, value] of Object.entries(provider)) {
    if (value === undefined || value === null) continue;
    switch (key) {
      case 'data_collection':
        if (value !== 'allow') return true;
        break;
      case 'zdr':
      case 'require_parameters':
        if (value === true) return true;
        break;
      case 'allow_fallbacks':
        if (value === false) return true;
        break;
      case 'only':
      case 'ignore':
      case 'quantizations':
        if (Array.isArray(value) && value.length > 0) return true;
        break;
      case 'order':
      case 'sort':
        break;
      default:
        if (value === false) break;
        if (Array.isArray(value) && value.length === 0) break;
        if (isRecord(value) && Object.keys(value).length === 0) break;
        return true;
    }
  }
  return false;
}

/** Sends one route's attempt and mutates the request with provider-specific transforms. */
export async function sendUpstreamAttempt({
  providerContext,
  requestedModel,
  request,
  fraudHeaders,
  userId,
  organizationId,
  sessionId,
  taskId,
  isNonTrialEnterprise,
  search,
  method,
  signal,
  vercelRequestId,
  traceContext,
  costLimit,
  dataRegion,
  upstreamDurationBudgetMs,
  hasFailoverRoute,
  onEncryptedReasoningStripped,
  anthropicUserProfileId,
}: SendUpstreamAttemptInput): Promise<SendUpstreamAttemptResult> {
  if (
    !isAutoSmallFreeModel(requestedModel) &&
    !(await gatewayServesModel(providerContext.provider, requestedModel))
  ) {
    return { type: 'unknown-gateway-model' };
  }

  const usesFreeGatewayRoute =
    providerContext.isFree &&
    providerContext.userByok === null &&
    isFreeGatewayRoute(requestedModel, providerContext.provider.type);
  const freeModelCoolingDown =
    usesFreeGatewayRoute && providerContext.freeModelCoolingDown === undefined
      ? await isFreeModelUpstreamCoolingDown(requestedModel, providerContext.provider.type)
      : providerContext.freeModelCoolingDown;
  if (usesFreeGatewayRoute && freeModelCoolingDown === true) {
    return { type: 'error', response: temporarilyUnavailableResponse(), notInvoked: true };
  }
  // A global cooldown is only safe from unrestricted caller traffic: a caller-specific provider
  // filter or region pin that makes the upstream answer 503 must not cool the model down globally.
  const recordsFreeModelFailure =
    usesFreeGatewayRoute && !hasCallerProviderRestrictions(request) && dataRegion === null;

  const extraHeaders: Record<string, string> = {};
  try {
    const rejection = await applyProviderSpecificLogic({
      provider: providerContext.provider,
      requestedModel,
      requestToMutate: request,
      extraHeaders,
      userByok: providerContext.userByok,
      originalHeaders: fraudHeaders,
      userId,
      organizationId,
      sessionId,
      taskId,
      isNonTrialEnterprise,
      dataRegion,
    });
    if (rejection)
      return { type: 'error', response: rejection, notInvoked: true, modelUnavailable: true };
  } catch (error) {
    if (error instanceof GatewayRoutingConfigUnavailableError) {
      return {
        type: 'error',
        response: temporarilyUnavailableResponse(),
        notInvoked: true,
      };
    }
    throw error;
  }
  if (
    anthropicUserProfileId &&
    isAnthropicUserProfileRoute(providerContext) &&
    isClaudeModel(requestedModel)
  ) {
    extraHeaders[ANTHROPIC_USER_PROFILE_HEADER] = anthropicUserProfileId;
  }
  // This bound limits Kilo debits. The connected Claude organization pays its own bill, and a
  // free route debits nothing.
  if (
    costLimit &&
    providerContext.provider.type !== CLAUDE_BILLING_PROVIDER_ID &&
    !providerContext.isFree
  ) {
    const decision = await enforceRequestCostLimit(
      costLimit.maximumMicrodollars,
      requestedModel,
      request.body,
      costLimit.availableBalanceMicrodollars,
      {
        id: providerContext.provider.type,
        userFunded: providerContext.userByok !== null,
      }
    );
    if (decision.refusal)
      return {
        type: 'error',
        response: NextResponse.json({ error: decision.refusal }, { status: 402 }),
        // The bound is enforced before the send, so the provider was never dialled.
        notInvoked: true,
      };
    if (decision.providerConfig) request.body.provider = decision.providerConfig;
  }

  const startedAt = performance.now();
  const upstream = {
    request,
    search,
    method,
    extraHeaders,
    provider: providerContext.provider,
    signal,
    vercelRequestId,
    ...(traceContext ? { traceContext } : {}),
    reasoningEffort: getReasoningEffort(request),
    durationBudgetMs: upstreamDurationBudgetMs,
  };
  let result = await upstreamRequest(upstream);
  if (result.type === 'error') return result;

  const { provider } = providerContext;
  const accessToken = extraHeaders[OPENAI_ON_BEHALF_OF_TOKEN_HEADER];
  const tracksNotices =
    (provider.type === OPENAI_CHATGPT_PROVIDER_ID && provider.chatGptOwner && accessToken) ||
    (provider.type === CLAUDE_BILLING_PROVIDER_ID && provider.claudeBillingUserProfileId);
  // A new inference provider may not be able to decrypt earlier turns. Only a
  // confirmed rejection before any output or usage permits a same-route retry.
  const encrypted = hasEncryptedReasoning(request);
  const subscriptionFailover =
    !!hasFailoverRoute &&
    (isLikelySubscription(provider.type) ||
      providerContext.userByok?.some(key =>
        isLikelySubscription(key.providerId, key.managedCodingPlan)
      ) === true);
  let probe =
    encrypted || hasFailoverRoute || tracksNotices
      ? readAdmissionError(request, result.response, {
          signal,
          subscriptionFailover,
          encryptedReasoning: encrypted ? 'retry' : undefined,
        })
      : undefined;
  if (encrypted && (await probe)?.code === INVALID_ENCRYPTED_CONTENT) {
    const durationBudgetMs = Math.floor(upstreamDurationBudgetMs - (performance.now() - startedAt));
    if (!signal?.aborted && durationBudgetMs >= MIN_RETRY_BUDGET_MS) {
      const removed = stripEncryptedReasoning(request);
      onEncryptedReasoningStripped?.();
      console.warn('[ai-gateway] Stripped rejected encrypted reasoning; retrying once', {
        providerType: provider.type,
        apiKind: request.kind,
        code: INVALID_ENCRYPTED_CONTENT,
        removed,
        vercelRequestId,
      });
      void result.response.body?.cancel().catch(() => {});
      result = await upstreamRequest({ ...upstream, durationBudgetMs });
      // The first attempt was dialled even if the retry never opened a connection.
      if (result.type === 'error') {
        return { type: 'error', response: result.response };
      }
      probe =
        hasFailoverRoute || tracksNotices
          ? readAdmissionError(request, result.response, {
              signal,
              subscriptionFailover,
              encryptedReasoning: tracksNotices ? 'notice' : undefined,
            })
          : undefined;
    }
  }
  const refusal = hasFailoverRoute ? await probe : undefined;
  let onUsageLimit: ((code: ChatGptSharingLimitCode) => void) | undefined;
  if (
    provider.type === OPENAI_CHATGPT_PROVIDER_ID ||
    provider.type === CLAUDE_BILLING_PROVIDER_ID
  ) {
    let observedLimit: StreamAdmissionError | undefined;
    const syncConnection = async () => {
      const error = await probe;
      if (provider.type === CLAUDE_BILLING_PROVIDER_ID) {
        await recordClaudeBillingRefusalResponse(result.response, provider, error);
      } else {
        await syncChatGptUsageLimit(
          result.response,
          provider.chatGptOwner,
          accessToken,
          error ?? observedLimit
        );
        await recordChatGptCredentialRefusal(
          result.response,
          provider.chatGptOwner,
          accessToken,
          provider.chatGptCredentialKeyId
        );
      }
    };
    if (!result.response.ok || refusal) {
      await syncConnection();
    } else if (tracksNotices) {
      // The bounded probe may have stopped before the error. The rewrite sees it before after() runs.
      if (provider.type === OPENAI_CHATGPT_PROVIDER_ID) {
        onUsageLimit = code => {
          observedLimit = { code };
        };
      }
      try {
        after(syncConnection);
      } catch {
        // No request scope. The next observation can update the notice.
      }
    }
  }

  if (result.response.status === 503 && recordsFreeModelFailure) {
    recordFreeModelUpstream503(requestedModel, providerContext.provider.type);
  }
  return {
    type: 'success',
    response: result.response,
    // A history rejection preserves the connection notice but never authorizes a credential switch.
    ...(refusal && refusal.code !== INVALID_ENCRYPTED_CONTENT && { streamErrorCode: refusal.code }),
    ...(onUsageLimit && { onUsageLimit }),
    toolsAvailable: getToolsAvailable(request),
    toolsUsed: getToolsUsed(request),
  };
}

/**
 * Keeps the stored Claude billing connection in step with Anthropic's answer.
 * A `user_profile_not_billable` or `user_profile_billing_not_authorized`
 * response means the connection can no longer bill, so later requests fail
 * without an upstream call; the other refusals leave it usable and are recorded
 * for the owner to explain. A billed request that succeeds clears the record.
 * Best-effort: a database failure never changes the upstream response the
 * caller already has.
 */
async function recordClaudeBillingRefusalResponse(
  response: Response,
  provider: Provider,
  refusal?: StreamAdmissionError
): Promise<void> {
  if (response.status === 401 || (refusal && isUpstreamAuthErrorCode(refusal.code)))
    invalidateClaudeOperatorToken();
  const userProfileId = provider.claudeBillingUserProfileId;
  const connectedAt = provider.claudeBillingConnectedAt;
  if (!userProfileId || !connectedAt) return;

  try {
    if (refusal) {
      const { code } = refusal;
      if (
        code === CLAUDE_BILLING_REFUSALS.spendingLimit ||
        code === CLAUDE_BILLING_REFUSALS.billingUnavailable ||
        code === CLAUDE_BILLING_REFUSALS.paymentRequiredWithoutCode
      ) {
        await recordClaudeBillingRefusal(userProfileId, code, connectedAt);
      }
      return;
    }
    if (response.ok) {
      if (provider.claudeBillingHasRefusal !== false) {
        await clearClaudeBillingRefusal(userProfileId, connectedAt);
      }
      return;
    }
    if (!isClaudeBillingRefusedStatus(response.status)) return;
    const code = claudeBillingRefusalCodeFor(
      response.status,
      await readBoundedErrorBody(response.clone())
    );
    if (!code) return;
    if (isClaudeBillingConnectionDead(code)) {
      captureMessage('Claude customer billing refused', {
        level: 'error',
        tags: { source: 'claude-billing', refusal_code: code },
      });
      await markClaudeBillingUnavailable(userProfileId, code, connectedAt);
    } else {
      await recordClaudeBillingRefusal(userProfileId, code, connectedAt);
    }
  } catch {
    // Best-effort: the caller still receives the upstream response.
  }
}

/**
 * Keeps the stored ChatGPT plan limit in step with what the delegated upstream
 * says about it, so the web app can show the partner guideline's usage-limit
 * message while it applies and drop it as soon as it stops applying.
 *
 * A 429 records the limit. The response is cloned before it is read, so the
 * original body still streams to the caller unchanged. A response that
 * succeeded clears the record: OpenAI is the only authority on when the
 * allowance returns, and neither the recorded window nor a reconnect can know
 * that a person applied a reset in ChatGPT. The clear runs after the response,
 * so it never adds latency to a request that worked.
 *
 * The owner is the connection the provider named, and the token is the
 * credential that served this request: together they name the exact row the
 * report belongs to. A reconnect that replaced the credential while the request
 * was in flight owns a different connection, and the write is skipped, so the
 * fresh connection never shows a limit it did not report. A request without a
 * delegated token names no connection at all. Both directions are best-effort: a
 * database failure must never change the request's outcome, which is the
 * upstream response the caller already has.
 */
async function syncChatGptUsageLimit(
  response: Response,
  owner: OpenAiChatGptOwner | undefined,
  accessToken: string | undefined,
  refusal?: StreamAdmissionError
): Promise<void> {
  if (!owner || !accessToken) return;

  try {
    if (!refusal && response.ok) {
      await clearOpenAiChatGptUsageLimit(owner, accessToken);
      return;
    }
    if (!refusal && response.status !== 429) return;
    const limit = refusal
      ? chatGptUsageLimitFromMetadata(refusal)
      : readChatGptUsageLimit(response.status, await readBoundedErrorBody(response.clone()));
    if (!limit) return;
    await recordOpenAiChatGptUsageLimit(owner, accessToken, limit);
  } catch {
    // Best-effort: the caller still receives the upstream response.
  }
}

/**
 * Marks the connection errored when OpenAI refuses the credential for good, so
 * routing tells every later request to reconnect instead of sending it again.
 * A not-eligible account fails every later request and every reconnect, so the
 * card explains the restriction. A revoked access token fails every later
 * request until the person signs in again, so the card asks them to reconnect.
 * Any other 401 or 403 leaves the connection alone. The refused response still
 * reaches the caller unchanged. Best-effort, like the usage-limit record above.
 */
async function recordChatGptCredentialRefusal(
  response: Response,
  owner: OpenAiChatGptOwner | undefined,
  accessToken: string | undefined,
  credentialKeyId: string | undefined
): Promise<void> {
  const { status } = response;
  if (!owner || !accessToken || (status !== 401 && status !== 403)) return;

  try {
    const body: unknown = await readBoundedErrorBody(response.clone());
    const message = isChatGptUserNotEligible(status, body)
      ? OPENAI_CHATGPT_NOT_ELIGIBLE_MESSAGE
      : isChatGptTokenRevoked(status, body)
        ? OPENAI_CHATGPT_RECONNECT_MESSAGE
        : null;
    if (!message) return;
    await markOpenAiChatGptNotEligible(owner, {
      accessToken,
      credentialKeyId: credentialKeyId ?? null,
      message,
    });
  } catch {
    // Best-effort: the caller still receives the upstream response.
  }
}
