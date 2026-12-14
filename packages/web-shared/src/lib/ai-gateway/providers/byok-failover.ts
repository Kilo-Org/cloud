import type { ProviderRoute } from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';
import { OPENAI_CHATGPT_PROVIDER_ID } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/provider-id';
import { isChatGptStreamRateLimit } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/stream-rate-limit';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { ByokFailoverAttempt } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision';
import {
  sendUpstreamAttempt,
  type SendUpstreamAttemptInput,
  type SendUpstreamAttemptResult,
} from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-attempt';
import { readBoundedErrorBody } from '@kilocode/web-shared/lib/ai-gateway/bounded-error-body';
import { temporarilyUnavailableResponse } from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
import { GatewayRoutingConfigUnavailableError } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-config';
import { UPSTREAM_DURATION_BUDGET_MS } from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-request';

const MIN_FAILOVER_BUDGET_MS = 30_000;
const ERROR_CODE_PATTERN = /^[\w.:-]{1,64}$/;

type ByokFailoverResult = {
  attempt: SendUpstreamAttemptResult;
  /** The route that sent the returned attempt. */
  providerContext: ProviderRoute;
  /** The request as sent for the returned attempt. */
  request: GatewayRequest;
  /** Every attempt, in order, when the request failed over at least once; otherwise null. */
  failoverAttempts: Promise<ByokFailoverAttempt[]> | null;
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
): Pick<ByokFailoverAttempt, 'provider_type' | 'byok_provider_ids' | 'kilo_credits_fallback'> {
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

async function firstUsable(routes: Iterator<FailoverRoute>): Promise<ProviderRoute | null> {
  for (let next = routes.next(); !next.done; next = routes.next()) {
    const route = await next.value();
    if (route) return route;
  }
  return null;
}

function remainingBudgetMs(startedAt: number): number {
  // Node's AbortSignal.timeout throws for a fractional delay.
  return Math.floor(UPSTREAM_DURATION_BUDGET_MS - (performance.now() - startedAt));
}

type PendingAttempt = Omit<ByokFailoverAttempt, 'error_code'> & {
  errorCode: Promise<string | undefined>;
};

/**
 * Sends the request through its first route and, on an unsuccessful status or ChatGPT's
 * streamed token admission refusal, through the next of `failoverRoutes`. When every route fails, the last
 * failure is returned. `getProvider` lists only the owner's BYOK routes after a BYOK route, so
 * failover never reaches another payer's connection from one, and reaches Kilo's route only as
 * the last route, when the owner's setting allows falling back to Kilo credits. A partner route
 * fails over to Kilo's gateway route, which Kilo pays for as well.
 */
export async function sendUpstreamAttemptWithByokFailover(
  input: Omit<SendUpstreamAttemptInput, 'upstreamDurationBudgetMs'>,
  failoverRoutes: readonly FailoverRoute[]
): Promise<ByokFailoverResult> {
  let providerContext = input.providerContext;
  let request = input.request;
  if (failoverRoutes.length === 0) {
    return {
      attempt: await sendUpstreamAttempt({
        ...input,
        upstreamDurationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
      }),
      providerContext,
      request,
      failoverAttempts: null,
    };
  }

  // Provider transforms mutate the request they send, so each failover sends a copy of the original.
  const original = structuredClone(request);
  const startedAt = performance.now();
  // Error codes are read off the request path, so reading a slow error body never delays failover
  // or the response.
  const pending: PendingAttempt[] = [];
  const remainingRoutes = failoverRoutes.values();
  let attemptStartedAt = startedAt;
  let attempt = await sendUpstreamAttempt({
    ...input,
    upstreamDurationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
  });
  let attemptDurationMs = Math.round(performance.now() - attemptStartedAt);
  let stopReason: ByokFailoverAttempt['stop_reason'];
  let recordedAttempt: SendUpstreamAttemptResult | null = null;
  for (;;) {
    if (attempt.type === 'unknown-gateway-model') {
      stopReason = 'model-unavailable';
      break;
    }
    const streamRateLimited =
      providerContext.provider.type === OPENAI_CHATGPT_PROVIDER_ID &&
      request.kind === 'responses' &&
      request.body.stream === true &&
      (await isChatGptStreamRateLimit(attempt.response, input.signal));
    const failed = streamRateLimited ? attempt.response : failedResponse(attempt);
    if (!failed) break;
    if (input.signal?.aborted) {
      stopReason = 'client-disconnected';
      break;
    }
    providerContext.onUpstreamFailure?.();
    // All attempts share one upstream budget, so the invocation still ends within the route's
    // maxDuration with time left for usage accounting.
    if (remainingBudgetMs(startedAt) < MIN_FAILOVER_BUDGET_MS) {
      stopReason = 'budget-exhausted';
      break;
    }
    let next: ProviderRoute | null;
    try {
      next = await firstUsable(remainingRoutes);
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
    if (budgetMs < MIN_FAILOVER_BUDGET_MS) {
      stopReason = 'budget-exhausted';
      break;
    }
    console.warn('[byok-failover] Upstream failed, trying the next route', {
      failedProviderType: providerContext.provider.type,
      nextProviderType: next.provider.type,
      status: failed.status,
      failedProviderIds: byokProviderIds(providerContext),
      nextProviderIds: byokProviderIds(next),
    });
    pending.push({
      ...attemptRoute(providerContext),
      status: failed.status,
      errorCode: streamRateLimited ? Promise.resolve('rate_limit_exceeded') : readErrorCode(failed),
      duration_ms: attemptDurationMs,
      outcome: 'failed-over',
    });
    providerContext = next;
    request = structuredClone(original);
    attemptStartedAt = performance.now();
    attempt = await sendUpstreamAttempt({
      ...input,
      providerContext,
      request,
      upstreamDurationBudgetMs: budgetMs,
    });
    attemptDurationMs = Math.round(performance.now() - attemptStartedAt);
  }

  if (pending.length === 0) {
    return { attempt, providerContext, request, failoverAttempts: null };
  }
  const telemetryAttempt = recordedAttempt ?? attempt;
  const failed = failedResponse(telemetryAttempt);
  pending.push({
    ...attemptRoute(providerContext),
    status: attemptStatus(telemetryAttempt),
    // The client still reads the failure, so the code comes from a copy.
    errorCode: failed ? readErrorCode(failed.clone()) : Promise.resolve(undefined),
    duration_ms: attemptDurationMs,
    ...(failed || telemetryAttempt.type === 'unknown-gateway-model'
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
