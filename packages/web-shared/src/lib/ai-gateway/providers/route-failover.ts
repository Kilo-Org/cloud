import type { ProviderRoute } from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';
import { stripEncryptedReasoning } from '@kilocode/web-shared/lib/ai-gateway/providers/encrypted-reasoning';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { RouteFailoverAttempt } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision';
import {
  sendUpstreamAttempt,
  type SendUpstreamAttemptInput,
  type SendUpstreamAttemptResult,
} from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-attempt';
import { readBoundedErrorBody } from '@kilocode/web-shared/lib/ai-gateway/bounded-error-body';
import { temporarilyUnavailableResponse } from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
import { GatewayRoutingConfigUnavailableError } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-config';
import {
  MIN_RETRY_BUDGET_MS,
  UPSTREAM_DURATION_BUDGET_MS,
} from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-request';

const ERROR_CODE_PATTERN = /^[\w.:-]{1,64}$/;

type RouteFailoverResult = {
  attempt: SendUpstreamAttemptResult;
  /** The route that sent the returned attempt. */
  providerContext: ProviderRoute;
  /** The request as sent for the returned attempt. */
  request: GatewayRequest;
  /** Every attempt, in order, when the request failed over at least once; otherwise null. */
  failoverAttempts: Promise<RouteFailoverAttempt[]> | null;
};

function attemptStatus(attempt: SendUpstreamAttemptResult): number {
  return attempt.type === 'unknown-gateway-model' ? 404 : attempt.response.status;
}

function failedResponse(attempt: SendUpstreamAttemptResult): Response | null {
  if (attempt.type === 'unknown-gateway-model' || attempt.response.ok) return null;
  return attempt.response;
}

function byokProviderIds(route: ProviderRoute) {
  return route.userByok?.map(byok => byok.providerId) ?? [];
}

function attemptRoute(
  route: ProviderRoute
): Pick<RouteFailoverAttempt, 'provider_type' | 'byok_provider_ids' | 'kilo_credits_fallback'> {
  return {
    provider_type: route.provider.type,
    byok_provider_ids: byokProviderIds(route),
    ...(route.kiloCreditsFallback ? { kilo_credits_fallback: true } : {}),
  };
}

function codeOf(value: unknown): string | undefined {
  return typeof value === 'string' && ERROR_CODE_PATTERN.test(value) ? value : undefined;
}

/**
 * The gateway's own `error_type`, or the provider's error code or type, such as OpenAI's
 * `insufficient_quota` or Anthropic's `rate_limit_error`. Messages can echo request content, so
 * only identifier-shaped codes are kept.
 */
async function readErrorCode(response: Response): Promise<string | undefined> {
  try {
    const body = await readBoundedErrorBody(response);
    if (!isRecord(body)) return undefined;
    const error = isRecord(body.error) ? body.error : {};
    return codeOf(body.error_type) ?? codeOf(error.code) ?? codeOf(error.type) ?? codeOf(body.code);
  } catch {
    return undefined;
  }
}

/** Resolves a later route of the request, or null when it cannot serve it, such as a key the
 * organization policy refuses. */
export type FailoverRoute = () => Promise<ProviderRoute | null>;

function remainingBudgetMs(startedAt: number): number {
  // Node's AbortSignal.timeout throws for a fractional delay.
  return Math.floor(UPSTREAM_DURATION_BUDGET_MS - (performance.now() - startedAt));
}

type PendingAttempt = Omit<RouteFailoverAttempt, 'error_code'> & {
  errorCode: Promise<string | undefined>;
};

/**
 * Tries the next route on an unsuccessful status or a streamed admission refusal before
 * inference. If every route fails, returns the last failure.
 *
 * `getProvider` determines the order: a partner route can fall back to Kilo's gateway,
 * while BYOK routes can fall back to the owner's other routes and, when allowed, Kilo credits.
 */
export async function sendUpstreamWithFailover(
  input: Omit<
    SendUpstreamAttemptInput,
    'upstreamDurationBudgetMs' | 'hasFailoverRoute' | 'onEncryptedReasoningStripped'
  > & {
    /** Builds a fresh, unmutated copy of the request only when a failover attempt needs one. */
    cloneRequest?: () => GatewayRequest;
  },
  failoverRoutes: readonly FailoverRoute[]
): Promise<RouteFailoverResult> {
  const { cloneRequest, ...attemptInput } = input;
  let providerContext = attemptInput.providerContext;
  let request = attemptInput.request;
  if (failoverRoutes.length === 0) {
    return {
      attempt: await sendUpstreamAttempt({
        ...attemptInput,
        upstreamDurationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
      }),
      providerContext,
      request,
      failoverAttempts: null,
    };
  }

  // Provider transforms mutate the request they send, so each failover sends a copy of the original.
  // Callers that can rebuild the request lazily skip the eager deep clone on the happy path.
  const original = cloneRequest ? undefined : structuredClone(request);
  let encryptedReasoningStripped = false;
  const onEncryptedReasoningStripped = () => {
    encryptedReasoningStripped = true;
    if (original) stripEncryptedReasoning(original);
  };
  const copyForFailover = () => {
    if (!cloneRequest) return structuredClone(original as GatewayRequest);
    const copy = cloneRequest();
    if (encryptedReasoningStripped) stripEncryptedReasoning(copy);
    return copy;
  };
  const startedAt = performance.now();
  // Error codes are read off the request path, so reading a slow error body never delays failover
  // or the response.
  const pending: PendingAttempt[] = [];
  let nextRouteIndex = 0;
  let attemptStartedAt = startedAt;
  let attempt = await sendUpstreamAttempt({
    ...attemptInput,
    hasFailoverRoute: true,
    onEncryptedReasoningStripped,
    upstreamDurationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
  });
  let attemptDurationMs = Math.round(performance.now() - attemptStartedAt);
  let stopReason: RouteFailoverAttempt['stop_reason'];
  let recordedAttempt: SendUpstreamAttemptResult | null = null;
  for (;;) {
    if (
      attempt.type === 'unknown-gateway-model' ||
      (attempt.type === 'error' && attempt.modelUnavailable)
    ) {
      stopReason = 'model-unavailable';
      break;
    }
    const streamErrorCode = attempt.type === 'success' ? attempt.streamErrorCode : undefined;
    const failed = streamErrorCode ? attempt.response : failedResponse(attempt);
    if (!failed) break;
    if (input.signal?.aborted) {
      stopReason = 'client-disconnected';
      break;
    }
    providerContext.onUpstreamFailure?.();
    // All attempts share one upstream budget, so the invocation still ends within the route's
    // maxDuration with time left for usage accounting.
    if (remainingBudgetMs(startedAt) < MIN_RETRY_BUDGET_MS) {
      stopReason = 'budget-exhausted';
      break;
    }
    let next: ProviderRoute | null = null;
    try {
      while (!next && nextRouteIndex < failoverRoutes.length) {
        next = await failoverRoutes[nextRouteIndex++]();
      }
    } catch (error) {
      if (error instanceof GatewayRoutingConfigUnavailableError) {
        // Keep the last invoked attempt for failover telemetry so earlier pending attempts do not
        // misattribute this synthetic 503 to the previous upstream route.
        recordedAttempt = attempt;
        attempt = {
          type: 'error',
          response: temporarilyUnavailableResponse(),
        };
        stopReason = 'no-keys-left';
        break;
      }
      throw error;
    }
    if (!next) {
      stopReason = 'no-keys-left';
      break;
    }
    const budgetMs = remainingBudgetMs(startedAt);
    if (input.signal?.aborted) {
      stopReason = 'client-disconnected';
      break;
    }
    if (budgetMs < MIN_RETRY_BUDGET_MS) {
      stopReason = 'budget-exhausted';
      break;
    }
    console.warn('[route-failover] Upstream failed, trying the next route', {
      failedProviderType: providerContext.provider.type,
      nextProviderType: next.provider.type,
      status: failed.status,
      ...(streamErrorCode && { errorCode: streamErrorCode }),
      failedProviderIds: byokProviderIds(providerContext),
      nextProviderIds: byokProviderIds(next),
      ...(input.traceContext && { traceId: input.traceContext.traceId }),
    });
    pending.push({
      ...attemptRoute(providerContext),
      status: failed.status,
      errorCode: streamErrorCode ? Promise.resolve(streamErrorCode) : readErrorCode(failed),
      duration_ms: attemptDurationMs,
      outcome: 'failed-over',
    });
    providerContext = next;
    request = copyForFailover();
    attemptStartedAt = performance.now();
    attempt = await sendUpstreamAttempt({
      ...attemptInput,
      providerContext,
      request,
      hasFailoverRoute: nextRouteIndex < failoverRoutes.length,
      onEncryptedReasoningStripped,
      upstreamDurationBudgetMs: budgetMs,
    });
    attemptDurationMs = Math.round(performance.now() - attemptStartedAt);
  }

  if (pending.length === 0) {
    return { attempt, providerContext, request, failoverAttempts: null };
  }
  const telemetryAttempt = recordedAttempt ?? attempt;
  const streamErrorCode =
    telemetryAttempt.type === 'success' ? telemetryAttempt.streamErrorCode : undefined;
  const failed = failedResponse(telemetryAttempt);
  pending.push({
    ...attemptRoute(providerContext),
    status: attemptStatus(telemetryAttempt),
    // The client still reads the failure, so the code comes from a copy.
    errorCode: failed ? readErrorCode(failed.clone()) : Promise.resolve(streamErrorCode),
    duration_ms: attemptDurationMs,
    ...(failed || streamErrorCode || telemetryAttempt.type === 'unknown-gateway-model'
      ? { outcome: 'failed' as const, stop_reason: stopReason ?? 'no-keys-left' }
      : { outcome: 'served' as const }),
  });
  const failoverAttempts = Promise.all(
    pending.map(async ({ errorCode, ...rest }) => {
      const error_code = await errorCode;
      return error_code ? { ...rest, error_code } : rest;
    })
  );
  return { attempt, providerContext, request, failoverAttempts };
}
