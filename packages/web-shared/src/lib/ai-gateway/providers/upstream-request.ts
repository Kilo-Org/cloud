import { fetchWithBackoff } from '../../fetchWithBackoff';
import { captureException, captureMessage } from '@sentry/nextjs';
import { errorExceptInTest, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type {
  GatewayRequest,
  OpenRouterGeneration,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { ATTRIBUTION_HEADERS } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/attribution-headers';
import { getReasoningEffortTimeoutSuggestion } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/request-helpers';
import type { Provider, ProviderType } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { after, NextResponse } from 'next/server';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';
import { withRequestId } from '@kilocode/web-shared/lib/ai-gateway/request-id';
import { buildSecureProxyRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/secure-proxy';
import {
  secureProxyCredential,
  type SecureProxySenderFailure,
} from '@kilocode/web-shared/lib/ai-gateway/providers/secure-proxy-sender';
import { signBedrockRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/aws-bedrock-signing';
import type { CustomLlmAwsBedrockCredentials } from '@kilocode/db/schema-types';
import {
  isUpstreamUrlPolicyEnforced,
  rejectDisallowedUpstreamUrls,
  rejectUpstreamRedirect,
} from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-url-policy';
import {
  UpstreamAddressUnverifiedError,
  type UpstreamPoolTier,
  upstreamDispatcherFor,
} from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-connection';
import type { Dispatcher } from 'undici';
import { fetchClaudeWithRetry } from '@kilocode/web-shared/lib/auth/claude/http';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { VERCEL_AI_GATEWAY } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import { resolveProviderApiKey } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/gateway-provider';
import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import { untilAborted } from '@kilocode/web-shared/lib/until-aborted';
import {
  getChatApiBody,
  getChatApiPath,
  getChatApiSearch,
} from '@kilocode/web-shared/lib/ai-gateway/providers/chat-api-paths';
import {
  MAX_JSON_RESPONSE_BYTES,
  UpstreamResponseTooLargeError,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.shared';

type UpstreamFetchFailureFamily =
  | 'request_timeout'
  | 'headers_timeout'
  | 'connect_timeout'
  | 'read_timeout'
  | 'conn_reset'
  | 'abort'
  | 'unknown';

/**
 * Hard cap on one upstream call, from the fetch through the last body byte; the
 * abort stays armed while the response streams.
 *
 * The gateway route's `maxDuration` of 1800s (Vercel's extended maximum, a beta
 * that only applies when set per function) covers the whole invocation,
 * including the `after()` work that starts once the stream ends. That work runs
 * in sequence in `countAndStoreUsage`: the generation lookup (`fetchGeneration`,
 * about 75s of backoff), then the usage-record call (`ATTEMPT_TIMEOUT_MS`, 90s),
 * then its local fallback write. By design that can need ~165s plus the
 * fallback, nearly all of the 200s this cap leaves. Production logs agree on the
 * typical case (after() done within 80s of a stream that ran this full cap), but
 * only the design bound covers a slow usage endpoint, so the cap is not raised:
 * a function killed at maxDuration loses its usage record.
 *
 * There is no separate header timer here: Node's fetch (undici) already fails a
 * header wait after 300s (`headersTimeout`, surfaced as UND_ERR_HEADERS_TIMEOUT
 * and classified `headers_timeout`), and that limit stops once headers arrive.
 */
export const UPSTREAM_DURATION_BUDGET_MS = 1600 * 1000;

/** Keep the known refusal rather than starting another attempt with too little time. */
export const MIN_RETRY_BUDGET_MS = 30_000;

/**
 * Cap on bytes read from a streamed (SSE) upstream response. Non-streamed
 * responses use `MAX_JSON_RESPONSE_BYTES`, which the parsers already enforce.
 */
export const MAX_UPSTREAM_STREAM_RESPONSE_BYTES = 64 * 1024 * 1024;

/**
 * Exhaustive pool tier map per provider type. Only the two high-volume,
 * code-owned shared gateway providers receive elevated pools within the shared
 * 512-socket platform budget (`openrouter`: 384, `vercel`: 128); all other
 * providers and customer-configured origins stay on the 64-socket default pool.
 */
const POOL_TIER_BY_PROVIDER_TYPE: Readonly<Record<ProviderType, UpstreamPoolTier>> = {
  openrouter: 'platform-primary',
  vercel: 'platform-secondary',
  'openai-chatgpt': 'default',
  'claude-billing': 'default',
  'direct-byok': 'default',
  custom: 'default',
  'custom-public': 'default',
  partner: 'default',
  'dev-tools': 'default',
};

/**
 * What a route's `maxDuration` must keep beyond its upstream budget for the
 * deferred usage work described above.
 */
export const UPSTREAM_POST_RESPONSE_HEADROOM_MS = 200 * 1000;

function formatSeconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(1))}s`;
}

/**
 * Abort reason when `UPSTREAM_DURATION_BUDGET_MS` stops an upstream call. Its
 * name stays `TimeoutError`, so failure classification is unchanged. It records
 * whether the response headers had arrived, so the logs and the client-visible
 * error can tell a header wait from a stream that outlived the budget.
 */
export class UpstreamTimeoutError extends Error {
  override readonly name = 'TimeoutError';
  readonly limitMs: number;
  /** Time from the upstream fetch to its response headers; null if they never arrived. */
  readonly headersReceivedAfterMs: number | null;

  constructor(limitMs: number, headersReceivedAfterMs: number | null) {
    super(
      headersReceivedAfterMs === null
        ? `gateway timeout after ${limitMs}ms waiting for upstream response headers`
        : `upstream stream exceeded the gateway duration budget after ${formatSeconds(limitMs)} (headers at ${formatSeconds(headersReceivedAfterMs)})`
    );
    this.limitMs = limitMs;
    this.headersReceivedAfterMs = headersReceivedAfterMs;
  }
}

// fetchWithBackoff reserves the next delay before retrying, so 75s yields about one minute.
const GENERATION_FETCH_MAX_DELAY_MS = 75 * 1000;

function appendQueryString(apiUrl: string, search: string): string {
  if (!search) return apiUrl;

  const url = new URL(apiUrl);
  const query = `${url.search}${url.search ? '&' : '?'}${search.slice(1)}`;
  return new URL(`${query}${url.hash}`, url).toString();
}

function getProviderTargetHost(apiUrl: string): string {
  try {
    return new URL(apiUrl).host;
  } catch {
    return 'invalid_provider_api_url';
  }
}

function getProviderOrigin(apiUrl: string): string {
  try {
    return new URL(apiUrl).origin;
  } catch {
    return 'invalid_provider_api_url';
  }
}

function getErrorName(error: unknown): string {
  if (error instanceof Error) return error.name;
  if (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    typeof error.name === 'string'
  ) {
    return error.name;
  }
  return 'UnknownError';
}

function redactUrlsFromErrorMessage(message: string): string {
  return message.replace(/https?:\/\/[^\s)]+/g, '[redacted-url]');
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return redactUrlsFromErrorMessage(error.message);
  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
  ) {
    return redactUrlsFromErrorMessage(error.message);
  }
  return 'Unknown upstream fetch error';
}

function getCauseCode(cause: unknown): string | undefined {
  if (
    typeof cause === 'object' &&
    cause !== null &&
    'code' in cause &&
    (typeof cause.code === 'string' || typeof cause.code === 'number')
  ) {
    return String(cause.code);
  }
  return undefined;
}

function getCauseName(cause: unknown): string | undefined {
  if (cause instanceof Error) return cause.name;
  if (
    typeof cause === 'object' &&
    cause !== null &&
    'name' in cause &&
    typeof cause.name === 'string'
  ) {
    return cause.name;
  }
  return undefined;
}

function getCauseMessage(cause: unknown): string | undefined {
  if (cause instanceof Error) return redactUrlsFromErrorMessage(cause.message);
  if (
    typeof cause === 'object' &&
    cause !== null &&
    'message' in cause &&
    typeof cause.message === 'string'
  ) {
    return redactUrlsFromErrorMessage(cause.message);
  }
  return undefined;
}

function createLoggedFetchFailure(errorName: string, errorMessage: string): Error {
  const loggedError = new Error(errorMessage);
  loggedError.name = errorName;
  return loggedError;
}

/**
 * The gateway refuses a connection whose target it could not verify (see
 * `upstream-connection.ts`): before the fetch, or inside the connection when the
 * pinned address is gone. undici reports the second as a fetch error whose cause
 * is the refusal, so the cause chain is followed.
 */
function findUpstreamAddressUnverified(error: unknown): UpstreamAddressUnverifiedError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth += 1) {
    if (current instanceof UpstreamAddressUnverifiedError) return current;
    try {
      current = 'cause' in current ? current.cause : undefined;
    } catch {
      // A cause that a wrapped error refuses to read is not a refusal; the fetch
      // failure handling below then reports the error it already reports.
      return undefined;
    }
  }
  return undefined;
}

function classifyUpstreamFetchFailure({
  errorName,
  causeCode,
  causeName,
}: {
  errorName: string;
  causeCode: string | undefined;
  causeName: string | undefined;
}): UpstreamFetchFailureFamily {
  if (errorName === 'TimeoutError' || causeName === 'TimeoutError') {
    return 'request_timeout';
  }

  if (errorName === 'AbortError' || causeName === 'AbortError' || causeCode === 'ABORT_ERR') {
    return 'abort';
  }

  switch (causeCode) {
    case 'UND_ERR_HEADERS_TIMEOUT':
      return 'headers_timeout';
    case 'UND_ERR_CONNECT_TIMEOUT':
      return 'connect_timeout';
    case 'UND_ERR_BODY_TIMEOUT':
    case 'ETIMEDOUT':
      return 'read_timeout';
    case 'ECONNRESET':
      return 'conn_reset';
    default:
      return 'unknown';
  }
}

function isTimeoutFailure(failureFamily: UpstreamFetchFailureFamily): boolean {
  return (
    failureFamily === 'request_timeout' ||
    failureFamily === 'headers_timeout' ||
    failureFamily === 'connect_timeout' ||
    failureFamily === 'read_timeout'
  );
}

/**
 * The client going away also aborts our upstream fetch, so the abort has to be
 * attributed to the client rather than reported as an upstream fault. The body
 * is mostly for logs and observability: the client that would read it is gone.
 * 499 mirrors the nginx convention so these cancellations do not show up as
 * upstream 5xx failures.
 */
function clientDisconnectResponse(vercelRequestId: string | null | undefined) {
  const error = withRequestId(
    'The client disconnected before the upstream provider responded, so the request was cancelled. The upstream provider did not fail.',
    vercelRequestId
  );
  return NextResponse.json(
    {
      error,
      error_type: ProxyErrorType.client_disconnect,
      message: error,
      ...(vercelRequestId && { vercel_request_id: vercelRequestId }),
    },
    { status: 499 }
  );
}

function isStreamingRequestBody(body: object): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    'stream' in body &&
    (body as { stream?: unknown }).stream === true
  );
}

function upstreamResponseByteLimit(response: Response, requestStreaming: boolean): number {
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (contentType.includes('application/json')) return MAX_JSON_RESPONSE_BYTES;
  if (contentType !== '' || requestStreaming) return MAX_UPSTREAM_STREAM_RESPONSE_BYTES;
  return MAX_JSON_RESPONSE_BYTES;
}

function oversizedResponseBody(error: UpstreamResponseTooLargeError): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(error);
    },
  });
}

/**
 * Returns a response whose body errors with `UpstreamResponseTooLargeError` once
 * more than `limit` bytes have been read, cancelling the upstream reader.
 */
function boundUpstreamResponse(response: Response, limit: number): Response {
  const body = response.body;
  if (!body) return response;
  const reader = body.getReader();
  let totalBytes = 0;
  let finished = false;
  const bounded = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (finished) return;
        if (done) {
          finished = true;
          controller.close();
          reader.releaseLock();
          return;
        }
        totalBytes += value.byteLength;
        if (totalBytes > limit) {
          const error = new UpstreamResponseTooLargeError(
            `The upstream response exceeded the maximum allowed size of ${limit} bytes.`
          );
          finished = true;
          void reader.cancel(error).catch(() => undefined);
          controller.error(error);
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        if (finished) return;
        finished = true;
        try {
          controller.error(error);
        } catch {
          // The consumer cancelled while the upstream read was settling.
        }
      }
    },
    async cancel(reason) {
      if (finished) return;
      finished = true;
      await reader.cancel(reason).catch(() => undefined);
    },
  });
  return new Response(bounded, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function upstreamFetchFailureResponse(
  failureFamily: UpstreamFetchFailureFamily,
  vercelRequestId: string | null | undefined,
  reasoningEffort: string | null
) {
  const error = withRequestId(
    isTimeoutFailure(failureFamily)
      ? `The upstream provider did not send response headers before the gateway timeout.${getReasoningEffortTimeoutSuggestion(reasoningEffort)}`
      : 'The upstream provider closed the connection before sending a response.',
    vercelRequestId
  );
  return NextResponse.json(
    {
      error,
      error_type: ProxyErrorType.upstream_disconnect,
      message: error,
      ...(vercelRequestId && { vercel_request_id: vercelRequestId }),
    },
    { status: 503 }
  );
}

/**
 * No usable credential for the secure-proxy forward, so the proxy was never dialled: no request
 * left the gateway and no provider was billed. Two of the sender's reasons clear themselves and a
 * retry then succeeds: `credential_not_held` while the cold-instance mint finishes, and
 * `token_unavailable` while STS is unreachable or in backoff. Those answer 503
 * `temporarily_unavailable`. The rest are a configuration or a refused grant that a retry never
 * fixes, so they answer 500 `secure_proxy_credential_misconfigured` and say nothing about retrying.
 * The sender logged the reason once (`secure-proxy-sender.ts`).
 */
function secureProxyCredentialResponse(
  reason: SecureProxySenderFailure,
  vercelRequestId: string | null | undefined
) {
  const retryable = reason === 'credential_not_held' || reason === 'token_unavailable';
  const error = withRequestId(
    retryable
      ? 'The gateway could not authenticate its secure proxy yet, so the request was not sent upstream. Retry the request.'
      : 'The gateway is misconfigured for its secure proxy, so the request was not sent upstream.',
    vercelRequestId
  );
  return NextResponse.json(
    {
      error,
      error_type: retryable
        ? ProxyErrorType.temporarily_unavailable
        : ProxyErrorType.secure_proxy_credential_misconfigured,
      message: error,
      ...(vercelRequestId && { vercel_request_id: vercelRequestId }),
    },
    { status: retryable ? 503 : 500 }
  );
}

/**
 * The gateway could not read its own key for this provider (the Kilo gateway key, read per
 * request), so nothing was sent and no provider was billed. The reader reported the failure; a
 * retry reads it again.
 */
function upstreamCredentialUnavailableResponse(vercelRequestId: string | null | undefined) {
  const error = withRequestId(
    'The gateway could not read its credential for the upstream provider, so the request was not sent upstream. Retry the request.',
    vercelRequestId
  );
  return NextResponse.json(
    {
      error,
      error_type: ProxyErrorType.temporarily_unavailable,
      message: error,
      ...(vercelRequestId && { vercel_request_id: vercelRequestId }),
    },
    { status: 503 }
  );
}

async function buildSignedBedrockRequest({
  url,
  method,
  headers,
  body,
  credentials,
}: {
  url: string;
  method: string;
  headers: Headers;
  body: object;
  credentials: CustomLlmAwsBedrockCredentials;
}) {
  const serializedBody = JSON.stringify(body);
  return {
    url,
    headers: await signBedrockRequest({
      url,
      method,
      headers,
      body: serializedBody,
      credentials,
    }),
    body: serializedBody,
  };
}

export type UpstreamFetchResult =
  | { type: 'success'; response: Response }
  | {
      type: 'error';
      response: NextResponse;
      /**
       * Set when the fetch itself failed, so the request may have reached the provider. Absent
       * when the URL policy refused the request or its redirect.
       */
      fetchFailure?: { timedOut: boolean };
      /**
       * Affirmative proof that nothing was dialled: the gateway refused the target before it
       * opened a connection. The URL-policy refusal, a missing secure-proxy credential and an
       * unreadable or interrupted provider key read set it. A redirect refusal and every fetch
       * failure leave it unset because the request reached the network, so "no `fetchFailure`"
       * alone never means "the provider was not called".
       */
      notInvoked?: true;
    };

type UpstreamFetchInput = {
  provider: Pick<
    Provider,
    'type' | 'apiUrl' | 'apiKey' | 'apiKeyHeader' | 'secureProxy' | 'awsBedrock' | 'refuseRedirects'
  >;
  method: string;
  /** Sent as JSON, or as multipart when it is `FormData`, which lets fetch set the boundary. */
  body: object;
  extraHeaders?: Record<string, string>;
  /** The incoming request signal: a client that goes away aborts the upstream call too. */
  signal?: AbortSignal;
  /** Incoming `x-vercel-id`, used to correlate failures with the platform logs. */
  vercelRequestId?: string | null;
  reasoningEffort?: string | null;
  requestErrorMessage?: string;
  /** Whether the request asked for a streamed response. */
  requestStreaming?: boolean;
  /**
   * Hard cap on the call, from the fetch through the last body byte. It must leave the route's
   * `maxDuration` room for the deferred usage work; see `UPSTREAM_DURATION_BUDGET_MS`.
   */
  durationBudgetMs: number;
};

async function sendUpstreamFetch({
  provider,
  apiUrl,
  path,
  resolveUrl,
  method,
  body,
  extraHeaders = {},
  signal,
  vercelRequestId,
  reasoningEffort = null,
  requestErrorMessage,
  requestStreaming,
  durationBudgetMs,
}: UpstreamFetchInput & {
  /** Reported with fetch failures, along with `path`. */
  apiUrl: string;
  path: string;
  resolveUrl: () => string;
}): Promise<UpstreamFetchResult> {
  const isMultipartBody = body instanceof FormData;
  if (isMultipartBody && (provider.secureProxy || provider.awsBedrock)) {
    throw new Error(`Provider ${provider.type} cannot send a multipart upstream body`);
  }
  if (signal?.aborted) {
    return { type: 'error', response: clientDisconnectResponse(vercelRequestId), notInvoked: true };
  }

  // The budget starts before the provider key is read, so a stalled read spends this attempt's
  // budget rather than escaping it, and a client that goes away ends the wait.
  const fetchStartedAt = performance.now();
  let headersReceivedAfterMs: number | null = null;
  // AbortSignal.timeout keeps its timer unref'd; re-aborting through our own
  // controller lets the abort reason say which phase the budget ran out in.
  const timeoutController = new AbortController();
  const budgetSignal = AbortSignal.timeout(durationBudgetMs);
  const onBudgetExceeded = () => {
    const reason = new UpstreamTimeoutError(durationBudgetMs, headersReceivedAfterMs);
    errorExceptInTest(`[upstreamRequest] ${reason.message}`, {
      vercelRequestId: vercelRequestId ?? '<none>',
      phase: headersReceivedAfterMs === null ? 'headers' : 'stream',
    });
    timeoutController.abort(reason);
  };
  budgetSignal.addEventListener('abort', onBudgetExceeded);
  after(() => {
    budgetSignal.removeEventListener('abort', onBudgetExceeded);
  });
  const combinedSignal = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal;

  const headers = new Headers();
  for (const [key, value] of Object.entries(ATTRIBUTION_HEADERS)) {
    headers.set(key, value);
  }
  try {
    if (provider.secureProxy) {
      for (const [key, value] of Object.entries(provider.secureProxy.upstreamAuthHeaders)) {
        headers.set(key, value);
      }
    } else if (!provider.awsBedrock) {
      const format = provider.apiKeyHeader === 'x-api-key' ? 'raw' : 'bearer';
      // The read itself is left to finish when the wait ends, since other requests may share it.
      const value =
        typeof provider.apiKey === 'string'
          ? providerApiKeyHeaderValue(provider.apiKey, format)
          : await untilAborted(resolveProviderApiKey(provider.apiKey, format), combinedSignal);
      combinedSignal.throwIfAborted();
      headers.set(provider.apiKeyHeader ?? 'Authorization', value);
    }
  } catch {
    budgetSignal.removeEventListener('abort', onBudgetExceeded);
    const abortedByClient = signal !== undefined && combinedSignal.reason === signal.reason;
    return {
      type: 'error',
      response: !combinedSignal.aborted
        ? upstreamCredentialUnavailableResponse(vercelRequestId)
        : abortedByClient
          ? clientDisconnectResponse(vercelRequestId)
          : upstreamFetchFailureResponse('request_timeout', vercelRequestId, reasoningEffort),
      notInvoked: true,
    };
  }
  if (!isMultipartBody) {
    headers.set('Content-Type', 'application/json');
  }

  Object.entries(extraHeaders).forEach(([key, value]) => {
    headers.set(key, value);
  });

  try {
    const targetUrl = resolveUrl();
    let outgoing: { url: string; headers: Headers; body: string | FormData };
    if (provider.secureProxy) {
      const credential = await secureProxyCredential({
        proxyUrl: provider.secureProxy.url,
        signal: combinedSignal,
      });
      if (credential.kind === 'unavailable') {
        budgetSignal.removeEventListener('abort', onBudgetExceeded);
        // The wait ends early when the client goes away or the budget runs out, so nothing was
        // dialled and nothing was billed either way.
        if (combinedSignal.aborted) {
          return {
            type: 'error',
            response:
              signal?.aborted && combinedSignal.reason === signal.reason
                ? clientDisconnectResponse(vercelRequestId)
                : upstreamFetchFailureResponse('request_timeout', vercelRequestId, reasoningEffort),
            notInvoked: true,
          };
        }
        return {
          type: 'error',
          response: secureProxyCredentialResponse(credential.reason, vercelRequestId),
          // The credential is read before any connection is opened, so the provider was never
          // dialled and was not billed.
          notInvoked: true,
        };
      }
      outgoing = buildSecureProxyRequest({
        proxyUrl: provider.secureProxy.url,
        authorization: credential.authorization,
        upstreamUrl: targetUrl,
        upstreamHeaders: headers,
        body,
      });
    } else if (provider.awsBedrock) {
      outgoing = await buildSignedBedrockRequest({
        url: targetUrl,
        method,
        headers,
        body,
        credentials: provider.awsBedrock,
      });
    } else {
      outgoing = {
        url: targetUrl,
        headers,
        body: body instanceof FormData ? body : JSON.stringify(body),
      };
    }

    // SSRF guard: see upstream-url-policy.ts. The secure proxy fetches the
    // upstream URL from the relay body, so both hops are checked.
    const enforceUrlPolicy = isUpstreamUrlPolicyEnforced();
    const urlPolicy = enforceUrlPolicy
      ? await rejectDisallowedUpstreamUrls({
          urls: provider.secureProxy ? [outgoing.url, targetUrl] : [outgoing.url],
          providerId: provider.type,
          vercelRequestId,
          signal: combinedSignal,
        })
      : null;
    if (urlPolicy?.rejected) {
      budgetSignal.removeEventListener('abort', onBudgetExceeded);
      // The policy answers before any connection is opened, so the provider was never dialled.
      return { type: 'error', response: urlPolicy.rejected, notInvoked: true };
    }

    // The request below dials the hop this process opens, so it connects to the
    // addresses the policy checked for that exact URL. The secure-proxy
    // `targetUrl` is a body field the relay dials itself, so only the policy
    // check applies to it.
    const poolTier: UpstreamPoolTier = provider.secureProxy
      ? 'default'
      : POOL_TIER_BY_PROVIDER_TYPE[provider.type];
    const dispatcher = urlPolicy
      ? upstreamDispatcherFor(
          urlPolicy.dialed.hostname,
          urlPolicy.dialed.addresses,
          urlPolicy.dialed.expiresAt,
          poolTier,
          poolTier === 'default' ? undefined : new URL(outgoing.url).origin
        )
      : undefined;

    const requestOptions: RequestInit & { duplex: 'half'; dispatcher?: Dispatcher } = {
      method,
      headers: outgoing.headers,
      body: outgoing.body,
      // Built deployments handle redirects in the URL policy without forwarding the token.
      // Without that policy, a secure proxy request still refuses redirects.
      redirect: enforceUrlPolicy
        ? 'manual'
        : provider.secureProxy || provider.refuseRedirects
          ? 'error'
          : 'follow',
      duplex: 'half',
      signal: combinedSignal,
      ...(dispatcher ? { dispatcher } : {}),
    };
    // An abort that is already signalled here has dialled nothing: the check runs before the
    // fetch call, so the provider cannot have been reached. Reporting it as such is what lets a
    // caller distinguish "never called" from "fetch threw after it was attempted".
    if (combinedSignal.aborted) {
      budgetSignal.removeEventListener('abort', onBudgetExceeded);
      return {
        type: 'error',
        response:
          signal?.aborted && combinedSignal.reason === signal.reason
            ? clientDisconnectResponse(vercelRequestId)
            : upstreamFetchFailureResponse('request_timeout', vercelRequestId, reasoningEffort),
        notInvoked: true,
      };
    }
    const response =
      provider.type === 'claude-billing'
        ? await fetchClaudeWithRetry(
            outgoing.url,
            async () => requestOptions,
            status => status === 503,
            combinedSignal
          )
        : await fetch(outgoing.url, requestOptions);
    headersReceivedAfterMs = performance.now() - fetchStartedAt;
    const redirectRejection = enforceUrlPolicy
      ? await rejectUpstreamRedirect({
          response,
          url: outgoing.url,
          providerId: provider.type,
          vercelRequestId,
        })
      : null;
    if (redirectRejection) {
      budgetSignal.removeEventListener('abort', onBudgetExceeded);
      return { type: 'error', response: redirectRejection };
    }
    const responseByteLimit = upstreamResponseByteLimit(
      response,
      requestStreaming ?? isStreamingRequestBody(body)
    );
    const declaredLength = response.headers.get('content-length');
    if (declaredLength !== null) {
      const parsedLength = Number(declaredLength);
      if (Number.isFinite(parsedLength) && parsedLength > responseByteLimit) {
        budgetSignal.removeEventListener('abort', onBudgetExceeded);
        const error = new UpstreamResponseTooLargeError(
          `The upstream response exceeded the maximum allowed size of ${responseByteLimit} bytes.`
        );
        void response.body?.cancel(error).catch(() => undefined);
        return {
          type: 'success',
          response: new Response(oversizedResponseBody(error), {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          }),
        };
      }
    }
    return { type: 'success', response: boundUpstreamResponse(response, responseByteLimit) };
  } catch (error) {
    // No response body to bound; a later fallback attempt must not be blamed
    // for this attempt's budget.
    budgetSignal.removeEventListener('abort', onBudgetExceeded);
    const reportedErrorMessage =
      provider.type === 'openrouter' ? 'OpenRouter upstream request failed' : requestErrorMessage;
    // A refused connection is the gateway's own decision, not a provider fault,
    // so it is reported apart from the upstream fetch failures. The client
    // answer stays the generic upstream failure response.
    const unverified = findUpstreamAddressUnverified(error);
    if (unverified) {
      try {
        const metadata = {
          providerId: provider.type,
          targetHost: getProviderTargetHost(apiUrl),
          path,
          code: unverified.code,
          ...(vercelRequestId && { vercelRequestId }),
        };
        errorExceptInTest('AI gateway upstream connection refused', metadata);
        const reportedError = reportedErrorMessage ? new Error(reportedErrorMessage) : unverified;
        captureException(reportedError, {
          level: 'error',
          tags: {
            source: 'ai-gateway-upstream-connection',
            provider: provider.type,
            code: unverified.code,
          },
          extra: metadata,
        });
      } catch {
        // The failure must remain caller-visible even when reporting fails.
      }
      return {
        type: 'error',
        response: upstreamFetchFailureResponse('unknown', vercelRequestId, reasoningEffort),
      };
    }
    // The caller passes the incoming request signal, so a client that goes away
    // aborts this fetch as well. Those aborts are client-side cancellations and
    // must not be reported (or alerted on) as upstream failures.
    const clientDisconnected = signal?.aborted === true;
    // An aborted fetch rejects with the signal's abort reason. Next.js aborts the request signal
    // with its own `ResponseAborted` error, so the error name alone misses client aborts; the
    // reason does not, and a duration budget that fired first leaves its timeout as the reason.
    const abortedByClient = clientDisconnected && error === signal.reason;
    // Stays `undefined` when diagnostic enrichment below throws before classifying.
    let failureFamily: UpstreamFetchFailureFamily | undefined;
    try {
      const cause = error instanceof Error ? error.cause : undefined;
      const errorName = getErrorName(error);
      const errorMessage = reportedErrorMessage ?? getErrorMessage(error);
      const causeCode = getCauseCode(cause);
      const causeName = getCauseName(cause);
      const causeMessage = reportedErrorMessage === undefined ? getCauseMessage(cause) : undefined;
      failureFamily = abortedByClient
        ? 'abort'
        : classifyUpstreamFetchFailure({ errorName, causeCode, causeName });
      const reportedName = reportedErrorMessage === undefined ? errorName : 'Error';
      const failureMetadata = {
        providerId: provider.type,
        targetHost: getProviderTargetHost(apiUrl),
        ...(provider.secureProxy && {
          secureProxyHost: getProviderTargetHost(provider.secureProxy.url),
        }),
        path,
        failureFamily,
        errorName: reportedName,
        errorMessage,
        ...(vercelRequestId && { vercelRequestId }),
        ...(reportedErrorMessage === undefined && {
          ...(causeCode && { causeCode }),
          ...(causeName && { causeName }),
          ...(causeMessage && { causeMessage }),
        }),
      };

      if (!(failureFamily === 'abort' && clientDisconnected)) {
        errorExceptInTest('AI gateway upstream fetch failed', failureMetadata);
        captureException(createLoggedFetchFailure(reportedName, errorMessage), {
          level: 'error',
          tags: {
            source: 'ai-gateway-upstream-fetch',
            provider: provider.type,
            failure_family: failureFamily,
          },
          extra: failureMetadata,
        });
      }
    } catch {
      // Fetch failure must remain caller-visible even when diagnostic enrichment fails.
    }

    const causedByClientDisconnect =
      clientDisconnected && (failureFamily === 'abort' || failureFamily === undefined);

    return {
      type: 'error',
      response: causedByClientDisconnect
        ? clientDisconnectResponse(vercelRequestId)
        : upstreamFetchFailureResponse(
            failureFamily ?? 'unknown',
            vercelRequestId,
            reasoningEffort
          ),
      fetchFailure: { timedOut: failureFamily !== undefined && isTimeoutFailure(failureFamily) },
    };
  }
}

/**
 * Sends one request to `provider.apiUrl` + `path` with the provider's auth and attribution
 * headers, the URL policy, and a duration budget. A failed fetch becomes a classified error
 * response instead of a throw: 499 when the client went away, otherwise 503.
 */
export async function fetchUpstream({
  path,
  ...input
}: UpstreamFetchInput & {
  /** Such as `/embeddings`. */
  path: string;
}): Promise<UpstreamFetchResult> {
  return await sendUpstreamFetch({
    ...input,
    apiUrl: input.provider.apiUrl,
    path,
    resolveUrl: () => `${input.provider.apiUrl}${path}`,
  });
}

export async function upstreamRequest({
  request,
  search,
  method,
  extraHeaders,
  provider,
  signal,
  vercelRequestId,
  reasoningEffort,
  durationBudgetMs,
}: {
  request: GatewayRequest;
  search: string;
  method: string;
  extraHeaders: Record<string, string>;
  provider: Provider;
  signal?: AbortSignal;
  /** Incoming `x-vercel-id`, used to correlate failures with the platform logs. */
  vercelRequestId?: string | null;
  reasoningEffort: string | null;
  /** At most `UPSTREAM_DURATION_BUDGET_MS`; less when an earlier attempt of the invocation spent part of it. */
  durationBudgetMs: number;
}): Promise<UpstreamFetchResult> {
  const apiUrl = provider.apiUrlOverrides[request.kind] ?? provider.apiUrl;
  const path = provider.disableUrlSuffix ? '' : getChatApiPath(request);
  const query = getChatApiSearch(request, search);
  return await sendUpstreamFetch({
    provider,
    apiUrl,
    path,
    resolveUrl: () =>
      provider.disableUrlSuffix ? appendQueryString(apiUrl, query) : `${apiUrl}${path}${query}`,
    method,
    body: getChatApiBody(request),
    extraHeaders,
    signal,
    vercelRequestId,
    reasoningEffort,
    requestStreaming: isStreamingRequestBody(request.body),
    durationBudgetMs,
  });
}

/**
 * Origins whose generation endpoint `fetchGeneration` may call. The request
 * skips the upstream URL policy and carries the provider key, so it only goes
 * to these fixed hosts.
 */
const GENERATION_LOOKUP_ORIGINS: ReadonlySet<string> = new Set(
  [OPENROUTER.apiUrl, VERCEL_AI_GATEWAY.apiUrl].map(apiUrl => new URL(apiUrl).origin)
);

export async function fetchGeneration(messageId: string, provider: Provider) {
  if (!GENERATION_LOOKUP_ORIGINS.has(getProviderOrigin(provider.apiUrl))) {
    captureMessage('Skipped generation lookup for a provider outside the gateway origins', {
      level: 'warning',
      tags: { source: `${provider.type}_generation_fetch` },
      extra: { targetHost: getProviderTargetHost(provider.apiUrl) },
    });
    return;
  }
  // We have to delay, openrouter doesn't have the cost immediately
  await new Promise(res => setTimeout(res, 200));
  //ref: https://openrouter.ai/docs/api-reference/get-a-generation
  let response: Response;
  try {
    // A failed key read is reported like a failed lookup: the generation cost is not fetched.
    const authorization = await resolveProviderApiKey(provider.apiKey, 'bearer');
    response = await fetchWithBackoff(
      `${provider.apiUrl}/generation?id=${encodeURIComponent(messageId)}`,
      {
        method: 'GET',
        ...(provider.refuseRedirects && { redirect: 'error' }),
        headers: {
          Authorization: authorization,
          ...ATTRIBUTION_HEADERS,
        },
      },
      {
        baseDelayMs: 5_000,
        maxDelayMs: GENERATION_FETCH_MAX_DELAY_MS,
        // 404 is retried for OpenRouter eventual consistency; permanent client
        // errors (400, 401, 403, 405, 422, ...) cannot succeed on retry.
        retryResponse: r =>
          r.status === 404 || r.status === 408 || r.status === 429 || r.status >= 500,
        requestErrorMessage: 'Generation lookup request failed',
      }
    );
  } catch {
    captureException(new Error('Generation lookup request failed'), {
      level: 'info',
      tags: { source: `${provider.type}_generation_fetch` },
    });
    return;
  }

  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    warnExceptInTest('Timed out fetching openrouter generation', {
      source: `${provider.type}_generation_fetch`,
      status: response.status,
    });
    return;
  }

  try {
    return (await response.json()) as OpenRouterGeneration;
  } catch {
    throw new Error('Generation lookup returned invalid JSON');
  }
}
