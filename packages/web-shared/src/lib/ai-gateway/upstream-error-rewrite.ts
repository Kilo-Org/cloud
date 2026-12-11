import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import { NextResponse } from 'next/server';
import * as z from 'zod';
import { logExceptInTest, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { detectContextOverflow } from '@kilocode/web-shared/lib/ai-gateway/context-overflow';
import type { ResponseIdRewrite } from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.shared';
import type { ProviderType } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';
import type { UserByokProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { readBoundedErrorBody } from '@kilocode/web-shared/lib/ai-gateway/bounded-error-body';
import { RETRY_HEADERS } from '@kilocode/web-shared/lib/ai-gateway/upstream-response-headers';

const BYOK_MODEL_PERMISSION_DENIED_MESSAGE =
  '[BYOK] Your API key does not have permission to access this model. Please check your API key permissions.';

const OPENCODE_GO_BYOK_MODEL_PERMISSION_DENIED_MESSAGE =
  '[BYOK] Your API key does not have permission to access this model. Some OpenCode Go models require opting in to data collection or region-specific inference in OpenCode Go.';

// Vercel's explanation for a rejected key tells developers to set the
// AI_GATEWAY_API_KEY environment variable, which does not apply to a key saved
// in Kilo, so it is not appended.
const VERCEL_AI_GATEWAY_BYOK_KEY_REJECTED_MESSAGE =
  '[BYOK] Vercel AI Gateway rejected your API key. Check that the key is correct and has not been revoked.';

function isRejectedVercelAiGatewayKey(status: number, userByokProviderIds: UserByokProviderId[]) {
  return status === 401 && userByokProviderIds.includes('vercel-ai-gateway');
}

const byokErrorMessages: Record<number, string> = {
  401: '[BYOK] Your API key is invalid or has been revoked. Please check your API key configuration.',
  402: '[BYOK] Your API account has insufficient funds. Please check your billing details with your API provider.',
  403: BYOK_MODEL_PERMISSION_DENIED_MESSAGE,
  429: '[BYOK] Your API key has hit its rate limit. Please try again later or check your rate limit settings with your API provider.',
};

const byokUpstreamErrorSchema = z.object({
  error: z.object({ message: z.string() }).optional().catch(undefined),
  message: z.string().optional().catch(undefined),
});

async function readProviderMessage(response: Response): Promise<string | undefined> {
  const body = await readBoundedErrorBody(response.clone());
  const parsed = byokUpstreamErrorSchema.safeParse(body);
  if (!parsed.success) return undefined;
  const providerMessage = parsed.data.error?.message ?? parsed.data.message;
  return (
    providerMessage
      ?.replace(/\p{Cc}/gu, ' ')
      .trim()
      .slice(0, 300) || undefined
  );
}

function specificByokErrorMessage(
  status: number,
  userByokProviderIds: UserByokProviderId[]
): string | undefined {
  if (status === 403 && userByokProviderIds.includes('opencode-go')) {
    return OPENCODE_GO_BYOK_MODEL_PERMISSION_DENIED_MESSAGE;
  }
  if (isRejectedVercelAiGatewayKey(status, userByokProviderIds)) {
    return VERCEL_AI_GATEWAY_BYOK_KEY_REJECTED_MESSAGE;
  }
  return byokErrorMessages[status];
}

async function byokErrorMessage(
  response: Response,
  userByokProviderIds: UserByokProviderId[]
): Promise<string | undefined> {
  const specificMessage = specificByokErrorMessage(response.status, userByokProviderIds);
  if (!specificMessage && (response.status < 400 || response.status >= 500)) return undefined;
  if (isRejectedVercelAiGatewayKey(response.status, userByokProviderIds)) {
    return VERCEL_AI_GATEWAY_BYOK_KEY_REJECTED_MESSAGE;
  }

  // The provider's own explanation (for example an expired rather than revoked
  // key) is often more actionable than our status-based summary.
  const providerMessage = await readProviderMessage(response);
  if (specificMessage) {
    return providerMessage
      ? `${specificMessage} Provider message: ${providerMessage}`
      : specificMessage;
  }
  return providerMessage
    ? `[BYOK] ${providerMessage}`
    : '[BYOK] Your provider rejected the request. Check your provider account and settings.';
}

const ZAI_CODING_PROVIDER_ID = 'zai-coding';
const ZAI_CODING_CONCURRENCY_LIMIT_CODE = '1302';
// The pinned runtime retries a 429 only when its body matches one of its
// rate-limit phrases, so this message keeps the words "rate limiting".
const ZAI_CODING_CONCURRENCY_MESSAGE =
  '[BYOK] The Z.ai Coding Plan concurrency limit has been reached, so Z.ai is rate limiting this account. Wait for another request on the plan to finish before you retry.';
const ZAI_CODING_RETRY_FALLBACK_SECONDS_MIN = 8;
const ZAI_CODING_RETRY_FALLBACK_SECONDS_MAX = 12;

const zaiCodingErrorSchema = z.object({
  error: z
    .object({
      code: z.union([z.string(), z.number()]).optional(),
    })
    .optional()
    .catch(undefined),
});

/** Whether a client can read a wait from the upstream `Retry-After` or `Retry-After-Ms`. */
function hasUsableRetryHint(headers: Headers): boolean {
  const retryAfter = headers.get('retry-after')?.trim();
  if (retryAfter && (/^\d+$/.test(retryAfter) || !Number.isNaN(Date.parse(retryAfter)))) {
    return true;
  }
  const retryAfterMs = headers.get('retry-after-ms')?.trim();
  return !!retryAfterMs && /^\d+(\.\d+)?$/.test(retryAfterMs);
}

function zaiCodingFallbackRetryAfterSeconds(): number {
  return (
    ZAI_CODING_RETRY_FALLBACK_SECONDS_MIN +
    Math.floor(
      Math.random() *
        (ZAI_CODING_RETRY_FALLBACK_SECONDS_MAX - ZAI_CODING_RETRY_FALLBACK_SECONDS_MIN + 1)
    )
  );
}

/**
 * Z.ai's Coding Plan refuses a request that exceeds the plan's concurrency with
 * error code 1302. A slot frees when another request on the plan finishes, so a
 * longer wait recovers better than the runtime's short backoff, which keeps the
 * plan saturated. A usable upstream retry hint is forwarded by `makeErrorReadable`;
 * without one, a jittered fallback spaces the retries out.
 */
async function zaiCodingConcurrencyResponse(
  provider: ProviderType,
  response: Response,
  userByokProviderIds: UserByokProviderId[]
) {
  if (
    provider !== 'direct-byok' ||
    response.status !== 429 ||
    !userByokProviderIds.includes(ZAI_CODING_PROVIDER_ID)
  ) {
    return undefined;
  }
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  const parsed = zaiCodingErrorSchema.safeParse(body);
  if (!parsed.success) return undefined;
  const code = parsed.data.error?.code;
  if (code === undefined || String(code) !== ZAI_CODING_CONCURRENCY_LIMIT_CODE) return undefined;

  let headers: HeadersInit | undefined;
  if (hasUsableRetryHint(response.headers)) {
    logExceptInTest('[zaiCodingConcurrencyResponse] answering a coding-plan concurrency refusal', {
      status: response.status,
      retryAfter: response.headers.get('retry-after'),
      retryAfterMs: response.headers.get('retry-after-ms'),
    });
  } else {
    const retryAfterSeconds = zaiCodingFallbackRetryAfterSeconds();
    warnExceptInTest(
      '[zaiCodingConcurrencyResponse] no usable upstream retry hint, answering a fallback Retry-After',
      {
        status: response.status,
        retryAfterSeconds,
        upstreamRetryAfter: response.headers.get('retry-after'),
        upstreamRetryAfterMs: response.headers.get('retry-after-ms'),
      }
    );
    headers = { 'Retry-After': String(retryAfterSeconds) };
  }
  return NextResponse.json(
    {
      error: ZAI_CODING_CONCURRENCY_MESSAGE,
      error_type: ProxyErrorType.byok_error,
      message: ZAI_CODING_CONCURRENCY_MESSAGE,
    },
    { status: response.status, headers }
  );
}

function vertexByokModelNotFoundResponse(
  response: Response,
  userByokProviderIds: UserByokProviderId[] | null
) {
  if (
    userByokProviderIds === null ||
    !userByokProviderIds.includes('vertex') ||
    response.status !== 404
  ) {
    return undefined;
  }

  const error =
    '[BYOK] Google Vertex AI could not find the requested model. The model might not be enabled for your Google Cloud project or selected Vertex location.';
  warnExceptInTest(`Responding with ${response.status} ${error}`);
  return NextResponse.json(
    { error, error_type: ProxyErrorType.byok_error, message: error },
    { status: response.status }
  );
}

const KILO_CREDENTIAL_REJECTED =
  "The model provider rejected Kilo's credentials. Please try again later or choose a different model.";

const MODEL_CREDENTIAL_REJECTED =
  "This model's provider rejected its credentials. Please try again later or choose a different model.";

const NO_ALLOWED_PROVIDERS_MESSAGE_PREFIX =
  'No allowed providers are available for the selected model.';

const noAllowedProvidersErrorSchema = z.object({
  message: z.string().startsWith(NO_ALLOWED_PROVIDERS_MESSAGE_PREFIX),
  code: z.literal(404),
  metadata: z.object({
    available_providers: z.array(z.string()),
    requested_providers: z.array(z.string()),
  }),
});

const openRouterErrorResponseSchema = z.object({
  error: z.unknown().optional(),
  message: z.string().optional(),
  code: z.number().optional(),
  metadata: z.unknown().optional(),
});

async function providerNotAllowedResponse(provider: ProviderType, response: Response) {
  if (provider !== 'openrouter' || response.status !== 404) return undefined;

  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    return undefined;
  }

  const parsedBody = openRouterErrorResponseSchema.safeParse(body);
  if (!parsedBody.success) return undefined;

  const upstreamError =
    parsedBody.data.error === undefined ? parsedBody.data : parsedBody.data.error;
  if (!noAllowedProvidersErrorSchema.safeParse(upstreamError).success) return undefined;

  const error = 'No eligible provider can serve the selected model.';
  reportCompatHack('openrouter-no-allowed-providers-rewritten', {
    upstreamStatus: response.status,
    clientStatus: response.status,
  });
  return NextResponse.json(
    {
      error,
      error_type: ProxyErrorType.provider_not_allowed,
      message: `${error} Select another model or update the provider routing settings.`,
    },
    { status: response.status }
  );
}

type MakeErrorReadableParams = {
  provider: ProviderType;
  requestedModel: string;
  /** Null on the routes that do not send a chat request. */
  request: GatewayRequest | null;
  response: Response;
  userByokProviderIds: UserByokProviderId[] | null;
  /** Replaces the response id of an upstream error body the readable error passes through. */
  responseIds?: ResponseIdRewrite;
};

/**
 * Replaces an upstream error the caller could not act on with a readable one. The
 * replacement carries the provider's retry headers unless it names its own wait.
 */
export async function makeErrorReadable(params: MakeErrorReadableParams) {
  const readable = await rewriteUpstreamError(params);
  if (!readable || RETRY_HEADERS.some(name => readable.headers.has(name))) return readable;
  for (const name of RETRY_HEADERS) {
    const value = params.response.headers.get(name);
    if (value) readable.headers.set(name, value);
  }
  return readable;
}

async function rewriteUpstreamError({
  provider,
  requestedModel,
  request,
  response,
  userByokProviderIds,
  responseIds,
}: MakeErrorReadableParams) {
  if (response.status < 400) {
    return undefined;
  }

  const vertexByokResponse = vertexByokModelNotFoundResponse(response, userByokProviderIds);
  if (vertexByokResponse) return vertexByokResponse;

  const specificByokMessage =
    userByokProviderIds === null
      ? undefined
      : specificByokErrorMessage(response.status, userByokProviderIds);
  if (specificByokMessage === undefined) {
    const providerErrorResponse = await providerNotAllowedResponse(provider, response);
    if (providerErrorResponse) return providerErrorResponse;

    const overflowResponse = await detectContextOverflow({
      requestedModel,
      request,
      response,
      responseIds,
    });
    if (overflowResponse) return overflowResponse;
  }

  if (userByokProviderIds !== null) {
    const concurrencyResponse = await zaiCodingConcurrencyResponse(
      provider,
      response,
      userByokProviderIds
    );
    if (concurrencyResponse) return concurrencyResponse;

    const byokMessage = await byokErrorMessage(response, userByokProviderIds);
    if (byokMessage) {
      if (specificByokMessage !== undefined) {
        // Log only the fixed text so this line stays stable to search on;
        // captureProxyError already logs the upstream body.
        warnExceptInTest(`Responding with ${response.status} ${specificByokMessage}`);
      } else {
        reportCompatHack('byok-client-error-rewritten', {
          provider,
          byokProviders: userByokProviderIds,
          upstreamStatus: response.status,
          clientStatus: clientStatusForUpstreamStatus(response.status, 'caller'),
        });
      }
      return NextResponse.json(
        {
          error: byokMessage,
          error_type: ProxyErrorType.byok_error,
          message: byokMessage,
        },
        { status: clientStatusForUpstreamStatus(response.status, 'caller') }
      );
    }
  }

  return nonByokCredentialStatusResponse(provider, response);
}

/**
 * Kilo clients read 401 and 403 as a rejected Kilo credential and prompt the user to sign in
 * again; the Kilo extension also does so for a 400 that names a rejected API key, or for an
 * authentication error code in the body. So an upstream provider's 401 or 403 is never forwarded
 * as is. A credential the caller can fix (a BYOK key, a ChatGPT or Claude connection) answers 422.
 * A credential the caller cannot fix (Kilo's, a partner's, a custom LLM's, which only Kilo
 * staff configure) answers 502. A 403 is the provider refusing the request, for example
 * after moderation (422).
 */
function clientStatusForUpstreamStatus(status: number, payer: 'caller' | 'provider'): number {
  if (status === 401) return payer === 'caller' ? 422 : 502;
  if (status === 403) return 422;
  return status;
}

/** Who can fix a rejected credential on a route without a BYOK key, and what to tell them. */
const NON_BYOK_REJECTED_CREDENTIAL: Record<
  ProviderType,
  { payer: 'caller' | 'provider'; error: string }
> = {
  'openai-chatgpt': {
    payer: 'caller',
    error: 'OpenAI rejected your ChatGPT connection. Reconnect it, or choose a different model.',
  },
  'claude-billing': {
    payer: 'caller',
    error: 'Anthropic rejected your Claude connection. Reconnect it, or choose a different model.',
  },
  custom: { payer: 'provider', error: MODEL_CREDENTIAL_REJECTED },
  'direct-byok': {
    payer: 'caller',
    error: 'Your provider rejected your API key. Check your API key configuration.',
  },
  'custom-public': { payer: 'provider', error: MODEL_CREDENTIAL_REJECTED },
  partner: { payer: 'provider', error: MODEL_CREDENTIAL_REJECTED },
  openrouter: { payer: 'provider', error: KILO_CREDENTIAL_REJECTED },
  vercel: { payer: 'provider', error: KILO_CREDENTIAL_REJECTED },
  mistral: { payer: 'provider', error: KILO_CREDENTIAL_REJECTED },
  'dev-tools': { payer: 'provider', error: KILO_CREDENTIAL_REJECTED },
};

/**
 * An upstream 401 or 403 on a route without a BYOK key, answered under a status that does not ask
 * the client to sign in to Kilo. Only the provider's message is kept: its error codes, such as
 * `permission_error`, would read as an authentication failure too.
 */
async function nonByokCredentialStatusResponse(provider: ProviderType, response: Response) {
  if (response.status !== 401 && response.status !== 403) return undefined;
  const rejected = NON_BYOK_REJECTED_CREDENTIAL[provider];
  const status = clientStatusForUpstreamStatus(response.status, rejected.payer);
  warnExceptInTest(`Responding with ${status} for an upstream ${response.status} from ${provider}`);
  const providerMessage = await readProviderMessage(response);
  const error =
    response.status === 401 ? rejected.error : 'The model provider refused this request.';
  const message = providerMessage ? `${error} Provider message: ${providerMessage}` : error;
  return NextResponse.json(
    { error: message, error_type: ProxyErrorType.upstream_error, message },
    { status }
  );
}
