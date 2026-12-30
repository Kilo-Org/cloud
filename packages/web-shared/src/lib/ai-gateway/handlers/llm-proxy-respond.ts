import { after, type NextResponse as NextResponseType } from 'next/server';
import type { Span } from '@sentry/nextjs';
import type { User } from '@kilocode/db';
import { applyUpstreamErrorPolicy } from '@kilocode/web-shared/lib/ai-gateway/upstream-error-policy';
import { REPLACED_ANSWER_HEADER } from '@kilocode/web-shared/lib/ai-gateway/replaced-answer-header';
import { recordBriefingUsage } from '@kilocode/web-shared/lib/agent-briefing-usage';
import { recordTerminalNoChargeReceipt } from '@kilocode/web-shared/lib/ai-gateway/terminal-no-charge-receipt';
import { logMicrodollarUsage } from '@kilocode/web-shared/lib/ai-gateway/processUsage';
import type { sendUpstreamAttempt } from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-attempt';
import type { ProviderRoute } from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';
import { makeErrorReadable } from '@kilocode/web-shared/lib/ai-gateway/upstream-error-rewrite';
import {
  setKiloCreditsFallbackHeader,
  setResolvedModelHeader,
} from '@kilocode/web-shared/lib/ai-gateway/upstream-response-headers';
import {
  accountForChatCompletionsMicrodollarUsage,
  accountForMicrodollarUsage,
} from '@kilocode/web-shared/lib/ai-gateway/usage-accounting';
import { extractInferenceRegion } from '@kilocode/web-shared/lib/ai-gateway/request-body-signals';
import {
  logUnrewrittenResponse,
  rewriteModelResponse,
  type RequestLoggingParams,
} from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse';
import { isAnonymousContext, type AnonymousUserContext } from '@kilocode/web-shared/lib/anonymous';
import {
  emitApiMetricsForResponse,
  emitGatewayApiMetrics,
} from '@kilocode/web-shared/lib/ai-gateway/o11y/api-metrics.server';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import type { MicrodollarUsageContext } from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import { errorExceptInTest, logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { StreamObserver } from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.shared';

type RespondInput = {
  streamObserver?: StreamObserver;
  upstream: Extract<Awaited<ReturnType<typeof sendUpstreamAttempt>>, { type: 'success' }>;
  /** The request as sent upstream; provider transforms may have removed its model. */
  request: GatewayRequest;
  /** The resolved model id, lowercased. */
  model: string;
  /** The model id the caller asked for, lowercased. */
  requestedModel: string;
  providerResult: ProviderRoute;
  user: User | AnonymousUserContext;
  organizationId: string | undefined;
  usageContext: MicrodollarUsageContext;
  upstreamSpan: Span;
  requestStartedAt: number;
  briefingSettlementToken: string | null;
  logging: RequestLoggingParams;
  /**
   * The caller is the Cloud Agent runtime credential proxy, a Worker that sees its own client
   * close only when it writes. A streamed 2xx answer then sends keep-alive comments until the
   * first upstream byte, so a stopped run's request is cancelled before its model answers.
   */
  keepAliveUntilFirstByte: boolean;
};

/**
 * Turns a successful upstream attempt into the client response: emits metrics, applies the
 * upstream error policy, starts usage accounting, and rewrites the response for the client.
 *
 * Organizations' Enkrypt output guardrails once scanned the response here, before it was released
 * to the client. Their support was removed, but may be re-added in the future.
 */
export async function respondToUpstream(input: RespondInput): Promise<NextResponseType<unknown>> {
  const { upstream, request, model, providerResult, user, organizationId, usageContext } = input;
  const { response } = upstream;
  const provider = providerResult.provider;
  logExceptInTest(
    'upstream response status: %s, x-vercel-id: %s, session_id: %s',
    response.status,
    response.headers.get('x-vercel-id') || '<none>',
    usageContext.session_id || '<none>'
  );

  const metricsParams = {
    kiloUserId: user.id,
    organizationId,
    isAnonymous: isAnonymousContext(user),
    isStreaming: request.body.stream === true,
    userByok: usageContext.user_byok,
    mode: usageContext.mode || undefined,
    provider: provider.type,
    requestedModel: input.requestedModel,
    resolvedModel: normalizeModelId(model),
    toolsAvailable: upstream.toolsAvailable,
    toolsUsed: upstream.toolsUsed,
    ttfbMs: Math.max(0, Math.round(performance.now() - input.requestStartedAt)),
    statusCode: response.status,
  };
  usageContext.status_code = response.status;
  usageContext.inference_region = extractInferenceRegion(request.body);
  const userByokProviderIds = providerResult.userByok?.map(byok => byok.providerId) ?? null;

  const upstreamErrorResponse = await applyUpstreamErrorPolicy({
    response,
    providerId: provider.type,
    isUserByok: usageContext.user_byok,
    user,
    request: request.body,
    organizationId,
    model: request.body.model ?? model,
    gatewayModel: model,
    byokProviderIds: userByokProviderIds,
  });
  if (upstreamErrorResponse) {
    void response.body?.cancel().catch(() => undefined);
    emitGatewayApiMetrics({ ...metricsParams, completeRequestMs: metricsParams.ttfbMs });
    recordTerminalNoChargeReceipt(usageContext, response.status, logMicrodollarUsage, after);
    return upstreamErrorResponse;
  }

  // Providers may report usage only at the end of the response. Let accounting read
  // its clone past any diagnostic capture limit, or Kilo may pay for unrecorded usage.
  // A 2xx chat completions body is decoded and parsed once by the response rewriter,
  // which feeds usage accounting through a tap instead of cloning the upstream stream.
  const usesChatCompletionsUsageTap =
    request.kind === 'chat_completions' && response.status < 400 && response.body != null;
  const chatUsageAccounting = usesChatCompletionsUsageTap
    ? accountForChatCompletionsMicrodollarUsage(
        response,
        usageContext,
        input.upstreamSpan,
        provider
      )
    : null;
  const accounting =
    chatUsageAccounting ??
    accountForMicrodollarUsage(response.clone(), usageContext, input.upstreamSpan, provider);
  const usageTap = chatUsageAccounting?.usageTap;
  emitApiMetricsForResponse(metricsParams, accounting.statsPromise, input.requestStartedAt);
  // The rewrite sees the upstream id only if it reaches the client; accounting reads the whole body.
  usageContext.providerMetadataCapture?.captureUpstreamIdFallback(
    accounting.statsPromise.then(stats => stats.messageId)
  );
  // This answer is now accounted, so a decline that replaces it may already be
  // charged. `x-should-retry` describes the replacement's own condition, not the
  // charge: the marker is what tells a client that a repeat can pay for the same
  // generation twice. A decline of an upstream error is not marked, because that
  // error carries no usage to charge again.
  const answered = response.ok;
  const declineAfterAnswer = <T extends Response>(replacement: T): T => {
    if (answered && !replacement.ok) replacement.headers.set(REPLACED_ANSWER_HEADER, 'true');
    return replacement;
  };
  const markKiloCreditsFallback = <T extends Response>(response: T): T =>
    setKiloCreditsFallbackHeader(
      response,
      answered && providerResult.kiloCreditsFallback === true && !providerResult.isFree
    );
  const settlementToken = input.briefingSettlementToken;
  const sessionId = usageContext.session_id;
  if (
    settlementToken &&
    !isAnonymousContext(user) &&
    !usageContext.isStreaming &&
    usageContext.auto_model === null &&
    sessionId?.startsWith('agent-briefing:') &&
    usageContext.clientRequestId === sessionId
  ) {
    after(
      accounting.usagePromise
        .then(usage =>
          recordBriefingUsage({
            kiloUserId: user.id,
            organizationId,
            generationId: sessionId,
            settlementToken,
            usage,
          })
        )
        .catch(() => {
          errorExceptInTest('Briefing accounting receipt could not be stored');
        })
    );
  }

  const errorResponse = await makeErrorReadable({
    provider: provider.type,
    requestedModel: model,
    request,
    response,
    userByokProviderIds,
    responseIds: {
      usageId: input.logging.usage_id,
      onUpstreamId: id => usageContext.providerMetadataCapture?.captureUpstreamId(id),
    },
  });
  if (errorResponse) {
    await logUnrewrittenResponse({
      response,
      model,
      logging: input.logging,
      error: null,
    });
    return markKiloCreditsFallback(declineAfterAnswer(errorResponse));
  }

  let rewritten: Awaited<ReturnType<typeof rewriteModelResponse>>;
  try {
    rewritten = await rewriteModelResponse({
      streamObserver: input.streamObserver,
      response,
      model,
      providerId: provider.type,
      kind: request.kind,
      isFree: usageContext.is_free,
      userByok: usageContext.user_byok,
      pricing: usageContext.pricing,
      logging: input.logging,
      responseTransforms: provider.responseTransforms,
      providerMetadataCapture: usageContext.providerMetadataCapture,
      onUsageLimit: upstream.onUsageLimit,
      keepAliveUntilFirstByte: input.keepAliveUntilFirstByte,
      isStreaming: usageContext.isStreaming,
      ...(usageTap ? { usageTap, requestStartedAt: usageContext.requestStartedAt } : {}),
    });
  } catch (error) {
    usageTap?.fail(error);
    cancelUnconsumedResponseBody(response, error);
    throw error;
  }

  return markKiloCreditsFallback(
    declineAfterAnswer(setResolvedModelHeader(rewritten, model, input.requestedModel))
  );
}

function cancelUnconsumedResponseBody(response: Response, reason: unknown) {
  const body = response.body;
  if (!body || body.locked) return;
  try {
    void body.cancel(reason).catch(() => undefined);
  } catch {
    // Releasing an unused upstream body is best-effort on this error path.
  }
}
