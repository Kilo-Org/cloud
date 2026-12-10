import { NextResponse } from 'next/server';
import { createParser, type EventSourceMessage } from 'eventsource-parser';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import {
  getOutputHeaders,
  wrapInSafeNextResponse,
} from '@kilocode/web-shared/lib/ai-gateway/upstream-response-headers';
import {
  forwardErrorResponse,
  KEEP_ALIVE_COMMENT,
  rewriteJsonResponse,
  rewriteResponseId,
  type ResponseIdRewrite,
} from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.shared';

function serializeEvent(event: EventSourceMessage, data: string) {
  const eventLine = event.event ? 'event: ' + event.event + '\n' : '';
  return (
    eventLine +
    data
      .split('\n')
      .map(line => 'data: ' + line + '\n')
      .join('') +
    '\n'
  );
}

function rewriteEvent(event: EventSourceMessage, responseIds: ResponseIdRewrite) {
  if (event.data === '[DONE]') return serializeEvent(event, event.data);
  let json: unknown;
  try {
    json = JSON.parse(event.data);
  } catch {
    return serializeEvent(event, event.data);
  }
  if (!isRecord(json)) return serializeEvent(event, event.data);
  rewriteResponseId(json, responseIds);
  return serializeEvent(event, JSON.stringify(json));
}

/** Rewrites the events as they arrive, without buffering the stream. */
function rewriteEventStream(body: ReadableStream<Uint8Array>, responseIds: ResponseIdRewrite) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let parser: ReturnType<typeof createParser>;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(controller) {
        parser = createParser({
          onEvent: event => controller.enqueue(encoder.encode(rewriteEvent(event, responseIds))),
          onComment: () => controller.enqueue(encoder.encode(KEEP_ALIVE_COMMENT)),
        });
      },
      transform(chunk) {
        parser.feed(decoder.decode(chunk, { stream: true }));
      },
      flush() {
        // An event left without its trailing blank line when the stream ends is still forwarded.
        parser.feed(decoder.decode() + '\n\n');
      },
    })
  );
}

/**
 * Answers a FIM completion with the usage id as the response id instead of the upstream
 * provider's. A JSON body that is not valid JSON or not an object, a stream event whose data is
 * not a JSON object, and any other content type pass through unchanged. An error response keeps
 * its body but for the response id.
 */
export async function rewriteModelResponse_Fim({
  response,
  responseIds,
}: {
  response: Response;
  responseIds: ResponseIdRewrite;
}): Promise<NextResponse> {
  if (!response.ok) return forwardErrorResponse(response, responseIds);
  const contentType = response.headers.get('content-type');
  if (contentType?.includes('application/json')) {
    return rewriteJsonResponse({
      response,
      headers: getOutputHeaders(response),
      vercelRequestId: null,
      capture: null,
      reasoningEffort: null,
      mutate: body => rewriteResponseId(body, responseIds),
    });
  }
  if (contentType?.includes('text/event-stream') && response.body) {
    return new NextResponse(rewriteEventStream(response.body, responseIds), {
      status: response.status,
      statusText: response.statusText,
      headers: getOutputHeaders(response),
    });
  }
  return wrapInSafeNextResponse(response);
}
