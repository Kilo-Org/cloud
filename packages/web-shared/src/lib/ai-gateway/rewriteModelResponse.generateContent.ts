import { getOutputHeaders } from '@kilocode/web-shared/lib/ai-gateway/upstream-response-headers';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { isModelRewriteExempt } from '@kilocode/web-shared/lib/ai-gateway/model-rewrite-exempt';
import {
  getGenerateContentTokens,
  type GenerateContentTokenCounts,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.generateContent';
import {
  createStreamProgressLogger,
  KEEP_ALIVE_COMMENT,
  logTerminalStreamEvent,
  partialCapturedBody,
  rewriteJsonResponse,
  rewriteSseStream,
  rewriteResponseMetadata,
  rewriteUsageFromTokens,
  startFirstByteKeepAlive,
  type FirstByteKeepAlive,
  type ResponseIdRewrite,
  type ResponseMetadata,
  type ResponseUsage,
  type ResponseUsageContext,
  type RewriteResponseParams,
} from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.shared';
import type { EventSourceMessage } from 'eventsource-parser';
import { createParser } from 'eventsource-parser';
import { NextResponse } from 'next/server';

type GenerateContentBody = ResponseMetadata & {
  responseId?: unknown;
  modelVersion?: unknown;
  usageMetadata?: ResponseUsage & GenerateContentTokenCounts;
  error?: unknown;
};

function rewriteGenerateContentResponseId(body: GenerateContentBody, ids: ResponseIdRewrite) {
  if (typeof body.responseId !== 'string' || body.responseId === '') return;
  ids.onUpstreamId(body.responseId);
  body.responseId = ids.usageId;
}

function rewriteGenerateContentBody(
  body: GenerateContentBody,
  usageContext: ResponseUsageContext,
  responseIds: ResponseIdRewrite
) {
  if (body.usageMetadata) {
    rewriteUsageFromTokens({
      usage: body.usageMetadata,
      context: usageContext,
      providerMetadata: undefined,
      tokens: getGenerateContentTokens(body.usageMetadata),
      preferVercelCost: false,
    });
  }
  if (body.modelVersion !== undefined && !isModelRewriteExempt(usageContext.requested_model)) {
    body.modelVersion = usageContext.requested_model;
  }
  rewriteResponseMetadata(body, usageContext);
  rewriteGenerateContentResponseId(body, responseIds);
}

export async function rewriteModelResponse_GenerateContent({
  response,
  usageContext,
  responseIds,
  capture,
  reasoningEffort,
  vercelRequestId,
  streamObserver,
  keepAliveUntilFirstByte,
}: RewriteResponseParams) {
  const headers = getOutputHeaders(response);

  if (headers.get('content-type')?.includes('application/json')) {
    return rewriteJsonResponse<GenerateContentBody>({
      response,
      headers,
      vercelRequestId,
      capture,
      reasoningEffort,
      mutate: json => {
        if (typeof json.responseId === 'string' && json.responseId) {
          capture?.setGenerationId(json.responseId);
        }
        rewriteGenerateContentBody(json, usageContext, responseIds);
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

      // Gemini streams have no [DONE] sentinel: the stream ends, or an error event ends it.
      const doneReceived = false;
      let terminalEventReceived = false;
      let generationId: string | undefined;
      const progress = createStreamProgressLogger();
      const parser = createParser({
        onEvent(event: EventSourceMessage) {
          if (terminalEventReceived) {
            return;
          }
          progress.eventProcessed();
          const json = JSON.parse(event.data) as GenerateContentBody;
          if (json.error != null) streamObserver?.onError(json.error);

          if (
            generationId === undefined &&
            typeof json.responseId === 'string' &&
            json.responseId
          ) {
            generationId = json.responseId;
            capture?.setGenerationId(generationId);
            logExceptInTest('[rewriteModelResponse] received generation ID', {
              kind: 'generate_content',
              generationId,
            });
          }
          rewriteGenerateContentBody(json, usageContext, responseIds);

          controller.enqueue('data: ' + JSON.stringify(json) + '\n\n');
          terminalEventReceived = json.error != null;
          if (terminalEventReceived) {
            logTerminalStreamEvent('generate_content', 'error', generationId, vercelRequestId);
          }
        },
        onComment() {
          if (terminalEventReceived) {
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
        () => terminalEventReceived,
        responseReadError =>
          'data: ' +
          JSON.stringify({
            error: {
              code: 503,
              message: responseReadError.message,
              status: 'UNAVAILABLE',
              error_type: responseReadError.errorType,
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
