import { after } from 'next/server';
import * as z from 'zod';
import {
  countAndStoreChatCompletionsUsage,
  countAndStoreUsage,
  logMicrodollarUsageAndReportToBouncer,
  prepareTokenData,
  processTokenData,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage';
import { captureMessage } from '@sentry/nextjs';
import type { Span } from '@sentry/nextjs';
import { debugSaveProxyResponseStream } from '@kilocode/web-shared/lib/debugUtils';
import type {
  MicrodollarUsageContext,
  MicrodollarUsageStats,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import type { Provider, ProviderType } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import {
  computeOpenRouterCostFields,
  parseJson,
  parseUsageWithRecovery,
  providerReportsIsByok,
  readResponseText,
  selectUsageCostFields,
  type ParsedJson,
  type ReadResponseBody,
  upstreamStreamErrorSchema,
  usageCostSchema,
  vercelProviderMetadataSchema,
  vercelUsageQuote,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.shared';
import { applyUsagePricing } from '@kilocode/web-shared/lib/ai-gateway/usage-cost';

export function accountForMicrodollarUsage(
  clonedReponse: Response,
  usageContext: MicrodollarUsageContext,
  openrouterRequestSpan: Span | undefined,
  servingProvider: Provider
) {
  const logFileExtension = usageContext.isStreaming ? '.log.resp.sse' : '.log.resp.json';
  debugSaveProxyResponseStream(clonedReponse, logFileExtension);
  const accounting = countAndStoreUsage(
    clonedReponse,
    usageContext,
    openrouterRequestSpan,
    servingProvider
  );
  after(accounting.usagePromise);
  return accounting;
}

/**
 * Starts chat completions usage accounting without cloning the upstream response. The response
 * rewriter feeds `usageTap` with each upstream body value it decoded and parsed for the client.
 */
export function accountForChatCompletionsMicrodollarUsage(
  response: Response,
  usageContext: MicrodollarUsageContext,
  openrouterRequestSpan: Span | undefined,
  servingProvider: Provider
) {
  const logFileExtension = usageContext.isStreaming ? '.log.resp.sse' : '.log.resp.json';
  debugSaveProxyResponseStream(response, logFileExtension);
  const accounting = countAndStoreChatCompletionsUsage(
    response,
    usageContext,
    openrouterRequestSpan,
    servingProvider
  );
  after(accounting.usagePromise);
  return accounting;
}

const embeddingResponseSchema = z.object({
  id: z.string().nullish(),
  model: z.string().nullish(),
  provider: z.string().nullish(),
  usage: usageCostSchema
    .extend({ prompt_tokens: z.number(), total_tokens: z.number().optional() })
    .nullish(),
  providerMetadata: vercelProviderMetadataSchema.nullish(),
  provider_metadata: vercelProviderMetadataSchema.nullish(),
  error: upstreamStreamErrorSchema.nullish(),
});

const transcriptionResponseSchema = z.object({
  id: z.string().nullish(),
  model: z.string().nullish(),
  text: z.string().nullish(),
  usage: usageCostSchema
    .extend({
      input_tokens: z.number().nullish(),
      output_tokens: z.number().nullish(),
      total_tokens: z.number().nullish(),
    })
    .nullish(),
  error: upstreamStreamErrorSchema.nullish(),
});

// An upstream error can arrive without a JSON body, such as an empty 429 or an
// HTML error page from an edge proxy. It still carries no usage, so treat it like
// a JSON error body. A successful response that is not JSON stays a parse failure.
function parseUsageResponse(responseText: string, statusCode: number): unknown {
  return usageResponseJson(parseJson(responseText), statusCode);
}

function usageResponseJson(json: ParsedJson, statusCode: number): unknown {
  if ('value' in json) return json.value;
  if (statusCode >= 400) return {};
  throw json.error;
}

export function parseEmbeddingUsageFromResponse(
  responseText: string,
  statusCode: number,
  provider: ProviderType
): MicrodollarUsageStats {
  const json = embeddingResponseSchema.parse(parseUsageResponse(responseText, statusCode));
  const stats = extractEmbeddingUsage(json, statusCode);
  priceEmbeddingUsage(stats, json, provider);
  return stats;
}

function extractEmbeddingUsage(
  json: z.infer<typeof embeddingResponseSchema>,
  statusCode: number
): MicrodollarUsageStats {
  if (json.model == null && !json.error && !json.usage && statusCode < 400) {
    throw new Error('Unexpected embedding response');
  }
  const usage = json.usage;
  const hasError = !json.model || json.error != null || statusCode >= 400;

  if (!usage && !hasError) {
    captureMessage('SUSPICIOUS: No embedding usage information', {
      level: 'error',
      tags: { source: 'embedding_usage_processing' },
      extra: { model: json.model, statusCode },
    });
  }

  return {
    messageId: json.id ?? null,
    model: json.model ?? null,
    responseContent: '',
    hasError,
    inference_provider: json.provider ?? null,
    finish_reason: null,
    latency: null,
    generation_time: null,
    streamed: false,
    cancelled: false,
    status_code: statusCode,
    inputTokens: usage?.prompt_tokens ?? 0,
    outputTokens: 0,
    cacheHitTokens: 0,
    cacheWriteTokens: 0,
    cost_mUsd: 0,
    is_byok: null,
  };
}

function priceEmbeddingUsage(
  stats: MicrodollarUsageStats,
  json: z.infer<typeof embeddingResponseSchema>,
  provider: ProviderType
) {
  // Vercel reports embedding costs in camelCase `providerMetadata`. The response rewrite also reads
  // chat's snake_case `provider_metadata`, so the ledger bills from the same metadata.
  Object.assign(
    stats,
    selectUsageCostFields(
      json.usage,
      json.provider_metadata ?? json.providerMetadata,
      stats,
      'embedding_usage_processing',
      provider
    )
  );
}

/**
 * OpenRouter transcriptions report only `usage.cost`, without `is_byok` or
 * `cost_details`, so a BYOK-served transcription reports just the 5% BYOK fee.
 * The generation id from the `x-generation-id` response header lets
 * `processTokenData` look up the generation, which reports `is_byok` and the
 * upstream inference cost.
 */
export function parseTranscriptionUsageFromResponse(
  responseText: string,
  statusCode: number,
  requestedModel: string,
  provider: ProviderType,
  generationId: string | null
): MicrodollarUsageStats {
  const json = transcriptionResponseSchema.parse(parseUsageResponse(responseText, statusCode));
  const stats = extractTranscriptionUsage(json, statusCode, requestedModel, generationId);
  priceTranscriptionUsage(stats, json, provider);
  return stats;
}

function extractTranscriptionUsage(
  json: z.infer<typeof transcriptionResponseSchema>,
  statusCode: number,
  requestedModel: string,
  generationId: string | null
): MicrodollarUsageStats {
  if (json.text == null && json.model == null && !json.error && statusCode < 400) {
    throw new Error('Unexpected transcription response');
  }
  const messageId = json.id ?? generationId;
  return {
    messageId,
    model: json.model ?? requestedModel,
    responseContent: json.text ?? '',
    hasError: statusCode >= 400 || json.error != null || typeof json.text !== 'string',
    inference_provider: null,
    finish_reason: null,
    latency: null,
    generation_time: null,
    streamed: false,
    cancelled: false,
    status_code: statusCode,
    inputTokens: json.usage?.input_tokens ?? 0,
    outputTokens: json.usage?.output_tokens ?? 0,
    cacheHitTokens: 0,
    cacheWriteTokens: 0,
    cost_mUsd: 0,
    is_byok: null,
  };
}

function priceTranscriptionUsage(
  stats: MicrodollarUsageStats,
  json: z.infer<typeof transcriptionResponseSchema>,
  provider: ProviderType
) {
  const cost = computeOpenRouterCostFields(
    json.usage ?? {},
    stats,
    'transcription_usage_processing',
    stats.messageId === null && providerReportsIsByok(provider),
    provider
  );
  Object.assign(stats, cost);
}

/**
 * How long a response waits for the generation lookup before it reports the token-derived cost.
 * The ledger keeps waiting for the lookup and records its result.
 */
export const EMBEDDING_RESPONSE_PRICE_WAIT_MS = 2_000;

function waitForPriceWithin<T>(pricePromise: Promise<T>, waitMs: number): Promise<T | null> {
  let timer!: ReturnType<typeof setTimeout>;
  const wait = new Promise<null>(resolve => {
    timer = setTimeout(() => resolve(null), waitMs);
  });
  return Promise.race([pricePromise, wait]).finally(() => clearTimeout(timer));
}

/**
 * Reads the upstream response body once, for both the ledger and the response: `bodyPromise`
 * hands the body to the response and rejects with the read error. `pricedStatsPromise` resolves
 * to the stats the response reports, waiting at most `EMBEDDING_RESPONSE_PRICE_WAIT_MS` for the
 * generation lookup when a paid response carries no inline cost, or null when the body cannot be
 * priced (or the lookup outlasts that wait) and the response prices itself from tokens. The
 * ledger still waits for the full lookup result and records that.
 */
export function countAndStoreEmbeddingUsage(
  response: Response,
  usageContext: MicrodollarUsageContext,
  requestSpan: Span | undefined,
  servingProvider?: Provider
) {
  debugSaveProxyResponseStream(response, '.log.resp.json');

  const statusCode = response.status;
  const readPromise = response.body
    ? readResponseText(response.body, usageContext.requestStartedAt)
    : Promise.resolve(null);
  const bodyPromise: Promise<ReadResponseBody | null> = readPromise.then(
    read => read && { text: read.text, json: parseJson(read.text) }
  );
  let json: z.infer<typeof embeddingResponseSchema> | undefined;
  const usageStatsPromise = parseUsageWithRecovery(response, usageContext, async () => {
    const [read, body] = await Promise.all([readPromise, bodyPromise]);
    if (!read || !body) return null;
    const parsed = embeddingResponseSchema.parse(usageResponseJson(body.json, statusCode));
    const stats = extractEmbeddingUsage(parsed, statusCode);
    json = parsed;
    return { ...stats, ...read.timing };
  });

  const ledgerStatsPromise = usageStatsPromise.then(async usageStats => {
    requestSpan?.end();
    if (!json) return null;
    const provider = usageContext.provider;
    const hasVercelCost =
      vercelUsageQuote((json.provider_metadata ?? json.providerMetadata)?.gateway) != null;
    if (
      usageStats.status_code < 400 &&
      !usageStats.hasError &&
      !usageContext.is_free &&
      !usageContext.user_byok &&
      (provider === 'openrouter' || provider === 'vercel') &&
      json.usage?.cost == null &&
      !hasVercelCost
    ) {
      // The ledger bills the generation-derived cost, and the response reports the same cost
      // when the lookup finishes within its wait.
      return prepareTokenData(usageStats, usageContext, servingProvider);
    }
    priceEmbeddingUsage(usageStats, json, provider);

    // Keeps the real upstream cost as `market_cost`, then applies custom pricing and the free-model
    // or BYOK zeroing, as chat does.
    applyUsagePricing(usageStats, usageContext);
    return usageStats;
  });
  const pricedStatsPromise = usageStatsPromise.then(() =>
    waitForPriceWithin(
      ledgerStatsPromise.catch(() => null),
      EMBEDDING_RESPONSE_PRICE_WAIT_MS
    )
  );

  const usagePromise = Promise.all([usageStatsPromise, ledgerStatsPromise]).then(
    ([usageStats, billedStats]) =>
      billedStats
        ? logMicrodollarUsageAndReportToBouncer(billedStats, usageContext)
        : processTokenData(usageStats, usageContext, servingProvider)
  );
  after(usagePromise);
  return { statsPromise: usageStatsPromise, usagePromise, bodyPromise, pricedStatsPromise };
}

export function countAndStoreTranscriptionUsage(
  clonedResponse: Response,
  usageContext: MicrodollarUsageContext,
  requestSpan: Span | undefined,
  servingProvider?: Provider
) {
  debugSaveProxyResponseStream(clonedResponse, '.log.resp.json');

  const statusCode = clonedResponse.status;
  let json: z.infer<typeof transcriptionResponseSchema> | undefined;
  const usageStatsPromise = parseUsageWithRecovery(clonedResponse, usageContext, async () => {
    if (!clonedResponse.body) return null;
    const { text, timing } = await readResponseText(
      clonedResponse.body,
      usageContext.requestStartedAt
    );
    const parsed = transcriptionResponseSchema.parse(parseUsageResponse(text, statusCode));
    const stats = extractTranscriptionUsage(
      parsed,
      statusCode,
      usageContext.requested_model,
      clonedResponse.headers.get('x-generation-id')
    );
    json = parsed;
    return { ...stats, ...timing };
  });

  const usagePromise = usageStatsPromise.then(usageStats => {
    requestSpan?.end();
    if (json) {
      priceTranscriptionUsage(usageStats, json, usageContext.provider);
    }
    return processTokenData(usageStats, usageContext, servingProvider);
  });
  after(usagePromise);
  return { statsPromise: usageStatsPromise, usagePromise };
}
