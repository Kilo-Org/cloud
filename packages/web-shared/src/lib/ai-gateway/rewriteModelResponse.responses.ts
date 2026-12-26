import { getOutputHeaders } from '@kilocode/web-shared/lib/ai-gateway/upstream-response-headers';
import { isJsonResponseBody } from '@kilocode/web-shared/lib/ai-gateway/processUsage.shared';
import { OPENAI_CHATGPT_PROVIDER_ID } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/provider-id';
import {
  ChatGptSharingLimitCodeSchema,
  type ChatGptSharingLimitCode,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/usage-limit';
import type { UpstreamStreamError } from '@kilocode/web-shared/lib/ai-gateway/processUsage.shared';
import type { OpenRouterUsage } from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import {
  rewriteJsonResponse,
  rewriteSseStream,
  rewriteUsage,
  rewriteResponseId,
  rewriteResponseMetadata,
  type ResponseMetadata,
  type RewriteResponseParams,
} from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.shared';
import type OpenAI from 'openai';

type ResponsesApiEvent = {
  type: string;
  sequence_number?: number;
  code?: OpenAI.Responses.ResponseErrorEvent['code'];
  message?: OpenAI.Responses.ResponseErrorEvent['message'];
  error?: UpstreamStreamError | null;
  response?: OpenAI.Responses.Response & ResponseMetadata & { usage?: OpenRouterUsage | null };
  item?: unknown;
} & ResponseMetadata;

// Bedrock mantle names completed output item IDs `item_id` instead of `id`.
function restoreResponsesOutputItemId(item: unknown) {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return;
  if (!('id' in item) && 'item_id' in item && typeof item.item_id === 'string') {
    Object.assign(item, { id: item.item_id });
  }
}

export async function rewriteModelResponse_Responses(
  params: RewriteResponseParams & { onUpstreamErrorCode?: (code: ChatGptSharingLimitCode) => void }
) {
  const {
    response,
    usageContext,
    responseIds,
    capture,
    reasoningEffort,
    vercelRequestId,
    streamObserver,
    onUpstreamErrorCode,
  } = params;
  const headers = getOutputHeaders(response);
  function captureErrorCode(value: UpstreamStreamError['code']) {
    if (usageContext.provider !== OPENAI_CHATGPT_PROVIDER_ID) return;
    const code = ChatGptSharingLimitCodeSchema.safeParse(value);
    if (code.success) onUpstreamErrorCode?.(code.data);
  }

  if (isJsonResponseBody(headers.get('content-type'), usageContext.isStreaming)) {
    return rewriteJsonResponse<
      OpenAI.Responses.Response & ResponseMetadata & { usage?: OpenRouterUsage | null }
    >({
      response,
      headers,
      vercelRequestId,
      capture,
      reasoningEffort,
      mutate: json => {
        if (json.status === 'failed' || json.status == null) captureErrorCode(json.error?.code);
        if (typeof json.id === 'string' && json.id) capture?.setGenerationId(json.id);
        if (json.usage) {
          rewriteUsage(json.usage, usageContext, json.provider_metadata ?? json.providerMetadata);
        }
        rewriteResponseMetadata(json, usageContext);
        rewriteResponseId(json, responseIds);
        for (const item of Array.isArray(json.output) ? json.output : []) {
          restoreResponsesOutputItemId(item);
        }
      },
    });
  }

  let providerMetadata: ResponseMetadata['provider_metadata'];
  let nextSequenceNumber = 0;
  return rewriteSseStream({
    responseParams: params,
    headers,
    kind: 'responses',
    acceptsDone: true,
    onEvent({ event }, { send, captureGenerationId }, parsed) {
      const json = parsed as ResponsesApiEvent;
      // The rewrite stops at the first terminal event, which can precede response.failed.
      if (json.type === 'error') {
        if (json.error != null || json.code != null || json.message != null) {
          streamObserver?.onError(json.error ?? json);
        }
        captureErrorCode(json.error?.code ?? json.code);
      }
      if (json.type === 'response.failed') {
        streamObserver?.onError(json.response?.error);
        captureErrorCode(json.response?.error?.code);
      }
      if (json.sequence_number !== undefined) {
        nextSequenceNumber = Math.max(nextSequenceNumber, json.sequence_number + 1);
      }
      restoreResponsesOutputItemId(json.item);
      for (const item of json.response?.output ?? []) {
        restoreResponsesOutputItemId(item);
      }
      if (json.response) {
        providerMetadata =
          json.response.provider_metadata ?? json.response.providerMetadata ?? providerMetadata;
        captureGenerationId(json.response.id);
        if (json.response.usage) {
          rewriteUsage(json.response.usage, usageContext, providerMetadata);
        }
        rewriteResponseMetadata(json.response, usageContext);
        rewriteResponseId(json.response, responseIds);
      }
      rewriteResponseMetadata(json, usageContext);
      send(json, event);
      if (
        json.type === 'response.completed' ||
        json.type === 'response.incomplete' ||
        json.type === 'response.failed' ||
        json.type === 'error'
      ) {
        return json.type;
      }
      return undefined;
    },
    readErrorEventName: 'error',
    makeReadError: ({ message, errorType }, generationId) => ({
      ...(generationId ? { id: responseIds.usageId } : {}),
      type: 'error',
      sequence_number: nextSequenceNumber,
      error: {
        type: errorType,
        code: errorType === 'timeout' ? '504' : '503',
        message,
      },
    }),
  });
}
