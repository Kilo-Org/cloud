import { captureException, captureMessage, startInactiveSpan } from '@sentry/nextjs';
import type { Span } from '@sentry/nextjs';
import { createParser, type EventSourceMessage } from 'eventsource-parser';
import { z } from 'zod';
import { sentryRootSpan } from '@kilocode/web-shared/lib/getRootSpan';
import { toMicrodollars } from '@kilocode/web-shared/lib/microdollars';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { OPENROUTER_BYOK_COST_MULTIPLIER } from '@kilocode/web-shared/lib/ai-gateway/processUsage.constants';
import { isErrorFinishReason } from '@kilocode/web-shared/lib/ai-gateway/finishReason';
import { isUpstreamAccountError } from '@kilocode/web-shared/lib/ai-gateway/upstream-error-codes';
import type { ProviderType } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import type {
  JustTheCostsUsageStats,
  MicrodollarUsageContext,
  MicrodollarUsageStats,
  NotYetCostedUsageStats,
  VercelProviderAttempt,
  VercelProviderMetaData,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';

export const MAX_RESPONSE_CONTENT_CHARS = 64 * 1024;

/**
 * The most of one upstream answer the gateway holds in memory at once: a whole non-streamed body,
 * or one SSE event. It is far above any real completion or embeddings batch and only stops a
 * broken or hostile upstream from exhausting the function; it is not a logging limit.
 */
export const MAX_BUFFERED_UPSTREAM_BYTES = 128 * 1024 * 1024;

export class UpstreamResponseTooLargeError extends Error {
  constructor() {
    super(`The upstream sent more than ${MAX_BUFFERED_UPSTREAM_BYTES} bytes at once`);
    this.name = 'UpstreamResponseTooLargeError';
  }
}

/** Limit only the diagnostic text sample. Keep parsing subsequent events for usage. */
export function appendResponseContent(current: string, addition: string): string {
  if (addition === '' || current.length >= MAX_RESPONSE_CONTENT_CHARS) return current;
  const remaining = MAX_RESPONSE_CONTENT_CHARS - current.length;
  if (addition.length <= remaining) return current + addition;
  // A substring can keep the entire original delta alive in V8. Copy the prefix.
  return current + Buffer.from(addition.slice(0, remaining), 'utf16le').toString('utf16le');
}

export const vercelProviderMetadataSchema = z.looseObject({
  gateway: z
    .looseObject({
      cost: z.string().optional(),
      marketCost: z.string().optional(),
      routing: z
        .looseObject({
          canonicalSlug: z.string().optional(),
          finalProvider: z.string().optional(),
          modelAttempts: z
            .array(
              z.looseObject({
                canonicalSlug: z.string().optional(),
                success: z.boolean().optional(),
                providerAttempts: z
                  .array(
                    z.looseObject({
                      provider: z.string().optional(),
                      credentialType: z.string().optional(),
                      success: z.boolean().optional(),
                      providerRequestId: z.string().optional(),
                      providerResponseId: z.string().optional(),
                    })
                  )
                  .optional(),
              })
            )
            .optional(),
        })
        .optional(),
    })
    .optional(),
});

export const usageCostSchema = z.object({
  cost: z.number().nullish(),
  is_byok: z.boolean().nullish(),
  cost_details: z.object({ upstream_inference_cost: z.number().nullish() }).nullish(),
  opencode: z
    .object({
      billing_source: z.string().optional(),
      list_cost: z.number().nonnegative().optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});

/** A typed content part, such as a text block or delta, whose `textType` parts must carry text. */
export function contentPartSchema(textType: string) {
  return z
    .looseObject({ type: z.string(), text: z.string().optional() })
    .refine(part => part.type !== textType || part.text !== undefined);
}

export const nonEmptyStringSchema = z.string().min(1);

/** An array with at least one item matching `itemSchema`; other items are ignored. */
export function arrayContainingSchema(itemSchema: z.ZodType) {
  return z
    .array(z.unknown())
    .refine(items => items.some(item => itemSchema.safeParse(item).success));
}

export const upstreamStreamErrorSchema = z.object({
  message: z.string().nullish(),
  code: z.union([z.number(), z.string()]).nullish(),
  type: z.string().nullish(),
  error_type: z.string().nullish(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type UpstreamStreamError = z.infer<typeof upstreamStreamErrorSchema>;

// An unusable optional breakdown must not discard an otherwise billable response.
export const reasoningTokenDetailsSchema = z
  .object({ reasoning_tokens: z.number().nullish() })
  .nullish()
  .catch(undefined);

export const openRouterUsageSchema = usageCostSchema.extend({
  prompt_tokens: z.number().nullish(),
  completion_tokens: z.number().nullish(),
  completion_tokens_details: reasoningTokenDetailsSchema,
  prompt_tokens_details: z
    .object({
      cached_tokens: z.number().nullish(),
      cache_write_tokens: z.number().nullish(),
      cache_creation_input_tokens: z.number().nullish(),
    })
    .nullish(),
});

type OpenRouterCostFields = z.infer<typeof usageCostSchema>;

function directInferenceCost(usage: OpenRouterCostFields) {
  // A router's price to the key can differ from its own upstream cost. With
  // nested BYOK, though, the router charge covers only extras, not inference.
  if (!usage.is_byok && typeof usage.cost === 'number' && usage.cost !== 0) return usage.cost;
  if (usage.cost_details?.upstream_inference_cost != null)
    return usage.cost_details.upstream_inference_cost;
  // Go consumes a subscription allowance. Zero prevents a missing price from being estimated.
  if (usage.opencode?.billing_source === 'go') return 0;
  if (usage.is_byok) return undefined;
  const listCost = usage.opencode?.list_cost;
  if (
    typeof listCost === 'number' &&
    listCost >= 0 &&
    Number.isSafeInteger(toMicrodollars(listCost))
  )
    return listCost;
  return typeof usage.cost === 'number' ? usage.cost : undefined;
}

function byokFee_USD(provider: ProviderType, upstreamInferenceCost_USD: number) {
  return provider === 'openrouter'
    ? upstreamInferenceCost_USD / OPENROUTER_BYOK_COST_MULTIPLIER
    : 0;
}

/**
 * Whether the provider reports `usage.is_byok` next to `usage.cost`. OpenRouter
 * does on chat completions, Messages, Responses and embeddings, and Vercel AI
 * Gateway does on chat completions.
 */
export function providerReportsIsByok(provider: ProviderType): boolean {
  return provider === 'openrouter' || provider === 'vercel';
}

/**
 * On a BYOK request the provider bills inference to the key, and the gateway's
 * own `cost` is what it charged on top: server tools, plugins and PDF parsing,
 * plus OpenRouter's BYOK fee of 5% of the upstream cost. The fee is not passed
 * on. OpenRouter does not report it separately and waives it for the first
 * requests of a month, so these charges are undercharged by up to the fee then.
 * Never assume another provider includes OpenRouter's fee.
 */
export function byokNonInferenceCost_mUsd(
  provider: ProviderType,
  gatewayCost_USD: number,
  upstreamInferenceCost_USD: number
): number {
  return Math.max(
    0,
    toMicrodollars(gatewayCost_USD - byokFee_USD(provider, upstreamInferenceCost_USD))
  );
}

type UsageCosts = Pick<
  JustTheCostsUsageStats,
  'cost_mUsd' | 'nonInferenceCost_mUsd' | 'market_cost'
>;

type UsageQuote = {
  costs: UsageCosts & Pick<JustTheCostsUsageStats, 'is_byok'>;
  /** Preserve the provider's precision for the response, even below one microdollar. */
  upstreamInferenceCost_USD?: number;
};

/** A direct key, including a private provider, pays its router's full price. */
function directByokQuote(usage: OpenRouterCostFields, fallback?: UsageQuote): UsageQuote {
  const upstreamInferenceCost_USD = directInferenceCost(usage);
  if (upstreamInferenceCost_USD == null && fallback) {
    if (fallback.upstreamInferenceCost_USD == null) return fallback;
    return { ...fallback, costs: { ...fallback.costs, market_cost: fallback.costs.cost_mUsd } };
  }

  const nonInferenceCost_mUsd = usage.is_byok
    ? Math.max(0, toMicrodollars(usage.cost ?? 0))
    : undefined;
  const cost_mUsd = toMicrodollars(upstreamInferenceCost_USD ?? 0) + (nonInferenceCost_mUsd ?? 0);
  return {
    costs: {
      is_byok: usage.is_byok ?? null,
      cost_mUsd,
      nonInferenceCost_mUsd,
      // Only missing prices may be estimated. A reported zero is authoritative.
      market_cost: upstreamInferenceCost_USD == null ? undefined : cost_mUsd,
    },
    upstreamInferenceCost_USD,
  };
}

/** The billed cost of OpenRouter-style usage cost fields, which Vercel also returns. */
export function computeOpenRouterCosts(
  usage: OpenRouterCostFields,
  provider: ProviderType
): UsageCosts {
  const cost_USD = usage.cost ?? 0;
  if (!usage.is_byok) {
    return { cost_mUsd: toMicrodollars(cost_USD) };
  }
  const upstreamInferenceCost_USD = usage.cost_details?.upstream_inference_cost ?? 0;
  const nonInferenceCost_mUsd = byokNonInferenceCost_mUsd(
    provider,
    cost_USD,
    upstreamInferenceCost_USD
  );
  return {
    cost_mUsd: toMicrodollars(upstreamInferenceCost_USD) + nonInferenceCost_mUsd,
    nonInferenceCost_mUsd,
  };
}

/**
 * Computes the cost and BYOK status from OpenRouter-style usage cost fields,
 * which Vercel also returns, and emits a Sentry warning when the accounting
 * looks suspicious. A cost without a BYOK status cannot be trusted;
 * `requireIsByok` says whether that is suspicious for this response.
 */
export function computeOpenRouterCostFields(
  usage: OpenRouterCostFields,
  coreProps: NotYetCostedUsageStats,
  source: string,
  requireIsByok: boolean,
  provider: ProviderType
): UsageCosts & Pick<JustTheCostsUsageStats, 'is_byok'> {
  const is_byok = usage.is_byok ?? null;
  const openrouterCost_USD = usage.cost ?? 0;
  const upstream_inference_cost_USD = usage.cost_details?.upstream_inference_cost ?? 0;
  const costs = computeOpenRouterCosts(usage, provider);
  const fee_USD = byokFee_USD(provider, upstream_inference_cost_USD);
  if (
    (requireIsByok && is_byok == null && (openrouterCost_USD || upstream_inference_cost_USD)) || // unknown byok status but known non-zero costs? We're borked!
    // A BYOK charge is 0 while the fee is waived, and at least the fee otherwise.
    (is_byok && openrouterCost_USD > 0 && (fee_USD - openrouterCost_USD) * 1_000_000 > 1.1) ||
    // Without the upstream cost, a BYOK request bills no inference at all.
    (is_byok && openrouterCost_USD > 0 && usage.cost_details?.upstream_inference_cost == null)
  ) {
    const { responseContent: _ignore, ...corePropsCopy } = coreProps;
    captureMessage("SUSPICIOUS: openrouters cost accounting doesn't make sense", {
      level: 'error',
      tags: { source },
      extra: {
        ...corePropsCopy,
        provider,
        ...costs,
        is_byok,
        openrouterCost_USD,
        upstream_inference_cost_USD,
        fee_USD,
      },
    });
  }
  return { ...costs, is_byok };
}

function parseUsd(value: string | undefined): number {
  const usd = parseFloat(value ?? '0');
  return Number.isFinite(usd) && usd > 0 ? usd : 0;
}

/**
 * Computes the cost from the Vercel gateway metadata. `marketCost` is what the
 * request costs at list price, including native provider tools. On a BYOK
 * request the provider bills that to the key, and `cost` is what Vercel charged
 * on top for its own tools; otherwise `cost` already includes everything.
 */
export function computeVercelCostFields(
  vercelGateway: NonNullable<VercelProviderMetaData['gateway']>,
  isByok: boolean | null
): Pick<JustTheCostsUsageStats, 'cost_mUsd' | 'nonInferenceCost_mUsd'> {
  if (isByok) {
    const marketCost_USD = parseUsd(vercelGateway.marketCost);
    const nonInferenceCost_mUsd = byokNonInferenceCost_mUsd(
      'vercel',
      parseUsd(vercelGateway.cost),
      marketCost_USD
    );
    return {
      cost_mUsd: toMicrodollars(marketCost_USD) + nonInferenceCost_mUsd,
      nonInferenceCost_mUsd,
    };
  }
  return { cost_mUsd: toMicrodollars(parseUsd(vercelGateway.marketCost ?? vercelGateway.cost)) };
}

export function vercelUsageQuote(
  gateway: VercelProviderMetaData['gateway']
): UsageQuote | undefined {
  if (gateway?.marketCost == null && gateway?.cost == null) return undefined;
  const is_byok = extractVercelIsByok(gateway);
  const costs = computeVercelCostFields(gateway, is_byok);
  const inference = parseFloat(gateway.marketCost ?? (is_byok ? undefined : gateway.cost) ?? '');
  return {
    costs: { ...costs, is_byok },
    upstreamInferenceCost_USD: Number.isFinite(inference) ? inference : undefined,
  };
}

/** Select the same quote for response rewriting and accounting. Only accounting reports anomalies. */
export function computeUsageQuote(
  usage: OpenRouterCostFields,
  provider: ProviderType,
  metadataQuote?: UsageQuote,
  report?: { coreProps: NotYetCostedUsageStats; source: string }
): UsageQuote {
  const fallback = usage.cost == null && usage.is_byok == null ? metadataQuote : undefined;
  if (provider === 'direct-byok') return directByokQuote(usage, fallback);
  if (fallback) return { costs: fallback.costs };
  const costs = report
    ? computeOpenRouterCostFields(
        usage,
        report.coreProps,
        report.source,
        providerReportsIsByok(provider),
        provider
      )
    : { ...computeOpenRouterCosts(usage, provider), is_byok: usage.is_byok ?? null };
  return { costs };
}

export function selectUsageCostFields(
  usage: OpenRouterCostFields | null | undefined,
  providerMetadata: VercelProviderMetaData | null | undefined,
  coreProps: NotYetCostedUsageStats,
  source: string,
  provider: ProviderType
): UsageQuote['costs'] {
  return computeUsageQuote(usage ?? {}, provider, vercelUsageQuote(providerMetadata?.gateway), {
    coreProps,
    source,
  }).costs;
}

/**
 * Finds the provider attempt that served the request in the Vercel AI Gateway
 * routing metadata: the successful provider attempt within the successful model
 * attempt, falling back to the last attempt of each when none reports success.
 */
function findVercelServingProviderAttempt(
  vercelGateway: NonNullable<VercelProviderMetaData['gateway']> | undefined | null
): VercelProviderAttempt | undefined {
  const modelAttempts = vercelGateway?.routing?.modelAttempts;
  if (!modelAttempts) return undefined;
  const servingModel = modelAttempts.find(m => m.success) ?? modelAttempts.at(-1);
  const providerAttempts = servingModel?.providerAttempts;
  if (!providerAttempts) return undefined;
  return providerAttempts.find(p => p.success) ?? providerAttempts.at(-1);
}

/**
 * Read Vercel's credential type, not the key owner. At both model and provider level,
 * use the last attempt if none succeeded. An unknown credential type yields null.
 */
export function extractVercelIsByok(
  vercelGateway: NonNullable<VercelProviderMetaData['gateway']> | undefined | null
): boolean | null {
  const credentialType = findVercelServingProviderAttempt(vercelGateway)?.credentialType;
  if (credentialType === 'byok') return true;
  if (credentialType === 'system') return false;
  return null;
}

/**
 * Node's fetch (undici) fails a body read with `TypeError: terminated` when the
 * upstream connection breaks mid-body. The cause tells an idle body timeout
 * apart from a closed or reset socket.
 */
export function getUpstreamBodyTermination(error: unknown): 'timeout' | 'disconnect' | null {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('name' in error) ||
    !('message' in error) ||
    error.name !== 'TypeError' ||
    error.message !== 'terminated'
  ) {
    return null;
  }
  const cause = 'cause' in error ? error.cause : undefined;
  const causeCode =
    typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
  return causeCode === 'UND_ERR_BODY_TIMEOUT' ? 'timeout' : 'disconnect';
}

/** A body read that stopped because the client left, a timeout fired, or the upstream connection broke. */
export function isResponseInterruptedError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) return false;
  return (
    error.name === 'AbortError' ||
    error.name === 'ResponseAborted' ||
    error.name === 'TimeoutError' ||
    getUpstreamBodyTermination(error) !== null
  );
}

/**
 * The longest model name that an error report keeps. A requested model comes
 * from the client request, so a report bounds it instead of trusting it.
 */
export const REPORTED_MODEL_MAX_LENGTH = 200;

/**
 * The usage-context fields that an error report may carry. `Pick` narrows the
 * return type, so a context field added later is not attached by default. The
 * report must not throw, so a missing requested model becomes null and a
 * missing usage id becomes null.
 *
 * The report keeps the two server-derived ids that relate it to a request: the
 * account id, as the sibling usage reports do, and the usage id, which the
 * request log lines also carry. The requested model comes from the client
 * request, so the report bounds its length.
 */
export function usageContextReportFields(usageContext: MicrodollarUsageContext): Pick<
  MicrodollarUsageContext,
  'kiloUserId' | 'provider' | 'api_kind' | 'isStreaming'
> & {
  usageId: string | null;
  requested_model: string | null;
  status_code: MicrodollarUsageContext['status_code'];
} {
  const requestedModel: unknown = usageContext.requested_model;
  return {
    kiloUserId: usageContext.kiloUserId,
    usageId: usageContext.usageId ?? null,
    provider: usageContext.provider,
    api_kind: usageContext.api_kind,
    requested_model:
      typeof requestedModel === 'string'
        ? requestedModel.slice(0, REPORTED_MODEL_MAX_LENGTH)
        : null,
    status_code: usageContext.status_code,
    isStreaming: usageContext.isStreaming,
  };
}

/**
 * Identifies why usage could not be read without the error message, which for
 * `JSON.parse` quotes the upstream body.
 */
export function describeUsageReadError(error: unknown) {
  if (error instanceof z.ZodError) {
    return {
      errorName: 'ZodError',
      issues: error.issues.map(issue => ({
        path: issue.path.map(String).join('.'),
        code: issue.code,
      })),
    };
  }
  // Duck-typed because undici's body errors may come from another realm.
  const hasName =
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    typeof error.name === 'string';
  return { errorName: hasName ? error.name : typeof error };
}

/** An upstream error identifier that is short and token-shaped, so it is safe to log. */
function errorToken(value: unknown): string | number | undefined {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && /^[\w.:-]{1,64}$/.test(value) ? value : undefined;
}

/**
 * Reports an error event received inside an upstream SSE stream, named by its code
 * or type only: the upstream's message can quote prompt content or a credential.
 *
 * Transient upstream failures (timeouts, overloads, dropped streams) are only logged,
 * since they are frequent and not actionable. Authentication, permission, and billing
 * failures on Kilo-owned credentials, including organization custom LLM keys,
 * are sent to Sentry, since Kilo's provider keys or upstream account need
 * attention. On user credentials (BYOK keys, ChatGPT subscriptions) they are
 * logged.
 */
export function reportUpstreamStreamError(params: {
  label: string;
  source: string;
  error: UpstreamStreamError;
  usesUserCredentials: boolean;
  logContext: Record<string, unknown>;
  sentryExtra: Record<string, unknown>;
}) {
  const { label, source, error, usesUserCredentials, logContext, sentryExtra } = params;
  const code = errorToken(error.code);
  const errorType =
    errorToken(error.error_type) ??
    errorToken(error.metadata?.error_type) ??
    errorToken(error.type);
  const message = `${label}: ${code ?? errorType ?? 'unknown'}`;
  if (!usesUserCredentials && isUpstreamAccountError(error)) {
    captureException(new Error(message), { tags: { source }, extra: sentryExtra });
    return;
  }
  console.warn(message, {
    source,
    code,
    error_type: errorType,
    uses_user_credentials: usesUserCredentials,
    ...logContext,
  });
}

export type ResponseTiming = Pick<NotYetCostedUsageStats, 'latency' | 'generation_time'>;

const JSON_CONTENT_TYPE = /^application\/(?:[\w.-]+\+)?json\s*(?:;|$)/i;
const EVENT_STREAM_CONTENT_TYPE = /^text\/event-stream\s*(?:;|$)/i;

export function isJsonContentType(contentType: string | null | undefined): boolean {
  return contentType != null && JSON_CONTENT_TYPE.test(contentType);
}

export function isEventStreamContentType(contentType: string | null | undefined): boolean {
  return contentType != null && EVENT_STREAM_CONTENT_TYPE.test(contentType);
}

/**
 * Whether a chat completions response body is a non-streamed JSON document rather than an
 * SSE stream. Shared by the usage tap selection and the response rewriter so both take the
 * same branch for `application/*+json`, mixed-case media types, and responses whose content
 * type is missing or reports only the requested streaming mode.
 */
export function isJsonResponseBody(
  contentType: string | null | undefined,
  isStreaming: boolean | undefined
): boolean {
  if (isJsonContentType(contentType)) return true;
  if (isEventStreamContentType(contentType)) return false;
  return isStreaming !== true;
}

export async function parseUsageWithRecovery(
  response: Response,
  context: MicrodollarUsageContext,
  parse: () => MicrodollarUsageStats | null | Promise<MicrodollarUsageStats | null>
): Promise<MicrodollarUsageStats> {
  try {
    const stats = await parse();
    if (!stats) throw new Error('Missing usage response body');
    stats.messageId ??= response.headers.get('x-generation-id');
    return stats;
  } catch (error) {
    const messageId = response.headers.get('x-generation-id');
    if (!isResponseInterruptedError(error)) {
      captureException(new Error('Unable to read or parse upstream usage response'), {
        tags: { source: 'usage_response_parsing', api_kind: context.api_kind },
        extra: {
          usageId: context.usageId,
          kiloUserId: context.kiloUserId,
          organizationId: context.organizationId,
          provider: context.provider,
          messageId,
          ...describeUsageReadError(error),
        },
      });
    }
    const contentType = response.headers.get('content-type');
    return {
      messageId,
      model: null,
      responseContent: '',
      hasError: true,
      inference_provider: null,
      finish_reason: null,
      latency: null,
      generation_time: null,
      streamed: !isJsonResponseBody(contentType, context.isStreaming),
      cancelled: null,
      status_code: response.status,
      cost_mUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheWriteTokens: 0,
      cacheHitTokens: 0,
      is_byok: null,
    };
  }
}

/**
 * The gateway measures response timing itself, rather than trusting
 * upstream-reported timings, so `latency` and `generation_time` mean the same
 * thing for every provider:
 * - `latency`: from `requestStartedAt` (a `performance.now()` value) until
 *   `firstAt`, or null when the start is unknown.
 * - `generation_time`: from `firstAt` until `finalAt`, so the two add up to the
 *   total response time.
 * Both are null when `firstAt` was never observed.
 */
export function responseTiming(
  firstAt: number | null,
  finalAt: number | null,
  requestStartedAt: number | undefined
): ResponseTiming {
  if (firstAt === null || finalAt === null) {
    return { latency: null, generation_time: null };
  }
  return {
    latency:
      requestStartedAt === undefined ? null : Math.max(0, Math.round(firstAt - requestStartedAt)),
    generation_time: Math.round(finalAt - firstAt),
  };
}

const isWhitespace = (text: string) => text.trim() === '';

export function reportTimeToFirstToken(
  attribute: string,
  requestStartedAt: number | undefined,
  firstTokenAt: number
) {
  if (requestStartedAt === undefined) return;
  sentryRootSpan()?.setAttribute(attribute, firstTokenAt - requestStartedAt);
  startInactiveSpan({
    name: 'time-to-first-token',
    op: 'performance',
    startTime: performance.timeOrigin + requestStartedAt,
  }).end(performance.timeOrigin + firstTokenAt);
}

/**
 * Drains an SSE response body, calling `onEvent` for each parsed event. Handles
 * stream processing failures gracefully and always cleans up the reader and
 * ends `streamProcessingSpan`.
 *
 * `onEvent` returns whether the event carried generated output, such as text,
 * reasoning, or a tool call. Lifecycle, role-only, usage-only, error, and
 * malformed events, and keep-alive comments, do not. `latency` and the
 * `timeToFirstTokenAttribute` on the Sentry root span run from the request
 * start until the first generated output; `generation_time` runs from there
 * until the final SSE event. Both are null when no output was generated.
 *
 * Malformed events are skipped so later events can still supply usage.
 */
export async function drainSseStream(
  stream: ReadableStream<Uint8Array>,
  onEvent: (event: EventSourceMessage) => boolean,
  streamProcessingSpan: Span,
  requestStartedAt: number | undefined,
  timeToFirstTokenAttribute: string,
  getIds?: () => Record<string, string | null | undefined>
): Promise<{ wasAborted: boolean; malformedEventCount: number; timing: ResponseTiming }> {
  let firstOutputAt: number | null = null;
  let finalEventAt: number | null = null;
  let malformedEventCount = 0;
  let firstMalformedEventError: unknown;
  let bytesSinceEvent = 0;
  const sseStreamParser = createParser({
    onEvent(event) {
      bytesSinceEvent = 0;
      const now = performance.now();
      finalEventAt = now;
      let generatedOutput = false;
      try {
        generatedOutput = onEvent(event);
      } catch (error) {
        if (malformedEventCount === 0) firstMalformedEventError = error;
        malformedEventCount++;
      }
      if (generatedOutput && firstOutputAt === null) {
        firstOutputAt = now;
        try {
          reportTimeToFirstToken(timeToFirstTokenAttribute, requestStartedAt, now);
        } catch (error) {
          errorExceptInTest('[processUsage] unable to report time to first token', error);
        }
      }
    },
  });
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let wasAborted = false;
  let reachedEof = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        reachedEof = true;
        break;
      }
      bytesSinceEvent += value.byteLength;
      if (bytesSinceEvent > MAX_BUFFERED_UPSTREAM_BYTES) throw new UpstreamResponseTooLargeError();
      sseStreamParser.feed(decoder.decode(value, { stream: true }));
    }
  } catch (error) {
    errorExceptInTest('[processUsage] treating stream processing error as aborted', error);
    wasAborted = true;
    if (!isResponseInterruptedError(error)) {
      captureException(new Error('Unable to read upstream usage stream'), {
        tags: { source: 'usage_stream_parsing' },
        extra: { ...getIds?.(), ...describeUsageReadError(error) },
      });
    }
  } finally {
    if (!reachedEof) {
      // A tee's cancellation waits for its sibling; accounting must not wait for it.
      void reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
    streamProcessingSpan.end();
  }
  if (malformedEventCount > 0) {
    captureMessage('Malformed upstream usage SSE events', {
      level: 'error',
      tags: { source: 'usage_stream_parsing' },
      extra: {
        ...getIds?.(),
        malformedEventCount,
        ...describeUsageReadError(firstMalformedEventError),
      },
    });
  }
  return {
    wasAborted,
    malformedEventCount,
    timing: responseTiming(firstOutputAt, finalEventAt, requestStartedAt),
  };
}

/** Mutable parser state read once the stream has been drained. */
export type SseUsageStreamState = {
  messageId: string | null;
  model: string | null;
  responseContent: string;
  reportedError: boolean;
  inference_provider: string | null;
  finish_reason: unknown;
  hasUsage: boolean;
};

const SSE_USAGE_STREAM_APIS = {
  generate_content: 'Generate Content',
  messages: 'Messages',
  responses: 'Responses',
} as const;

export type SseUsageStreamApi = keyof typeof SSE_USAGE_STREAM_APIS;

export function createSseUsageStreamState(statusCode: number): SseUsageStreamState {
  return {
    messageId: null,
    model: null,
    responseContent: '',
    reportedError: statusCode >= 400,
    inference_provider: null,
    finish_reason: null,
    hasUsage: false,
  };
}

/** Ends the request span, drains the stream, warns on missing usage, and returns core props. */
export async function processSseUsageStream(
  api: SseUsageStreamApi,
  stream: ReadableStream<Uint8Array>,
  onEvent: (event: EventSourceMessage) => boolean,
  openrouterRequestSpan: Span | undefined,
  context: {
    kiloUserId: string;
    provider: ProviderType;
    statusCode: number;
    requestStartedAt: number | undefined;
  },
  state: SseUsageStreamState
): Promise<NotYetCostedUsageStats> {
  const { kiloUserId, provider, statusCode, requestStartedAt } = context;
  openrouterRequestSpan?.end();
  const streamProcessingSpan = startInactiveSpan({
    name: `${api.replace('_', '-')}-stream-processing`,
    op: 'performance',
  });
  const { wasAborted, malformedEventCount, timing } = await drainSseStream(
    stream,
    onEvent,
    streamProcessingSpan,
    requestStartedAt,
    `${api}.time_to_first_token_ms`,
    () => ({ kiloUserId, provider, messageId: state.messageId, model: state.model })
  );

  if (!state.reportedError && !state.hasUsage) {
    captureMessage(`SUSPICIOUS: No usage in ${SSE_USAGE_STREAM_APIS[api]} API stream`, {
      level: 'warning',
      tags: { source: `${api}_usage_processing` },
      extra: { kiloUserId, provider, messageId: state.messageId, model: state.model },
    });
  }

  return {
    messageId: state.messageId,
    hasError:
      state.reportedError ||
      wasAborted ||
      malformedEventCount > 0 ||
      isErrorFinishReason(state.finish_reason),
    model: state.model,
    responseContent: state.responseContent,
    inference_provider: state.inference_provider,
    finish_reason: state.finish_reason,
    latency: timing.latency,
    generation_time: timing.generation_time,
    streamed: true,
    cancelled: null,
    wasAborted,
    status_code: statusCode,
  } satisfies NotYetCostedUsageStats;
}

/** The parsed JSON of a response body, or why the body is not JSON. */
export type ParsedJson = { value: unknown } | { error: unknown };

export function parseJson(text: string): ParsedJson {
  try {
    return { value: JSON.parse(text) };
  } catch (error) {
    return { error };
  }
}

/** A non-streamed response body, read and parsed once for both the ledger and the response. */
export type ReadResponseBody = { text: string; json: ParsedJson };

/**
 * Reads a non-streamed response body as text, timing its non-whitespace chunks.
 * Rejects with the body's own error when the read fails, and with
 * `UpstreamResponseTooLargeError` for a body too large to hold.
 */
export async function readResponseText(
  stream: ReadableStream<Uint8Array>,
  requestStartedAt: number | undefined,
  onChunk?: (chunk: Uint8Array, totalBytes: number) => void
): Promise<{ text: string; timing: ResponseTiming }> {
  let firstChunkAt: number | null = null;
  let finalChunkAt: number | null = null;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_BUFFERED_UPSTREAM_BYTES) {
        const error = new UpstreamResponseTooLargeError();
        // A tee's cancellation waits for its sibling; do not wait for it.
        void reader.cancel(error).catch(() => undefined);
        throw error;
      }
      onChunk?.(value, totalBytes);
      const chunk = decoder.decode(value, { stream: true });
      if (!isWhitespace(chunk)) {
        finalChunkAt = performance.now();
        firstChunkAt ??= finalChunkAt;
      }
      text += chunk;
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return { text, timing: responseTiming(firstChunkAt, finalChunkAt, requestStartedAt) };
}
