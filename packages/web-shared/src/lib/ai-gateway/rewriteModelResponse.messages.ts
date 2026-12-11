import { getOutputHeaders } from '@kilocode/web-shared/lib/ai-gateway/upstream-response-headers';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  compatHackResponseDetails,
  createResponseCompatHackReporter,
  createStreamProgressLogger,
  KEEP_ALIVE_COMMENT,
  logTerminalStreamEvent,
  partialCapturedBody,
  rewriteJsonResponse,
  rewriteSseStream,
  rewriteResponseId,
  rewriteResponseMetadata,
  rewriteUsage,
  startFirstByteKeepAlive,
  type FirstByteKeepAlive,
  type ResponseMetadata,
  type ResponseUsage,
  type RewriteResponseParams,
} from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.shared';
import type { EventSourceMessage } from 'eventsource-parser';
import { createParser } from 'eventsource-parser';
import { NextResponse } from 'next/server';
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

export async function rewriteModelResponse_Messages({
  response,
  usageContext,
  responseIds,
  capture,
  reasoningEffort,
  vercelRequestId,
  keepAliveUntilFirstByte,
}: RewriteResponseParams) {
  const headers = getOutputHeaders(response);

  if (headers.get('content-type')?.includes('application/json')) {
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
      let startUsage: ResponseUsage | undefined;
      let providerMetadata: ResponseMetadata['provider_metadata'];
      const progress = createStreamProgressLogger();
      const reportHack = createResponseCompatHackReporter(
        compatHackResponseDetails(usageContext, true)
      );
      const parser = createParser({
        onEvent(event: EventSourceMessage) {
          if (doneReceived || terminalEventReceived) {
            return;
          }
          progress.eventProcessed();
          if (event.data === '[DONE]') {
            logTerminalStreamEvent('messages', event.data, generationId, vercelRequestId);
            doneReceived = true;
            return;
          }
          const json = JSON.parse(event.data) as (
            | MessagesApiMessageStart
            | MessagesApiMessageDelta
            | MessagesApiError
            | Anthropic.Messages.MessageStreamEvent
          ) &
            ResponseMetadata;

          if (json.type === 'message_start') {
            const e = json as MessagesApiMessageStart;
            providerMetadata =
              e.message.provider_metadata ?? e.message.providerMetadata ?? providerMetadata;
            if (generationId === undefined && e.message.id) {
              generationId = e.message.id;
              capture?.setGenerationId(generationId);
              logExceptInTest('[rewriteModelResponse] received generation ID', {
                kind: 'messages',
                generationId,
              });
            }
            if (e.message.usage) {
              startUsage = { ...e.message.usage };
              rewriteUsage(e.message.usage, usageContext, providerMetadata, undefined, reportHack);
            }
            rewriteResponseMetadata(e.message, usageContext);
            rewriteResponseId(e.message, responseIds);
          }

          if (json.type === 'message_delta') {
            const e = json as MessagesApiMessageDelta;
            providerMetadata = json.provider_metadata ?? json.providerMetadata ?? providerMetadata;
            if (e.usage) {
              rewriteUsage(e.usage, usageContext, providerMetadata, startUsage, reportHack);
            }
          }
          rewriteResponseMetadata(json, usageContext);

          const eventLine = event.event ? 'event: ' + event.event + '\n' : '';
          controller.enqueue(eventLine + 'data: ' + JSON.stringify(json) + '\n\n');
          terminalEventReceived = json.type === 'message_stop' || json.type === 'error';
          if (terminalEventReceived) {
            logTerminalStreamEvent('messages', json.type, generationId, vercelRequestId);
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
          'event: error\n' +
          'data: ' +
          JSON.stringify({
            ...(generationId ? { id: responseIds.usageId } : {}),
            type: 'error',
            error: {
              type: 'api_error',
              message: responseReadError.message,
              error_type: responseReadError.errorType,
            },
          }) +
          '\n\n',
        () => progress.stop(),
        vercelRequestId,
        capture,
        capturedChunks,
        reasoningEffort,
        keepAlive
      );
    },
    cancel() {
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
