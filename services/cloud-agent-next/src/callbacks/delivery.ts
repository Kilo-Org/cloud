import type { ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import { TRPCError } from '@trpc/server';
import {
  SECURITY_CALLBACK_BINDING_PATH,
  SECURITY_CALLBACK_BINDING_TARGET,
  SecurityCallbackAttemptSchema,
  type SecurityCallbackDelivery,
} from '@kilocode/worker-utils/security-callback-binding';
import {
  CALLBACK_DELIVERY_ATTEMPT_HEADER,
  CALLBACK_DELIVERY_ATTEMPT_LIMIT_HEADER,
} from '@kilocode/worker-utils/callback-delivery-attempt';
import { CLOUD_AGENT_PARENT_AUTHORITY_DENIED } from '../cloud-agent-authority.js';
import type {
  CallbackDeliveryIdentity,
  CallbackJob,
  CallbackTarget,
  ExecutionCallbackPayload,
} from './types.js';
import { logger } from '../logger.js';
import {
  callbackAuth,
  resolveCallbackDeliveryUrl,
  type CallbackSenderAuthEnv,
} from './callback-auth.js';
import {
  traceHeaders,
  type TraceContext,
} from '../../../../packages/ai-gateway-secure-proxy-contracts/src/trace';

/** Initial callback delivery plus configured Queue redeliveries. Keep wrangler consumer max_retries in sync. */
export const CALLBACK_DELIVERY_MAX_ATTEMPTS = 5;
const BASE_BACKOFF_SECONDS = 60;
const DELIVERY_TIMEOUT_MS = 10_000;

function shouldRetry(status?: number): boolean {
  if (!status) return true;
  if (status === 429) return true;
  return status >= 500;
}

export type DeliveryResult =
  | { type: 'success' }
  | { type: 'retry'; delaySeconds: number }
  | { type: 'failed'; error: string; deadLetter?: boolean };

/** Access and input errors cannot recover through redelivery. */
export function classifyCallbackError(
  error: unknown,
  payload: CallbackDeliveryIdentity,
  attempts: number,
  message: string,
  forcePermanent = false
): DeliveryResult {
  const permanent =
    forcePermanent ||
    (error instanceof TRPCError &&
      ['BAD_REQUEST', 'FORBIDDEN', 'UNAUTHORIZED', 'NOT_FOUND', 'PAYMENT_REQUIRED'].includes(
        error.code
      )) ||
    (error instanceof Error && error.message.includes(CLOUD_AGENT_PARENT_AUTHORITY_DENIED));
  return classifyCallbackDelivery(
    { ok: false, status: permanent ? 403 : 503, error: message },
    payload,
    attempts
  );
}

/** One delivery's outcome. `retryable` marks a refusal that redelivery can fix whatever its status. */
export type TargetResult = {
  ok: boolean;
  status?: number;
  error?: string;
  errorName?: string;
  retryable?: boolean;
};

const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function callbackErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown';
  const name: unknown = error.name;
  return typeof name === 'string' && ERROR_NAME_PATTERN.test(name) ? name : 'Error';
}

function ignoreBodyCancellation(): void {}

function cancelUnreadBody(response: Response): void {
  try {
    void response.body?.cancel().catch(ignoreBodyCancellation);
  } catch {
    // A failed stream teardown must not change how the response was classified.
  }
}

function withTraceHeaders(
  headers: Record<string, string>,
  trace: TraceContext | undefined
): Record<string, string> {
  if (trace === undefined) return { ...headers };
  const merged: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === 'traceparent' || lower === 'tracestate') continue;
    merged[name] = value;
  }
  return { ...merged, ...traceHeaders(trace) };
}

type DeliverySpanOperation = 'callback.http' | 'callback.security_binding';

function logDeliverySpan(
  trace: TraceContext | undefined,
  operation: DeliverySpanOperation,
  delivery: DeliveryResult,
  result: TargetResult
): void {
  if (trace === undefined) return;
  logger
    .withFields({
      event: 'callback_delivery_span',
      traceId: trace.traceId,
      spanId: trace.traceparent.slice(36, 52),
      operation,
      outcome: delivery.type,
      ...(result.errorName === undefined ? {} : { errorName: result.errorName }),
      ...(result.status === undefined ? {} : { status: result.status }),
    })
    .info('Callback delivery span');
}

/**
 * The origin a 3xx answer points at, for the log. Only the origin: the path or
 * query of a redirect target can carry tokens. A missing or invalid Location
 * yields nothing.
 */
function redirectOrigin(response: Response, targetUrl: string): string | undefined {
  if (response.status < 300 || response.status >= 400) return undefined;
  const location = response.headers.get('Location');
  if (!location) return undefined;
  try {
    return new URL(location, targetUrl).origin;
  } catch {
    return undefined;
  }
}

async function deliverToTarget(
  target: CallbackTarget,
  payload: ExecutionCallbackPayload,
  headers: Record<string, string>,
  attempts: number,
  trace: TraceContext | undefined,
  env: CallbackSenderAuthEnv
): Promise<TargetResult> {
  try {
    const requestInit: RequestInit = {
      method: 'POST',
      headers: withTraceHeaders(
        {
          ...headers,
          // The receiver cannot know the queue's retry policy, so every delivery
          // says which attempt it is and how many the sender allows. A refusal
          // the receiver can retry is then distinguishable from the last one.
          [CALLBACK_DELIVERY_ATTEMPT_HEADER]: String(attempts),
          [CALLBACK_DELIVERY_ATTEMPT_LIMIT_HEADER]: String(CALLBACK_DELIVERY_MAX_ATTEMPTS),
        },
        trace
      ),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      // A redirect would carry the target's headers (service credentials) to
      // another URL, so it counts as a non-2xx answer, never as a hop to follow.
      // Targets must be final https URLs; a moved host must be updated where it
      // is registered.
      redirect: 'manual',
    };
    const deliveryUrl = resolveCallbackDeliveryUrl(env, target.url);
    if (deliveryUrl === null) {
      return { ok: false, status: 400, error: 'Invalid callback target' };
    }
    const response = await fetch(deliveryUrl.href, requestInit);
    const movedTo = redirectOrigin(response, deliveryUrl.href);
    // A challenge refuses this Worker's credential (an expired token, a grant or receiver switch
    // not live yet), not the callback itself: redeliver it like a 5xx.
    const challenged =
      (response.status === 401 || response.status === 403) &&
      response.headers.has('www-authenticate');
    cancelUnreadBody(response);

    logger
      .withFields({
        cloudAgentSessionId: payload.cloudAgentSessionId,
        kiloSessionId: payload.kiloSessionId,
        messageId: payload.messageId,
        status: response.status,
        ok: response.ok,
        ...(movedTo === undefined ? {} : { redirectOrigin: movedTo }),
      })
      .info('Callback HTTP response received');

    if (response.ok) return { ok: true, status: response.status };
    if (response.status >= 300 && response.status < 400) {
      return { ok: false, status: response.status, error: 'Callback target redirected' };
    }
    return challenged
      ? { ok: false, status: response.status, retryable: true }
      : { ok: false, status: response.status };
  } catch (err) {
    const errorName = callbackErrorName(err);
    logger
      .withFields({
        cloudAgentSessionId: payload.cloudAgentSessionId,
        kiloSessionId: payload.kiloSessionId,
        messageId: payload.messageId,
        errorName,
      })
      .error('Callback delivery failed');
    return { ok: false, error: errorName, errorName };
  }
}

async function deliverSecurityCallback(
  target: CallbackTarget,
  payload: ExecutionCallbackPayload,
  env: CallbackSenderAuthEnv,
  trace: TraceContext | undefined
): Promise<TargetResult> {
  if (target.url !== SECURITY_CALLBACK_BINDING_TARGET || target.headers !== undefined) {
    return { ok: false, status: 400, error: 'Invalid security callback binding target' };
  }
  const attempt = SecurityCallbackAttemptSchema.safeParse(target.securityCallback);
  if (!attempt.success) {
    return { ok: false, status: 400, error: 'Invalid security callback binding target' };
  }
  if (!env.SECURITY_AUTO_ANALYSIS) {
    return { ok: false, error: 'Security callback binding unavailable' };
  }
  try {
    const body: SecurityCallbackDelivery = { target: attempt.data, payload };
    const response = await env.SECURITY_AUTO_ANALYSIS.fetch(
      new Request(`https://security-auto-analysis${SECURITY_CALLBACK_BINDING_PATH}`, {
        method: 'POST',
        headers: withTraceHeaders({ 'Content-Type': 'application/json' }, trace),
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      })
    );
    const { status } = response;
    cancelUnreadBody(response);
    // 202 accepts the delivery. 409 means the named attempt is no longer live (it completed,
    // expired, was cancelled or was replaced), so no receiver remains for this terminal status and
    // a redelivery cannot make one. Count it as delivered, like an idempotent duplicate.
    const outcome = status === 202 ? 'accepted' : status === 409 ? 'inactive_attempt' : 'refused';
    logger
      .withFields({
        messageId: payload.messageId,
        status,
        callbackKind: attempt.data.kind,
        outcome,
      })
      .info('Security callback binding response received');
    return { ok: status === 202 || status === 409, status };
  } catch (err) {
    const errorName = callbackErrorName(err);
    logger
      .withFields({
        cloudAgentSessionId: payload.cloudAgentSessionId,
        kiloSessionId: payload.kiloSessionId,
        messageId: payload.messageId,
        callbackKind: attempt.data.kind,
        errorName,
      })
      .error('Security callback binding failed');
    return { ok: false, error: 'Security callback binding failed', errorName };
  }
}

/**
 * Delivers one execution callback with the headers `callbackAuth` resolves for its target. With no
 * credential under `sts` nothing is sent and the delivery retries like an unanswered request, so
 * a transient token outage within the retry window can recover.
 */
export async function deliverCallbackJob(
  target: CallbackTarget,
  payload: ExecutionCallbackPayload,
  attempts: number,
  sender: {
    env: CallbackSenderAuthEnv;
    ctx?: ServiceTokensExecutionContext;
    webhookAuth?: CallbackJob['webhookAuth'];
    trace?: TraceContext;
  }
): Promise<DeliveryResult> {
  if (target.url === SECURITY_CALLBACK_BINDING_TARGET || target.securityCallback !== undefined) {
    const result = await deliverSecurityCallback(target, payload, sender.env, sender.trace);
    const delivery = classifyCallbackDelivery(result, payload, attempts);
    logDeliverySpan(sender.trace, 'callback.security_binding', delivery, result);
    return delivery;
  }
  const auth = await callbackAuth(sender.env, target, sender.ctx, sender.webhookAuth);
  if (auth.kind === 'unavailable') {
    logger
      .withFields({
        cloudAgentSessionId: payload.cloudAgentSessionId,
        kiloSessionId: payload.kiloSessionId,
        messageId: payload.messageId,
        credentialReason: auth.reason,
        ...(auth.deniedReason === undefined ? {} : { deniedReason: auth.deniedReason }),
      })
      .error('Callback delivery has no credential');
    if (auth.terminal === true) {
      const delivery = {
        type: 'failed' as const,
        error: `callback credential unavailable: ${auth.reason}`,
      };
      logDeliverySpan(sender.trace, 'callback.http', delivery, { ok: false });
      return delivery;
    }
    const delivery = classifyCallbackDelivery(
      { ok: false, error: `callback credential unavailable: ${auth.reason}` },
      payload,
      attempts
    );
    logDeliverySpan(sender.trace, 'callback.http', delivery, { ok: false });
    return delivery;
  }
  if (auth.kind === 'headers' && auth.legacyWebhook) {
    console.log('webhook_execution_callback_legacy_send');
  }
  const result = await deliverToTarget(
    target,
    payload,
    auth.headers,
    attempts,
    sender.trace,
    sender.env
  );
  const delivery = classifyCallbackDelivery(result, payload, attempts);
  logDeliverySpan(sender.trace, 'callback.http', delivery, result);
  return delivery;
}

export function classifyCallbackDelivery(
  result: TargetResult,
  payload: CallbackDeliveryIdentity,
  attempts: number
): DeliveryResult {
  if (result.ok) {
    return { type: 'success' };
  }

  const retryable = result.retryable === true || shouldRetry(result.status);

  if (attempts < CALLBACK_DELIVERY_MAX_ATTEMPTS && retryable) {
    const delaySeconds = BASE_BACKOFF_SECONDS * 2 ** (attempts - 1);
    logger
      .withFields({
        cloudAgentSessionId: payload.cloudAgentSessionId,
        kiloSessionId: payload.kiloSessionId,
        messageId: payload.messageId,
        attempts,
        resultType: 'retry',
        status: result.status,
        delaySeconds,
      })
      .warn('Callback delivery classified');
    return { type: 'retry', delaySeconds };
  }

  const errorMsg = result.error ?? `HTTP ${result.status}`;
  logger
    .withFields({
      cloudAgentSessionId: payload.cloudAgentSessionId,
      kiloSessionId: payload.kiloSessionId,
      messageId: payload.messageId,
      attempts,
      resultType: retryable ? 'dead_letter' : 'failed',
      status: result.status,
    })
    .error('Callback delivery classified');
  return {
    type: 'failed',
    error: `Callback delivery failed after ${attempts} attempts: ${errorMsg}`,
    ...(retryable ? { deadLetter: true } : {}),
  };
}
