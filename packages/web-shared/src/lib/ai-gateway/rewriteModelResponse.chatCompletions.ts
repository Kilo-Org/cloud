import type { ProviderResponseTransforms } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { getOutputHeaders } from '@kilocode/web-shared/lib/ai-gateway/upstream-response-headers';
import type {
  ChatCompletionChunk,
  OpenRouterUsage,
  VercelProviderMetaData,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { applyReasoningDetailsResponseTransform } from '@kilocode/web-shared/lib/ai-gateway/reasoning-details-transform';
import {
  createStreamProgressLogger,
  KEEP_ALIVE_COMMENT,
  logTerminalStreamEvent,
  partialCapturedBody,
  rewriteJsonResponse,
  rewriteSseStream,
  rewriteUsage,
  rewriteResponseId,
  rewriteResponseMetadata,
  startFirstByteKeepAlive,
  type FirstByteKeepAlive,
  type ResponseMetadata,
  type RewriteResponseParams,
} from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.shared';
import type { EventSourceMessage } from 'eventsource-parser';
import { createParser } from 'eventsource-parser';
import { NextResponse } from 'next/server';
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

export async function rewriteModelResponse_ChatCompletions({
  response,
  usageContext,
  responseIds,
  capture,
  reasoningEffort,
  vercelRequestId,
  responseTransforms,
  streamObserver,
  keepAliveUntilFirstByte,
}: RewriteChatCompletionsResponseParams) {
  const headers = getOutputHeaders(response);

  if (headers.get('content-type')?.includes('application/json')) {
    return rewriteJsonResponse<OpenAI.ChatCompletion & ResponseMetadata>({
      response,
      headers,
      vercelRequestId,
      capture,
      reasoningEffort,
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

  // Accumulate the raw upstream text for request logging while the stream is
  // being processed anyway, so it doesn't have to be processed a second time.
  // Shared with the stream's cancel() callback so a client disconnect still
  // logs the partially received response body.
  const capturedChunks: string[] | null = capture ? [] : null;
  let keepAlive: FirstByteKeepAlive | null = null;
  const stream = new ReadableStream<string>({
    async start(streamController) {
      const reader = response.body?.getReader();
      if (!reader) {
        streamController.close();
        capture?.setBody('');
        return;
      }
      keepAlive = startFirstByteKeepAlive(streamController, {
        enabled: keepAliveUntilFirstByte,
        response,
      });
      const controller = keepAlive?.output ?? streamController;

      let doneReceived = false;
      let terminalEventReceived = false;
      let generationId: string | undefined;
      let providerMetadata: VercelProviderMetaData | undefined;
      const progress = createStreamProgressLogger();
      const parser = createParser({
        onEvent(event: EventSourceMessage) {
          if (doneReceived || terminalEventReceived) {
            return;
          }
          progress.eventProcessed();
          if (event.data === '[DONE]') {
            logTerminalStreamEvent('chat_completions', event.data, generationId, vercelRequestId);
            doneReceived = true;
            return;
          }
          const json = JSON.parse(event.data) as ChatCompletionChunk & ResponseMetadata;
          if ('error' in json && json.error != null) streamObserver?.onError(json.error);
          else if (event.event === 'error') streamObserver?.onError(json);
          if (generationId === undefined && json.id) {
            generationId = json.id;
            capture?.setGenerationId(generationId);
            logExceptInTest('[rewriteModelResponse] received generation ID', {
              kind: 'chat_completions',
              generationId,
            });
          }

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
            providerMetadata =
              delta.provider_metadata ?? delta.providerMetadata ?? providerMetadata;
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

          const eventLine = event.event ? 'event: ' + event.event + '\n' : '';
          controller.enqueue(eventLine + 'data: ' + JSON.stringify(json) + '\n\n');
          terminalEventReceived = 'error' in json && json.error != null;
          if (terminalEventReceived) {
            logTerminalStreamEvent('chat_completions', 'error', generationId, vercelRequestId);
          }
        },
        onComment() {
          if (doneReceived || terminalEventReceived) {
            return;
          }
          controller.enqueue(KEEP_ALIVE_COMMENT);
        },
      });

      await rewriteSseStream(
        reader,
        parser,
        controller,
        () => doneReceived,
        () => doneReceived || terminalEventReceived,
        responseReadError =>
          'data: ' +
          JSON.stringify({
            ...(generationId ? { id: responseIds.usageId } : {}),
            error: {
              code: 503,
              message: responseReadError.message,
              type: responseReadError.errorType,
            },
          }) +
          '\n\n',
        () => progress.stop(),
        vercelRequestId,
        capture,
        capturedChunks,
        reasoningEffort,
        keepAlive,
        streamObserver
      );
    },
    cancel() {
      streamObserver?.onCancel();
      keepAlive?.stop();
      capture?.setReadError(
        new Error('response stream was cancelled'),
        partialCapturedBody(capturedChunks)
      );
    },
  });

  return new NextResponse(stream, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
