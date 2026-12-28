import type { ProviderResponseTransforms } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { getOutputHeaders } from '@kilocode/web-shared/lib/ai-gateway/upstream-response-headers';
import { isJsonResponseBody } from '@kilocode/web-shared/lib/ai-gateway/processUsage.shared';
import type {
  ChatCompletionChunk,
  OpenRouterUsage,
  VercelProviderMetaData,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import { applyReasoningDetailsResponseTransform } from '@kilocode/web-shared/lib/ai-gateway/reasoning-details-transform';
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

export type RewriteChatCompletionsResponseParams = RewriteResponseParams & {
  responseTransforms: ProviderResponseTransforms | null;
};

/**
 * Mistral omits `type` on tool calls. The AI SDK rejects a tool call that
 * starts (has an `id`) without `type: "function"`.
 */
function addMissingToolCallType(toolCall: { id?: string | null; type?: string | null }) {
  if (typeof toolCall.id === 'string' && (toolCall.type === undefined || toolCall.type === null)) {
    toolCall.type = 'function';
  }
}

export async function rewriteModelResponse_ChatCompletions(
  params: RewriteChatCompletionsResponseParams
) {
  const {
    response,
    usageContext,
    responseIds,
    capture,
    reasoningEffort,
    vercelRequestId,
    responseTransforms,
    streamObserver,
    usageTap,
    requestStartedAt,
  } = params;
  const headers = getOutputHeaders(response);

  if (isJsonResponseBody(headers.get('content-type'), usageContext.isStreaming)) {
    return rewriteJsonResponse<OpenAI.ChatCompletion & ResponseMetadata>({
      response,
      headers,
      vercelRequestId,
      capture,
      reasoningEffort,
      requestStartedAt,
      onJsonParsed: usageTap
        ? (parsed, timing) => usageTap.onJsonResponse(parsed, timing)
        : undefined,
      onReadError: usageTap ? error => usageTap.fail(error) : undefined,
      mutate: json => {
        if (typeof json.id === 'string' && json.id) capture?.setGenerationId(json.id);
        const usage = json.usage as OpenRouterUsage;
        const firstMessage = json.choices?.[0]?.message as
          | (OpenAI.ChatCompletionMessage & ResponseMetadata)
          | undefined;
        const providerMetadata =
          json.provider_metadata ??
          json.providerMetadata ??
          firstMessage?.provider_metadata ??
          firstMessage?.providerMetadata;
        if (usage) {
          rewriteUsage(usage, usageContext, providerMetadata);
        }
        rewriteResponseMetadata(json, usageContext);
        rewriteResponseId(json, responseIds);
        for (const choice of json.choices ?? []) {
          if (choice.message) {
            const message = choice.message as OpenAI.ChatCompletionMessage & ResponseMetadata;
            rewriteResponseMetadata(message, usageContext);
          }
          // Some APIs set null here, which @openrouter/ai-sdk-provider rejects in non-streaming responses
          if (choice.message?.tool_calls === null) {
            delete choice.message.tool_calls;
          }
          for (const toolCall of choice.message?.tool_calls ?? []) {
            addMissingToolCallType(toolCall);
          }
          applyReasoningDetailsResponseTransform(responseTransforms, choice.message);
        }
      },
    });
  }

  let providerMetadata: VercelProviderMetaData | undefined;
  return rewriteSseStream({
    responseParams: params,
    headers,
    kind: 'chat_completions',
    acceptsDone: true,
    onEvent({ event }, { send, captureGenerationId }, parsed) {
      const json = parsed as ChatCompletionChunk & ResponseMetadata;
      if ('error' in json && json.error != null) streamObserver?.onError(json.error);
      else if (event === 'error') streamObserver?.onError(json);
      captureGenerationId(json.id);

      providerMetadata = json.provider_metadata ?? json.providerMetadata ?? providerMetadata;
      for (const choice of json.choices ?? []) {
        // OpenRouter extends OpenAI's finish reasons with mid-generation errors.
        const finishReason: unknown = choice.finish_reason;
        if (finishReason === 'error') {
          streamObserver?.onError('error' in choice ? choice.error : choice);
        }
        const delta = choice.delta as typeof choice.delta & ResponseMetadata;
        if (!delta) {
          continue;
        }
        providerMetadata = delta.provider_metadata ?? delta.providerMetadata ?? providerMetadata;
        rewriteResponseMetadata(delta, usageContext);
        // Some APIs set null here, which is not accepted by OpenCode
        if (delta.role === null) {
          delete delta.role;
        }
        if (delta.tool_calls === null) {
          delete delta.tool_calls;
        }
        for (const toolCall of delta.tool_calls ?? []) {
          // Some APIs set null on argument continuation chunks, which @openrouter/ai-sdk-provider rejects
          if (toolCall.type === null) {
            delete toolCall.type;
          }
          addMissingToolCallType(toolCall);
        }
        applyReasoningDetailsResponseTransform(responseTransforms, delta);
      }

      if (!json.choices) {
        // Some APIs leave this out when returning usage, which is not accepted by OpenCode
        json.choices = [];
      }

      // Vertex managed models attach metadata-only usage to intermediate chunks.
      if (json.usage && typeof json.usage.prompt_tokens !== 'number') {
        delete json.usage;
      }

      if (json.usage) {
        rewriteUsage(json.usage, usageContext, providerMetadata);
      }
      rewriteResponseMetadata(json, usageContext);
      rewriteResponseId(json, responseIds);

      send(json, event);
      return 'error' in json && json.error != null ? 'error' : undefined;
    },
    makeReadError: ({ message, errorType }, generationId) => ({
      ...(generationId ? { id: responseIds.usageId } : {}),
      error: { code: 503, message, type: errorType },
    }),
  });
}
