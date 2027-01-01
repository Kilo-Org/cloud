import type { KiloSdkAssistantError } from '@kilocode/session-ingest-contracts';
import { z } from 'zod';
import type {
  CloudAgentAssistantFailureReason,
  CloudAgentProviderOwnership,
} from '@kilocode/worker-utils/cloud-agent-failure';

export const NATIVE_CHATGPT_USAGE_LIMIT_TYPE = 'provider.chatgpt-limit';
/**
 * The native runtime's own tokens for an exhausted allowance. They are explicit
 * quota evidence from its `QuotaExceeded` branch: a `provider.rate-limit` 429
 * does not prove a quota. `provider.quota` is absent because it arrives as a
 * 402 and classifies as insufficient credits.
 */
const NATIVE_ACCOUNT_QUOTA_TYPES: ReadonlySet<string> = new Set([
  'provider.free-limit',
  'provider.budget-limit',
  'provider.model-budget-limit',
  'provider.go-limit',
]);

// Locally resolvable mirror of the canonical `@kilocode/app-shared/cloud-agent-error`
// assistant failure copy. The isolated wrapper build copies only `src/shared`
// and `wrapper` and does not depend on `@kilocode/app-shared`, so these runtime
// values cannot be imported from a workspace package. A parity test keeps them
// equal to the canonical contract, and adding an assistant failure reason
// forces its copy into this map.
const ASSISTANT_FAILURE_MESSAGES = {
  insufficient_credits: 'Assistant request failed: insufficient credits',
  rate_limited: 'Assistant request was rate limited',
  model_unavailable: 'Assistant request failed: model not found',
  provider_authentication: 'Assistant request was not authorized',
  provider_unavailable: 'Assistant service is unavailable',
  provider_disconnect: 'Assistant provider connection was lost',
  gateway_unavailable: 'Assistant gateway was temporarily unavailable',
  timeout: 'Assistant request timed out',
  invalid_request: 'Assistant request was invalid',
  context_limit: 'The model context limit was exceeded',
  output_limit: 'The model output limit was reached',
  content_filter: 'The model provider blocked the response under its content policy',
  structured_output: 'The model response did not match the required format',
  model_catalog_unavailable: 'The Kilo model catalog could not be loaded',
  chatgpt_usage_limit: 'The ChatGPT usage limit was reached; check usage in ChatGPT settings',
  account_quota_exceeded: 'The usage limit for this account is reached. Try again later',
  organization_unavailable: 'The organization for this session is not available to this account',
  variant_unsupported: 'The selected model does not support the selected variant',
  unknown: 'Assistant request failed',
} as const satisfies Record<CloudAgentAssistantFailureReason, string>;
const BYOK_INVALID_REQUEST_MESSAGE =
  'Your provider rejected the request. Check your provider account and settings.';
const ASSISTANT_INTERRUPT_MESSAGE = 'The message was interrupted by the user';
const ASSISTANT_FAILURE_REASONS = Object.keys(
  ASSISTANT_FAILURE_MESSAGES
) as CloudAgentAssistantFailureReason[];

export function assistantFailureMessage(
  reason: CloudAgentAssistantFailureReason,
  providerOwnership?: CloudAgentProviderOwnership
): string {
  return reason === 'invalid_request' && providerOwnership === 'byok'
    ? BYOK_INVALID_REQUEST_MESSAGE
    : ASSISTANT_FAILURE_MESSAGES[reason];
}

/**
 * The single owner of the assistant-reason-to-terminal-code rule shared by the
 * safe-failure projection and the control-plane run classifier.
 */
export function assistantTerminalCode(
  reason: CloudAgentAssistantFailureReason
): 'payment_required' | 'model_missing' | undefined {
  return reason === 'insufficient_credits'
    ? 'payment_required'
    : reason === 'model_unavailable'
      ? 'model_missing'
      : undefined;
}

/**
 * Resolves assistant-failure ownership: a `[BYOK]` marker is preserved, an
 * admitted run fills `managed` from its admitted model, and otherwise the
 * supplied ownership is returned unchanged. Mirrors the legacy terminalization
 * rule exactly.
 */
export function resolveAssistantProviderOwnership(
  providerOwnership: CloudAgentProviderOwnership | undefined,
  assistantFailureReason: CloudAgentAssistantFailureReason | undefined,
  admittedModel: string | undefined
): CloudAgentProviderOwnership | undefined {
  if (providerOwnership === 'byok' || assistantFailureReason === undefined)
    return providerOwnership;
  return admittedModel === undefined ? providerOwnership : 'managed';
}

export type AssistantFailureClassification = {
  reason: CloudAgentAssistantFailureReason;
  safeMessage: string;
  providerOwnership: CloudAgentProviderOwnership;
  terminalCode?: 'payment_required' | 'model_missing';
};

export function projectSafeAssistantError(source: unknown): string | undefined {
  if (source === undefined || source === null) return undefined;
  const failure = classifyAssistantFailure(source);
  const message = isAssistantInterrupt(source) ? ASSISTANT_INTERRUPT_MESSAGE : failure.safeMessage;
  return failure.providerOwnership === 'byok' ? `[BYOK] ${message}` : message;
}

const EXECUTION_STOPPED_MESSAGES = {
  agent_unresponsive:
    'Execution stopped because Kilo was not responding and was restarted. You can continue in this chat.',
  agent_restarted: 'Execution stopped because the agent restarted. You can continue in this chat.',
  no_progress: 'Execution stopped because it made no progress. You can continue in this chat.',
  execution_limit:
    'Execution stopped because it reached its time limit. You can continue in this chat.',
} as const;

export function executionStoppedMessage(
  reason: keyof typeof EXECUTION_STOPPED_MESSAGES,
  safeRetryMessage?: string
): string {
  return safeRetryMessage === undefined
    ? EXECUTION_STOPPED_MESSAGES[reason]
    : `Execution stopped while the model request kept retrying: ${safeRetryMessage}. You can continue in this chat.`;
}

const EXECUTION_RETRY_MESSAGES: ReadonlySet<string> = new Set(
  [...Object.values(ASSISTANT_FAILURE_MESSAGES), BYOK_INVALID_REQUEST_MESSAGE].map(message =>
    executionStoppedMessage('no_progress', message)
  )
);

export function projectSafeSessionError(source: unknown, reason: unknown): string {
  const safeError = projectSafeAssistantError(source) ?? classifyAssistantFailureMessage(source);
  if (
    typeof source === 'string' &&
    (reason === 'agent_unresponsive' ||
      reason === 'agent_restarted' ||
      reason === 'no_progress' ||
      reason === 'execution_limit') &&
    (source === executionStoppedMessage(reason) ||
      ((reason === 'no_progress' || reason === 'execution_limit') &&
        EXECUTION_RETRY_MESSAGES.has(source)))
  ) {
    return source;
  }
  return safeError;
}

export function isAssistantInterrupt(source: unknown): boolean {
  if (typeof source === 'object' && source !== null && 'name' in source) {
    if (source.name === 'MessageAbortedError') return true;
  }
  return /messageabortederror|user[_ -]?interrupt|interrupted by the user/.test(
    assistantFailureText(source).toLocaleLowerCase()
  );
}

export function missingAgentSlug(source: unknown): string | undefined {
  const message = assistantFailureText(source).replace(/^\[BYOK\] /, '');
  return (
    // Kilo v1 ends the sentence with a period and may list available agents;
    // Kilo v2's execution failure carries the bare sentence without one.
    /^Agent not found: "([a-z][a-z0-9-]{0,49})"(?:\.|$)/.exec(message)?.[1] ??
    /^Agent "([a-z][a-z0-9-]{0,49})" was not found in the repository or profile$/.exec(message)?.[1]
  );
}

// Both the native error and the wrapper's safe message can pass through classification.
// Rebuild from a closed set of causes. Never forward a runtime or stored error verbatim.
export function catalogLoadMessage(source: string | null): string | undefined {
  if (!source) return undefined;
  const text = source.toLowerCase().replace(/^\[byok\] /, '');
  const prefix = ASSISTANT_FAILURE_MESSAGES.model_catalog_unavailable;
  const native =
    /^(?:sessionrunnermodel\.(?:modelunavailableerror|modelnotselectederror): )?failed to load the kilo model catalog \((network|schema|http(?: \d{3})?)\)\. check your connection and credentials\.\s*$/.exec(
      text
    );
  const safe = text.startsWith(prefix.toLowerCase())
    ? /^ \((network error|unreadable response|http error|http \d{3})\)$/.exec(
        text.slice(prefix.length)
      )
    : undefined;
  const detail = native?.[1] ?? safe?.[1];
  if (!detail) return undefined;
  if (detail === 'network' || detail === 'network error') return `${prefix} (network error)`;
  if (detail === 'schema' || detail === 'unreadable response')
    return `${prefix} (unreadable response)`;
  if (detail === 'http' || detail === 'http error') return `${prefix} (HTTP error)`;
  if (detail.startsWith('http ')) return `${prefix} (${detail.toUpperCase()})`;
  return undefined;
}

export function classifyAssistantFailure(
  source: unknown,
  defaultProviderOwnership: CloudAgentProviderOwnership = 'unknown'
): AssistantFailureClassification {
  const message = assistantFailureText(source).toLocaleLowerCase();
  const gatewayBody = readGatewayErrorBody(source);
  const gatewayErrorType = gatewayBody?.errorType;
  const providerOwnership =
    /\[byok\]/i.test(message) || gatewayErrorType === 'byok_error'
      ? 'byok'
      : defaultProviderOwnership;
  const missingAgent = missingAgentSlug(source);
  if (missingAgent !== undefined) {
    return {
      reason: 'invalid_request',
      safeMessage: `Agent "${missingAgent}" was not found in the repository or profile`,
      providerOwnership,
    };
  }
  const isNativeChatGptUsageLimit =
    typeof source === 'object' &&
    source !== null &&
    'type' in source &&
    source.type === NATIVE_CHATGPT_USAGE_LIMIT_TYPE;
  const catalogMessage = catalogLoadMessage(message);
  const messageReason = classifyAssistantFailureText(message, catalogMessage);
  const specificMessageReason =
    messageReason !== 'unknown' &&
    messageReason !== 'invalid_request' &&
    messageReason !== 'provider_unavailable';
  // `data.message` on a gateway APIError is built from the gateway's own
  // response body, so its wording can accidentally match a provider-reason
  // pattern (an `upstream_disconnect` body says "gateway timeout"). The
  // structured `error_type` is the origin tag and is read before that text.
  // Explicit quota evidence is checked first so a generic 429 status cannot
  // overwrite it.
  const reason =
    (hasExplicitAccountQuota(source, gatewayBody) ? 'account_quota_exceeded' : undefined) ??
    classifyGatewayOrigin(gatewayErrorType) ??
    (isNativeChatGptUsageLimit ? 'chatgpt_usage_limit' : undefined) ??
    (specificMessageReason ? messageReason : undefined) ??
    classifySdkErrorName(source) ??
    (gatewayErrorType === 'byok_error' ? classifySdkStatus(source) : undefined) ??
    (messageReason !== 'unknown' ? messageReason : classifySdkStatus(source)) ??
    'unknown';
  const terminalCode = assistantTerminalCode(reason);

  return {
    reason,
    safeMessage:
      reason === 'model_catalog_unavailable' && catalogMessage
        ? catalogMessage
        : assistantFailureMessage(reason, providerOwnership),
    providerOwnership,
    ...(terminalCode === undefined ? {} : { terminalCode }),
  };
}

function classifySdkErrorName(source: unknown): CloudAgentAssistantFailureReason | undefined {
  if (typeof source !== 'object' || source === null || !('name' in source)) return undefined;
  switch (source.name) {
    case 'ProviderAuthError':
      return 'provider_authentication';
    case 'ContextOverflowError':
      return 'context_limit';
    case 'MessageOutputLengthError':
      return 'output_limit';
    case 'ContentFilterError':
      return 'content_filter';
    case 'StructuredOutputError':
      return 'structured_output';
    // A malformed provider stream. The AI SDK raises it while decoding the
    // response, so the cause is the model-serving path, not the request.
    case 'AI_InvalidResponseDataError':
      return 'provider_unavailable';
    default:
      return undefined;
  }
}

const MAX_RESPONSE_BODY_LENGTH = 64 * 1024;

const httpStatusSchema = z.number().int().min(100).max(599);

/**
 * The AI SDK's `APIError` often carries no `statusCode`, only the raw provider
 * `responseBody`. Providers emit loosely-typed bodies, so each field is parsed
 * independently: an unexpected type on one field must not discard a valid
 * `error_type` on another. `.catch(() => undefined)` makes a missing or
 * malformed field read as absent rather than failing the whole body.
 */
const asOptional = <T extends z.ZodType>(schema: T) => schema.optional().catch(() => undefined);

const optionalString = asOptional(z.string());
const optionalHttpStatus = asOptional(httpStatusSchema);

const providerErrorBodySchema = z.object({
  error_type: optionalString,
  metadata: asOptional(z.object({ error_type: optionalString })),
  status: optionalHttpStatus,
  statusCode: optionalHttpStatus,
  code: optionalHttpStatus,
  name: optionalString,
  // The provider timeout envelope nests its cause: the root tag is `error` and
  // the inner object carries `type` "timeout" with `code` 504 (numeric or
  // string). Each field is parsed independently so a wrong or missing sibling
  // cannot make a partial shape look like a timeout.
  type: asOptional(z.literal('error')),
  error: asOptional(
    z.object({
      type: asOptional(z.literal('timeout')),
      code: asOptional(z.union([z.literal(504), z.literal('504')])),
    })
  ),
});

type ProviderErrorBody = z.infer<typeof providerErrorBodySchema>;

function parseResponseBody(value: unknown): ProviderErrorBody | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_RESPONSE_BODY_LENGTH) {
    return undefined;
  }
  try {
    const parsed = providerErrorBodySchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function classifyHttpStatus(status: number): CloudAgentAssistantFailureReason | undefined {
  if (status === 402) return 'insufficient_credits';
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'provider_authentication';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500) return 'provider_unavailable';
  if (status >= 400) return 'invalid_request';
  return undefined;
}

/**
 * Bounded `error_type` tokens emitted by the gateway and upstream providers.
 * An unrecognized token is ignored rather than guessed. A Map (not an object)
 * because the key is caller-supplied text and an object lookup for
 * `constructor` would resolve an inherited member.
 */
const ASSISTANT_ERROR_TYPE_REASONS = new Map<string, CloudAgentAssistantFailureReason>([
  ['provider_unavailable', 'provider_unavailable'],
  ['upstream_error', 'provider_unavailable'],
  ['upstream_disconnect', 'provider_unavailable'],
  ['temporarily_unavailable', 'provider_unavailable'],
  ['rate_limit_exceeded', 'rate_limited'],
  ['insufficient_credits', 'insufficient_credits'],
  ['context_length_exceeded', 'context_limit'],
  ['model_not_found', 'model_unavailable'],
  ['unavailable_model', 'model_unavailable'],
  ['authentication_required', 'provider_authentication'],
  ['invalid_request', 'invalid_request'],
]);

function classifyErrorType(value: unknown): CloudAgentAssistantFailureReason | undefined {
  return typeof value === 'string'
    ? ASSISTANT_ERROR_TYPE_REASONS.get(value.toLocaleLowerCase())
    : undefined;
}

function classifySdkStatus(source: unknown): CloudAgentAssistantFailureReason | undefined {
  if (
    typeof source !== 'object' ||
    source === null ||
    !('name' in source) ||
    source.name !== 'APIError' ||
    !('data' in source) ||
    typeof source.data !== 'object' ||
    source.data === null
  ) {
    return undefined;
  }
  const data = source.data as Record<string, unknown>;

  const directStatus = httpStatusSchema.safeParse(data.statusCode);
  if (directStatus.success) {
    // A direct 499 is unresolved by the status alone. The gateway can tag the
    // bounded body with its recognized `upstream_error` origin, which names a
    // model-serving failure that the generic 4xx `invalid_request` mapping
    // would misattribute. Only this exact token bypasses the status mapping;
    // every other status and every unrecognized body keeps the status result.
    if (
      directStatus.data === 499 &&
      parseResponseBody(data.responseBody)?.error_type?.toLocaleLowerCase() === 'upstream_error'
    ) {
      return 'provider_unavailable';
    }
    const reason = classifyHttpStatus(directStatus.data);
    if (reason !== undefined) return reason;
    // A well-formed but unmapped status (100–399) is authoritative: do not
    // fall through to a body-derived cause.
    return undefined;
  }

  const responseBody = parseResponseBody(data.responseBody);
  if (responseBody === undefined) return undefined;

  const errorType =
    classifyErrorType(responseBody.error_type) ??
    classifyErrorType(responseBody.metadata?.error_type);
  if (errorType !== undefined) return errorType;

  const bodyStatus = responseBody.status ?? responseBody.statusCode ?? responseBody.code;
  if (bodyStatus !== undefined) {
    const reason = classifyHttpStatus(bodyStatus);
    if (reason !== undefined) return reason;
  }

  const namedReason = classifySdkErrorName({ name: responseBody.name });
  if (namedReason !== undefined) return namedReason;

  // Last fallback: the provider's nested timeout envelope. The schema already
  // validates each value, so a defined nested code is 504 or '504'.
  if (
    responseBody.type === 'error' &&
    responseBody.error?.type === 'timeout' &&
    responseBody.error.code !== undefined
  ) {
    return classifyHttpStatus(504);
  }

  return undefined;
}

/**
 * The Kilo gateway tags its own non-2xx responses with a bounded `error_type`
 * in the JSON body. That is the only place a gateway-shaped 5xx keeps its
 * origin, and it is what separates an upstream provider failure from the
 * gateway's own `temporarily_unavailable`, which the status code alone cannot.
 *
 * The body is provider-influenced on the passthrough path, so it is read only to
 * select a reason from a fixed set and is never retained or copied into a
 * message. The frame sanitizer bounds the body elsewhere; the read is bounded
 * again here so a large body is never parsed. The value stays equal to the
 * shared conversation contract's response-body bound.
 */
const BOUNDED_ERROR_BODY_MAX_LENGTH = 4096;

/**
 * Bounded provider `code`/`type` values that name an exhausted quota rather
 * than a transient per-minute rate limit. The value is accepted only from these
 * exact fields: a provider that only returns an HTTP 429 stays unattributed.
 */
const PROVIDER_QUOTA_CODES: ReadonlySet<string> = new Set(['insufficient_quota']);

/**
 * The gateway's own allowance refusal is a 429 with this `error_type`. Because
 * passthrough bodies keep upstream fields verbatim, the `account_quota` marker
 * is accepted only in that exact shape.
 */
const GATEWAY_ACCOUNT_QUOTA_ERROR_TYPE = 'rate_limit_exceeded';
const GATEWAY_ACCOUNT_QUOTA_STATUS = 429;

type BoundedErrorBodyEvidence = {
  errorType: string | undefined;
  /** The gateway's allowance marker, accepted only in the shape it emits. */
  accountQuota: boolean;
  /** An explicit provider quota code, independent of the marker shape. */
  providerQuota: boolean;
};

function hasProviderQuotaCode(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    (typeof record.code === 'string' && PROVIDER_QUOTA_CODES.has(record.code)) ||
    (typeof record.type === 'string' && PROVIDER_QUOTA_CODES.has(record.type))
  );
}

function bodyHttpStatus(record: Record<string, unknown>): number | undefined {
  for (const value of [record.status, record.statusCode, record.code])
    if (typeof value === 'number' && Number.isInteger(value)) return value;
  return undefined;
}

/** Parse a bounded error body for the fixed evidence fields. */
function parseBoundedErrorBody(
  body: string,
  status?: number
): BoundedErrorBodyEvidence | undefined {
  if (body.length === 0 || body.length > BOUNDED_ERROR_BODY_MAX_LENGTH) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  const errorType = typeof record.error_type === 'string' ? record.error_type : undefined;
  const knownStatus = status ?? bodyHttpStatus(record);
  return {
    errorType,
    // The gateway's own allowance marker, accepted only when the same body has
    // the emitted rate-limit shape and no known non-429 status.
    accountQuota:
      record.account_quota === true &&
      errorType === GATEWAY_ACCOUNT_QUOTA_ERROR_TYPE &&
      (knownStatus === undefined || knownStatus === GATEWAY_ACCOUNT_QUOTA_STATUS),
    providerQuota: hasProviderQuotaCode(record) || hasProviderQuotaCode(record.error),
  };
}

/**
 * True when an HTTP error body carries a confirmed account quota: the gateway's
 * allowance marker in its emitted shape, or an explicit provider quota code.
 * Used by the native error adapter, which sees the runtime's `response.body`
 * but not the typed failure.
 */
export function hasAccountQuotaBodyEvidence(body: string | undefined, status?: number): boolean {
  if (body === undefined) return false;
  const evidence = parseBoundedErrorBody(body, status);
  return evidence !== undefined && (evidence.accountQuota || evidence.providerQuota);
}

/**
 * True when a bounded error body carries the gateway's fixed BYOK refusal tag.
 * The native error adapter translates `response.body` into the v1 `responseBody`
 * for this one tag only, so a translated error keeps BYOK ownership without
 * carrying a body that could name another gateway origin.
 */
export function hasGatewayByokTag(body: string | undefined): boolean {
  return body !== undefined && parseBoundedErrorBody(body)?.errorType === 'byok_error';
}

function classifyGatewayOrigin(
  errorType: string | undefined
): CloudAgentAssistantFailureReason | undefined {
  switch (errorType) {
    case 'upstream_disconnect':
      return 'provider_disconnect';
    case 'temporarily_unavailable':
      return 'gateway_unavailable';
    default:
      return undefined;
  }
}

function readGatewayErrorBody(source: unknown): BoundedErrorBodyEvidence | undefined {
  if (typeof source !== 'object' || source === null || !('data' in source)) return undefined;
  const data = source.data;
  if (typeof data !== 'object' || data === null || !('responseBody' in data)) return undefined;
  const body = data.responseBody;
  if (typeof body !== 'string') return undefined;
  const status =
    'statusCode' in data && typeof data.statusCode === 'number' && Number.isInteger(data.statusCode)
      ? data.statusCode
      : undefined;
  return parseBoundedErrorBody(body, status);
}

/**
 * Three bounded signals confirm a quota: the gateway's allowance marker or an
 * explicit provider quota code in the error body, and the native runtime's
 * quota tokens. Everything else, including an HTTP 429 from a provider, stays
 * unattributed.
 */
function hasExplicitAccountQuota(
  source: unknown,
  body: BoundedErrorBodyEvidence | undefined
): boolean {
  if (
    typeof source === 'object' &&
    source !== null &&
    'type' in source &&
    typeof source.type === 'string' &&
    NATIVE_ACCOUNT_QUOTA_TYPES.has(source.type)
  ) {
    return true;
  }
  return body?.accountQuota === true || body?.providerQuota === true;
}

function classifyAssistantFailureText(
  message: string,
  catalogMessage: string | undefined
): CloudAgentAssistantFailureReason {
  const canonicalMessage = message.replace(/^\[byok\] /, '');
  if (canonicalMessage === BYOK_INVALID_REQUEST_MESSAGE.toLocaleLowerCase()) {
    return 'invalid_request';
  }
  const canonicalReason = ASSISTANT_FAILURE_REASONS.find(
    reason => ASSISTANT_FAILURE_MESSAGES[reason].toLocaleLowerCase() === canonicalMessage
  );
  if (canonicalReason !== undefined) return canonicalReason;
  // Kilo v2 reports each team catalog failure kind with a fixed text that holds
  // no identifiers. `organization_missing` means the account profile does not
  // list the organization that admission accepted for the session, so a fresh
  // session fails the same way. `unauthenticated`, `scope_conflict` and
  // `personal_unavailable` mean the runtime credential or team scope is wrong.
  // The platform owns all four kinds.
  if (
    /^(?:sessionrunnermodel\.modelunavailableerror: )?the selected kilo team is no longer available\./.test(
      canonicalMessage
    )
  ) {
    return 'organization_unavailable';
  }
  if (
    /^(?:sessionrunnermodel\.modelunavailableerror: )?(?:not signed in to kilo gateway\. sign in to load the team model catalog|the selected kilo team conflicts with the team of the kilo token|this kilo account has no personal account\. select a team to load its model catalog)\./.test(
      canonicalMessage
    )
  ) {
    return 'model_catalog_unavailable';
  }
  if (
    /^(?:sessionrunnermodel\.modelunavailableerror: )?model unavailable:/.test(canonicalMessage)
  ) {
    return 'model_unavailable';
  }
  if (
    /^(?:sessionrunnermodel\.variantunavailableerror: )?variant unavailable for /.test(
      canonicalMessage
    )
  ) {
    return 'variant_unsupported';
  }
  // The ChatGPT subscription route reports the plan limit, the subscription
  // sharing limit and the workspace admin limit with these texts. Each limit
  // belongs to the user's ChatGPT account, so a fresh session reaches it again.
  // They are checked before the generic rate-limit and credit patterns.
  if (
    /\b(?:subscription sharing usage limit|chatgpt usage limit reached|usage limit your chatgpt workspace admin set)\b/.test(
      message
    )
  ) {
    return 'chatgpt_usage_limit';
  }
  if (/\b(payment required|insufficient (?:credits?|balance|funds))\b/.test(message)) {
    return 'insufficient_credits';
  }
  if (/\b(model (?:was )?not found|unknown model|invalid model)\b/.test(message)) {
    return 'model_unavailable';
  }
  if (/\btool calls (?:cutoff|cut off) by max_tokens\b/.test(message)) {
    return 'output_limit';
  }
  // A provider rejects an over-long request with a 4xx that would otherwise
  // fall through to the APIError status mapping and be reported as an invalid
  // request. Match the wording providers use (Kilo/Nex AGI "exceeds this
  // model's context length", OpenAI "maximum context length", Anthropic
  // "prompt is too long") plus the provider_code token, so the transcript
  // names the real cause instead of "Assistant request was invalid". Every
  // branch requires an over-limit qualifier: a field-name validation error like
  // "Invalid value for 'context_length'" or a payload-size 413 ("Request Entity
  // Too Large") must stay an invalid request, not claim the context window.
  if (
    /\bcontext[_ ]?(?:length|window|limit|size)[_ ]?(?:exceeds?|exceeded|overflow(?:ed)?|too (?:long|large)|max(?:imum)?)\b/.test(
      message
    ) ||
    /\b(?:exceeds?|exceeded|overflow(?:ed)?|max(?:imum)?)\b[^.]{0,40}\bcontext\b/.test(message) ||
    /\b(?:prompt|request|input|messages?)\b[^.]{0,40}\btoo long\b/.test(message)
  ) {
    return 'context_limit';
  }
  if (
    /\b(rate limit|rate_limit|usage[_ -]?limit[_ -]?exceeded|too many requests|429)\b/.test(message)
  ) {
    return 'rate_limited';
  }
  // "too many tokens" on its own is ambiguous: a provider uses it both for an
  // over-long request and for a per-minute rate limit ("Rate limit reached: too
  // many tokens per minute"). An explicit rate-limit wording is the stronger
  // signal and is checked first, so the unqualified pattern is only consulted
  // here, after it.
  if (/\btoo many tokens\b/.test(message)) return 'context_limit';
  if (
    /\b(timed? out|timeout|deadline exceeded)\b/.test(message) ||
    /\breached the gateway's \d+-second duration limit and was stopped before it finished\b/.test(
      message
    )
  ) {
    return 'timeout';
  }
  if (/\b(unauthorized|forbidden|authorization|authentication|401|403)\b/.test(message)) {
    return 'provider_authentication';
  }
  if (/\b(invalid request|bad request|malformed request|400)\b/.test(message)) {
    return 'invalid_request';
  }
  if (/\b(service unavailable|temporarily unavailable|overloaded|502|503|504)\b/.test(message)) {
    return 'provider_unavailable';
  }
  // The v2 runtime reports a model stream frame it could not decode with one
  // sentence: `Invalid <route> stream event`. It is the v2 equivalent of the
  // v1 `AI_InvalidResponseDataError` name rule above: the runtime failed to
  // decode the model response, so the cause is the model-serving path, not the
  // request. The runtime's error-class name may prefix the sentence. The whole
  // sentence is matched, not a fragment, so a message that merely quotes it
  // keeps its own cause.
  if (
    /^(?:(?:ai|llm)\.error\.invalidprovideroutput: )?invalid [a-z0-9][a-z0-9._/-]{0,99} stream event\s*$/.test(
      canonicalMessage
    )
  ) {
    return 'provider_unavailable';
  }
  // Preserve the more specific authentication, rate limit and provider rules above.
  if (catalogMessage) return 'model_catalog_unavailable';
  return 'unknown';
}

export function classifyAssistantFailureMessage(source: unknown): string {
  if (isAssistantInterrupt(source)) return ASSISTANT_INTERRUPT_MESSAGE;
  return classifyAssistantFailure(source).safeMessage;
}

function assistantFailureText(source: unknown): string {
  return recognizedAssistantErrorMessage(source) ?? '';
}

function recognizedAssistantErrorMessage(source: unknown): string | undefined {
  if (typeof source === 'string') return source;
  if (typeof source !== 'object' || source === null) return undefined;
  if ('data' in source && typeof source.data === 'object' && source.data !== null) {
    if ('message' in source.data && typeof source.data.message === 'string') {
      return source.data.message;
    }
  }
  if ('message' in source && typeof source.message === 'string') return source.message;
  return undefined;
}

export function assistantErrorDetail(source: unknown): string | undefined {
  if (source === undefined || source === null) return undefined;
  return recognizedAssistantErrorMessage(source) ?? 'Assistant message failed';
}

const NO_ACTIONABLE_OUTPUT_FRAGMENT = /no actionable output/i;
const OUTPUT_LIMIT_FRAGMENT = /(?:output|token) limit/i;

/** Matches the "no actionable output" half of the output-limit notice. */
export function assistantTextReportsNoActionableOutput(text: string): boolean {
  return NO_ACTIONABLE_OUTPUT_FRAGMENT.test(text);
}

/** Matches the "output/token limit" half of the output-limit notice. */
export function assistantTextReportsOutputLimit(text: string): boolean {
  return OUTPUT_LIMIT_FRAGMENT.test(text);
}

/**
 * The CLI ends a turn whose model hit its output limit mid-reasoning with a
 * plain assistant text notice instead of a terminal error. Matched as two
 * independent fragments so small copy drift in either half still detects, while
 * a review that merely discusses output limits cannot false-positive without
 * the "no actionable output" half. Shared by the wrapper lifecycle and the
 * wrapper supervisor so the rule has one owner.
 *
 * Both fragments contain only literal spaces, so testing each part and OR-ing
 * the flags is equivalent to testing their newline-joined text. Callers that
 * observe parts incrementally can use the per-text helpers directly.
 */
export function assistantReportsNoActionableOutput(parts: readonly unknown[]): boolean {
  const texts: string[] = [];
  for (const part of parts) {
    if (typeof part !== 'object' || part === null || !('text' in part)) continue;
    const type = (part as { type?: unknown }).type;
    if (type !== undefined && type !== 'text') continue;
    const text = part.text;
    if (typeof text === 'string') texts.push(text);
  }
  const text = texts.join('\n');
  return NO_ACTIONABLE_OUTPUT_FRAGMENT.test(text) && OUTPUT_LIMIT_FRAGMENT.test(text);
}

export function projectSafeSdkAssistantError(source: unknown): KiloSdkAssistantError | undefined {
  const message = projectSafeAssistantError(source);
  if (message === undefined) return undefined;
  if (isAssistantInterrupt(source)) return { name: 'MessageAbortedError', data: { message } };
  if (typeof source === 'object' && source !== null && !Array.isArray(source) && 'name' in source) {
    const data =
      'data' in source &&
      typeof source.data === 'object' &&
      source.data !== null &&
      !Array.isArray(source.data)
        ? source.data
        : {};
    switch (source.name) {
      case 'ProviderAuthError':
        return { name: source.name, data: { providerID: 'unknown', message } };
      case 'MessageOutputLengthError':
      case 'ContextOverflowError':
      case 'ContentFilterError':
        return { name: source.name, data: { message } };
      case 'APIError': {
        if (!('isRetryable' in data) || typeof data.isRetryable !== 'boolean') break;
        const statusCode = 'statusCode' in data ? data.statusCode : undefined;
        return {
          name: source.name,
          data: {
            message,
            isRetryable: data.isRetryable,
            ...(typeof statusCode === 'number' &&
            Number.isInteger(statusCode) &&
            statusCode >= 100 &&
            statusCode <= 599
              ? { statusCode }
              : {}),
          },
        };
      }
      case 'StructuredOutputError':
        if (
          'retries' in data &&
          typeof data.retries === 'number' &&
          Number.isSafeInteger(data.retries) &&
          data.retries >= 0
        ) {
          return { name: source.name, data: { message, retries: data.retries } };
        }
    }
  }
  return { name: 'UnknownError', data: { message } };
}
