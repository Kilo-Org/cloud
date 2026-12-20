import { after } from 'next/server';
import * as z from 'zod';
import {
  countAndStoreUsage,
  logMicrodollarUsageAndReportToBouncer,
  processTokenData,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage';
import { startInactiveSpan, captureMessage } from '@sentry/nextjs';
import type { Span } from '@sentry/nextjs';
import { debugSaveProxyResponseStream } from '@kilocode/web-shared/lib/debugUtils';
import type { EventSourceMessage } from 'eventsource-parser';
import type {
  MicrodollarUsageContext,
  MicrodollarUsageStats,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import type { Provider, ProviderType } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import {
  appendResponseContent,
  computeOpenRouterCostFields,
  drainSseStream,
  parseJson,
  parseUsageWithRecovery,
  providerReportsIsByok,
  readResponseText,
  reportUpstreamStreamError,
  selectUsageCostFields,
  type ParsedJson,
  type ReadResponseBody,
  upstreamStreamErrorSchema,
  usageCostSchema,
  vercelProviderMetadataSchema,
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

export type FimUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
};

const fimUsageSchema = z.object({
  prompt_tokens: z.number(),
  completion_tokens: z.number(),
  total_tokens: z.number().optional(),
});

const fimResponseSchema = z.object({
  id: z.string().nullish(),
  model: z.string().nullish(),
  usage: fimUsageSchema.nullish(),
  choices: z
    .array(
      z.object({
        delta: z.object({ content: z.string().nullish() }).nullish(),
        text: z.string().nullish(),
      })
    )
    .nullish(),
  error: upstreamStreamErrorSchema.nullish(),
});

function computeFimMicrodollarCost(
  usage: Pick<FimUsage, 'prompt_tokens' | 'completion_tokens'>,
  provider: ProviderType
): number {
  switch (provider) {
    case 'mistral':
      return Math.round(usage.prompt_tokens * 0.3 + usage.completion_tokens * 0.9);
    default:
      console.error('Unknown provider for FIM cost calculation', provider);
      return 0;
  }
}

function parseMistralFimUsageFromString(
  response: string,
  provider: ProviderType,
  statusCode: number
): MicrodollarUsageStats {
  const json = fimResponseSchema.parse(parseUsageResponse(response, statusCode));
  const usage = json.usage;
  if (!usage && statusCode < 400) {
    throw new Error('SUSPICIOUS: No FIM usage information');
  }

  return {
    messageId: json.id ?? null,
    model: json.model ?? null,
    responseContent: json.choices?.[0]?.text || '',
    hasError: !json.model || json.error != null || statusCode >= 400,
    inference_provider: provider,
    inputTokens: usage?.prompt_tokens ?? 0,
    outputTokens: usage?.completion_tokens ?? 0,
    cacheHitTokens: 0,
    cacheWriteTokens: 0,
    cost_mUsd: 0,
    is_byok: null,
    finish_reason: null,
    latency: null,
    generation_time: null,
    streamed: null,
    cancelled: null,
    status_code: statusCode,
  };
}

async function parseMistralFimUsageFromStream(
  stream: ReadableStream<Uint8Array>,
  requestSpan: Span | undefined,
  provider: ProviderType,
  statusCode: number,
  usesUserCredentials: boolean,
  requestStartedAt: number | undefined
): Promise<MicrodollarUsageStats> {
  requestSpan?.end();
  const streamProcessingSpan = startInactiveSpan({
    name: 'fim-stream-processing',
    op: 'performance',
  });
  let messageId: string | null = null;
  let model: string | null = null;
  let responseContent = '';
  let reportedError = statusCode >= 400;
  let effectiveStatusCode = statusCode;
  let usage: z.infer<typeof fimUsageSchema> | undefined;

  const onEvent = (event: EventSourceMessage) => {
    if (event.data === '[DONE]') return false;

    const json = fimResponseSchema.parse(JSON.parse(event.data));

    if (json.error != null) {
      reportedError = true;
      if (typeof json.error.code === 'number') effectiveStatusCode = json.error.code;
      reportUpstreamStreamError({
        label: 'FIM upstream error',
        source: 'fim_sse_processing',
        error: json.error,
        usesUserCredentials,
        logContext: { provider, messageId: json.id ?? messageId, model: json.model ?? model },
        sentryExtra: { provider, messageId: json.id ?? messageId, model: json.model ?? model },
      });
    }

    model = json.model ?? model;
    messageId = json.id ?? messageId;
    usage = json.usage ?? usage;

    const choice = json.choices?.[0];
    const contentDelta = choice?.delta?.content ?? choice?.text;
    if (contentDelta) {
      responseContent = appendResponseContent(responseContent, contentDelta);
    }
    return !!contentDelta;
  };

  const { wasAborted, malformedEventCount, timing } = await drainSseStream(
    stream,
    onEvent,
    streamProcessingSpan,
    requestStartedAt,
    'fim.time_to_first_token_ms',
    () => ({ messageId, model })
  );

  if (!usage && !reportedError && !wasAborted && malformedEventCount === 0) {
    captureMessage('SUSPICIOUS: No usage info in FIM stream', {
      level: 'error',
      tags: { source: 'fim_usage_processing' },
      extra: { messageId, model },
    });
  }

  return {
    messageId,
    model,
    responseContent,
    hasError: reportedError || wasAborted || malformedEventCount > 0,
    inference_provider: provider,
    inputTokens: usage?.prompt_tokens ?? 0,
    outputTokens: usage?.completion_tokens ?? 0,
    cacheHitTokens: 0,
    cacheWriteTokens: 0,
    cost_mUsd: 0,
    is_byok: null,
    finish_reason: null,
    latency: timing.latency,
    generation_time: timing.generation_time,
    streamed: null,
    cancelled: null,
    status_code: effectiveStatusCode,
  };
}

export function countAndStoreFimUsage(
  clonedResponse: Response,
  usageContext: MicrodollarUsageContext,
  requestSpan: Span | undefined
) {
  const logFileExtension = usageContext.isStreaming ? '.log.resp.sse' : '.log.resp.json';
  debugSaveProxyResponseStream(clonedResponse, logFileExtension);

  const statusCode = clonedResponse.status;
  const { requestStartedAt } = usageContext;
  const usageStatsPromise = parseUsageWithRecovery(clonedResponse, usageContext, () => {
    if (!clonedResponse.body) return null;
    return usageContext.isStreaming
      ? parseMistralFimUsageFromStream(
          clonedResponse.body,
          requestSpan,
          usageContext.provider,
          statusCode,
          usageContext.user_byok,
          requestStartedAt
        )
      : readResponseText(clonedResponse.body, requestStartedAt).then(({ text, timing }) => ({
          ...parseMistralFimUsageFromString(text, usageContext.provider, statusCode),
          ...timing,
        }));
  });

  const usagePromise = usageStatsPromise.then(usageStats => {
    usageStats.cost_mUsd =
      usageStats.inputTokens || usageStats.outputTokens
        ? computeFimMicrodollarCost(
            { prompt_tokens: usageStats.inputTokens, completion_tokens: usageStats.outputTokens },
            usageContext.provider
          )
        : 0;
    usageStats.market_cost = usageStats.cost_mUsd;

    if (usageContext.is_free || usageContext.user_byok) {
      usageStats.cost_mUsd = 0;
    }

    return logMicrodollarUsageAndReportToBouncer(usageStats, usageContext);
  });
  after(usagePromise);
  return { statsPromise: usageStatsPromise, usagePromise };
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
 * Reads the upstream response body once, for both the ledger and the response: `bodyPromise`
 * hands the body to the response and rejects with the read error. `pricedStatsPromise` resolves
 * to the stats the ledger bills, or null when the body cannot be priced and the ledger falls back
 * to the generation lookup.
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

  const pricedStatsPromise = usageStatsPromise.then(async usageStats => {
    requestSpan?.end();
    if (!json) return null;
    priceEmbeddingUsage(usageStats, json, usageContext.provider);

    // Keeps the real upstream cost as `market_cost`, then applies custom pricing and the free-model
    // or BYOK zeroing, as chat does.
    applyUsagePricing(usageStats, usageContext);
    return usageStats;
  });

  const usagePromise = Promise.all([usageStatsPromise, pricedStatsPromise]).then(
    ([usageStats, pricedStats]) =>
      pricedStats
        ? logMicrodollarUsageAndReportToBouncer(pricedStats, usageContext)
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
