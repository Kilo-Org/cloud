import { getOutputHeaders } from '@kilocode/web-shared/lib/ai-gateway/upstream-response-headers';
import { isJsonResponseBody } from '@kilocode/web-shared/lib/ai-gateway/processUsage.shared';
import {
  rewriteJsonResponse,
  rewriteSseStream,
  rewriteResponseId,
  rewriteResponseMetadata,
  rewriteUsage,
  type ResponseMetadata,
  type ResponseUsage,
  type RewriteResponseParams,
} from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.shared';
import type Anthropic from '@anthropic-ai/sdk';

type MessagesApiUsage = ResponseUsage & Anthropic.Messages.MessageDeltaUsage;

type MessagesApiMessageStart = {
  type: 'message_start';
  message: Anthropic.Messages.Message & ResponseMetadata & { usage: MessagesApiUsage };
} & ResponseMetadata;

type MessagesApiMessageDelta = {
  type: 'message_delta';
  usage: MessagesApiUsage;
  delta: Anthropic.Messages.MessageDeltaEvent['delta'];
};

type MessagesApiError = {
  type: 'error';
  error: unknown;
};

export async function rewriteModelResponse_Messages(params: RewriteResponseParams) {
  const {
    response,
    usageContext,
    responseIds,
    capture,
    reasoningEffort,
    vercelRequestId,
    streamObserver,
  } = params;
  const headers = getOutputHeaders(response);

  if (isJsonResponseBody(headers.get('content-type'), usageContext.isStreaming)) {
    return rewriteJsonResponse<
      Anthropic.Messages.Message & ResponseMetadata & { usage?: MessagesApiUsage }
    >({
      response,
      headers,
      vercelRequestId,
      capture,
      reasoningEffort,
      mutate: json => {
        if (typeof json.id === 'string' && json.id) capture?.setGenerationId(json.id);
        if (json.usage) {
          rewriteUsage(json.usage, usageContext, json.provider_metadata ?? json.providerMetadata);
        }
        rewriteResponseMetadata(json, usageContext);
        rewriteResponseId(json, responseIds);
      },
    });
  }

  let startUsage: ResponseUsage | undefined;
  let providerMetadata: ResponseMetadata['provider_metadata'];
  return rewriteSseStream({
    responseParams: params,
    headers,
    kind: 'messages',
    acceptsDone: true,
    onEvent({ event }, { send, captureGenerationId }, parsed) {
      const json = parsed as (
        | MessagesApiMessageStart
        | MessagesApiMessageDelta
        | MessagesApiError
        | Anthropic.Messages.MessageStreamEvent
      ) &
        ResponseMetadata;

      if (json.type === 'error' && json.error != null) streamObserver?.onError(json.error);
      if (json.type === 'message_start') {
        const e = json as MessagesApiMessageStart;
        providerMetadata =
          e.message.provider_metadata ?? e.message.providerMetadata ?? providerMetadata;
        captureGenerationId(e.message.id);
        if (e.message.usage) {
          startUsage = { ...e.message.usage };
          rewriteUsage(e.message.usage, usageContext, providerMetadata);
        }
        rewriteResponseMetadata(e.message, usageContext);
        rewriteResponseId(e.message, responseIds);
      }

      if (json.type === 'message_delta') {
        const e = json as MessagesApiMessageDelta;
        providerMetadata = json.provider_metadata ?? json.providerMetadata ?? providerMetadata;
        if (e.usage) {
          rewriteUsage(e.usage, usageContext, providerMetadata, startUsage);
        }
      }
      rewriteResponseMetadata(json, usageContext);

      send(json, event);
      return json.type === 'message_stop' || json.type === 'error' ? json.type : undefined;
    },
    readErrorEventName: 'error',
    makeReadError: ({ message, errorType }, generationId) => ({
      ...(generationId ? { id: responseIds.usageId } : {}),
      type: 'error',
      error: { type: 'api_error', message, error_type: errorType },
    }),
  });
}
