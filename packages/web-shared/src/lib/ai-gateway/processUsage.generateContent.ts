import type { EventSourceMessage } from 'eventsource-parser';
import { captureMessage, startInactiveSpan } from '@sentry/nextjs';
import type { Span } from '@sentry/nextjs';
import { z } from 'zod';
import type { ProviderType } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import type {
  JustTheCostsUsageStats,
  MicrodollarUsageStats,
  NotYetCostedUsageStats,
  PromptInfo,
  VercelProviderMetaData,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import type { GatewayGenerateContentRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  drainSseStream,
  reportUpstreamStreamError,
  selectUsageCostFields,
  upstreamStreamErrorSchema,
  usageCostSchema,
  vercelProviderMetadataSchema,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.shared';
import { isErrorFinishReason } from '@kilocode/web-shared/lib/ai-gateway/finishReason';
import type { AiProviderMetadataCapture } from '@kilocode/web-shared/lib/r2/kilo-routing-decision';
import { classifySystemPrompt } from '@kilocode/web-shared/lib/ai-gateway/system-prompt-kind';
import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';

const generateContentUsageSchema = usageCostSchema.extend({
  promptTokenCount: z.number().nullish(),
  candidatesTokenCount: z.number().nullish(),
  thoughtsTokenCount: z.number().nullish(),
  cachedContentTokenCount: z.number().nullish(),
  toolUsePromptTokenCount: z.number().nullish(),
});

type GenerateContentApiUsage = z.infer<typeof generateContentUsageSchema>;

const partSchema = z.looseObject({
  text: z.string().nullish(),
  thought: z.boolean().nullish(),
  functionCall: z.unknown().optional(),
});

const candidateSchema = z.looseObject({
  finishReason: z.string().nullish(),
  content: z.looseObject({ parts: z.array(partSchema).nullish() }).nullish(),
});

// Gemini reports the error class in `status`, such as RESOURCE_EXHAUSTED.
const generateContentErrorSchema = upstreamStreamErrorSchema.extend({
  status: z.string().nullish(),
});

// Error bodies carry no candidates or usage; they are recorded as errors, not parse failures.
const generateContentResponseSchema = z.looseObject({
  responseId: z.string().nullish(),
  modelVersion: z.string().nullish(),
  candidates: z.array(candidateSchema).nullish(),
  usageMetadata: generateContentUsageSchema.nullish(),
  promptFeedback: z.looseObject({ blockReason: z.string().nullish() }).nullish(),
  provider_metadata: vercelProviderMetadataSchema.nullish(),
  error: generateContentErrorSchema.nullish(),
});

type GenerateContentResponse = z.infer<typeof generateContentResponseSchema>;

function firstCandidateParts(json: GenerateContentResponse) {
  return json.candidates?.[0]?.content?.parts ?? [];
}

function hasGeneratedOutput(json: GenerateContentResponse): boolean {
  return firstCandidateParts(json).some(
    part => (part.text != null && part.text !== '') || part.functionCall != null
  );
}

function responseText(json: GenerateContentResponse): string {
  return firstCandidateParts(json)
    .filter(part => !part.thought)
    .map(part => part.text ?? '')
    .join('');
}

// Gemini spells finish reasons in upper case, such as STOP and MAX_TOKENS; the ledger keeps the
// lower case spelling that the other APIs use.
function normalizeFinishReason(finishReason: string | null | undefined): string | null {
  return finishReason ? finishReason.toLowerCase() : null;
}

/** The finish reason of a response: a blocked prompt has no candidates, only a block reason. */
function responseFinishReason(json: GenerateContentResponse): string | null {
  if (json.promptFeedback?.blockReason) return 'content_filter';
  return normalizeFinishReason(json.candidates?.[0]?.finishReason);
}

export type GenerateContentTokenCounts = Pick<
  GenerateContentApiUsage,
  | 'promptTokenCount'
  | 'candidatesTokenCount'
  | 'thoughtsTokenCount'
  | 'cachedContentTokenCount'
  | 'toolUsePromptTokenCount'
>;

export function getGenerateContentTokens(
  usage: GenerateContentTokenCounts | null | undefined
): Pick<
  JustTheCostsUsageStats,
  'inputTokens' | 'outputTokens' | 'cacheHitTokens' | 'cacheWriteTokens'
> {
  // promptTokenCount already includes the cached content; thoughts are billed as output.
  return {
    inputTokens: (usage?.promptTokenCount ?? 0) + (usage?.toolUsePromptTokenCount ?? 0),
    outputTokens: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
    cacheHitTokens: usage?.cachedContentTokenCount ?? 0,
    cacheWriteTokens: 0,
  };
}

export function processGenerateContentUsage(
  usage: GenerateContentApiUsage | null | undefined,
  providerMetadata: VercelProviderMetaData | null | undefined,
  coreProps: NotYetCostedUsageStats,
  provider: ProviderType
): JustTheCostsUsageStats {
  const costs = selectUsageCostFields(
    usage,
    providerMetadata,
    coreProps,
    'generate_content_sse_processing',
    provider
  );
  return { ...getGenerateContentTokens(usage), ...costs };
}

export async function parseGenerateContentMicrodollarUsageFromStream(
  stream: ReadableStream<Uint8Array>,
  kiloUserId: string,
  openrouterRequestSpan: Span | undefined,
  provider: ProviderType,
  statusCode: number,
  usesUserCredentials: boolean,
  requestStartedAt?: number,
  metadataCapture?: AiProviderMetadataCapture
): Promise<MicrodollarUsageStats> {
  openrouterRequestSpan?.end();
  const streamProcessingSpan = startInactiveSpan({
    name: 'generate-content-stream-processing',
    op: 'performance',
  });
  let messageId: string | null = null;
  let model: string | null = null;
  let responseContent = '';
  let reportedError = statusCode >= 400;
  let usage: GenerateContentApiUsage | null = null;
  let finish_reason: unknown = null;
  let providerMetadata: VercelProviderMetaData | null = null;

  const onEvent = (event: EventSourceMessage) => {
    const payload: unknown = JSON.parse(event.data);
    metadataCapture?.captureVercelMetadata(payload);
    const json = generateContentResponseSchema.parse(payload);

    if (json.error != null) {
      reportedError = true;
      finish_reason = json.error.status ?? json.error.error_type ?? json.error.type ?? 'error';
      reportUpstreamStreamError({
        label: 'Generate Content API stream error',
        source: 'generate_content_sse_processing',
        error: { ...json.error, type: json.error.type ?? json.error.status },
        usesUserCredentials,
        logContext: { provider, messageId, model },
        sentryExtra: { kiloUserId, provider, messageId, model },
      });
      return false;
    }

    messageId = json.responseId ?? messageId;
    model = json.modelVersion ?? model;
    usage = json.usageMetadata ?? usage;
    providerMetadata = json.provider_metadata ?? providerMetadata;
    finish_reason = responseFinishReason(json) ?? finish_reason;
    responseContent += responseText(json);

    return hasGeneratedOutput(json);
  };

  const { wasAborted, malformedEventCount, timing } = await drainSseStream(
    stream,
    onEvent,
    streamProcessingSpan,
    requestStartedAt,
    'generate_content.time_to_first_token_ms',
    () => ({ kiloUserId, provider, messageId, model })
  );

  if (!reportedError && !usage) {
    captureMessage('SUSPICIOUS: No usage in Generate Content API stream', {
      level: 'warning',
      tags: { source: 'generate_content_usage_processing' },
      extra: { kiloUserId, provider, messageId, model },
    });
  }

  const coreProps = {
    messageId,
    hasError:
      reportedError || wasAborted || malformedEventCount > 0 || isErrorFinishReason(finish_reason),
    model,
    responseContent,
    inference_provider: null,
    finish_reason,
    latency: timing.latency,
    generation_time: timing.generation_time,
    streamed: true,
    cancelled: null,
    status_code: statusCode,
  } satisfies NotYetCostedUsageStats;

  const costs = processGenerateContentUsage(usage, providerMetadata, coreProps, provider);
  return { ...coreProps, ...costs };
}

export function parseGenerateContentMicrodollarUsageFromString(
  fullResponse: string,
  statusCode: number,
  provider: ProviderType,
  metadataCapture?: AiProviderMetadataCapture
): MicrodollarUsageStats {
  const payload: unknown = JSON.parse(fullResponse);
  metadataCapture?.captureVercelMetadata(payload);
  const responseJson = generateContentResponseSchema.parse(payload);
  const usage = responseJson.usageMetadata;
  const providerMetadata = responseJson.provider_metadata ?? null;

  const finish_reason = responseFinishReason(responseJson);
  const coreProps = {
    messageId: responseJson.responseId ?? null,
    hasError: responseJson.error != null || statusCode >= 400 || isErrorFinishReason(finish_reason),
    model: responseJson.modelVersion ?? null,
    responseContent: responseText(responseJson),
    inference_provider: null,
    finish_reason: responseJson.error
      ? (responseJson.error.status ?? finish_reason)
      : finish_reason,
    latency: null,
    generation_time: null,
    streamed: false,
    cancelled: null,
    status_code: statusCode,
  } satisfies NotYetCostedUsageStats;

  if (!usage && !coreProps.hasError) {
    reportCompatHack('non-streamed-response-missing-usage', {
      apiKind: 'generate_content',
      provider,
      model: coreProps.model,
    });
  }

  const costs = processGenerateContentUsage(usage, providerMetadata, coreProps, provider);
  return { ...coreProps, ...costs };
}

export function extractGenerateContentSystemPromptText(
  body: GatewayGenerateContentRequest
): string {
  const parts: unknown = body.systemInstruction?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .map((part: unknown) => (isRecord(part) && typeof part.text === 'string' ? part.text : null))
    .filter(text => text !== null)
    .join('\n');
}

export function extractGenerateContentPromptInfo(body: GatewayGenerateContentRequest): PromptInfo {
  const systemPrompt = extractGenerateContentSystemPromptText(body);
  return {
    system_prompt_length: systemPrompt.length,
    system_prompt_kind: classifySystemPrompt(systemPrompt),
  };
}
