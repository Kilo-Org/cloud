import { beforeEach, describe, test, expect, jest } from '@jest/globals';
import {
  forwardErrorResponse,
  MAX_RESPONSE_BODY_BYTES,
  MAX_SSE_CAPTURE_BYTES,
  MAX_SSE_EVENT_BYTES,
  readResponseText,
  rewriteErrorBodyIds,
  rewriteJsonResponse,
  rewriteResponseMetadata,
  rewriteSseStream,
  splitResponseForAccounting,
  type RequestLogCapture,
  type ResponseUsageContext,
  type ResponseMetadata,
} from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.shared';

function params(response: Response, mutate: (body: { value?: number }) => void) {
  const capture: RequestLogCapture = {
    setGenerationId: jest.fn(),
    setBody: jest.fn(),
    setReadError: jest.fn(),
  };
  return {
    capture,
    args: {
      response,
      headers: new Headers({ 'content-type': 'application/json', 'x-test': 'kept' }),
      vercelRequestId: null,
      capture,
      reasoningEffort: null,
      mutate,
    },
  };
}

function jsonResponse(text: string, init: ResponseInit = {}) {
  return new Response(text, {
    status: 201,
    statusText: 'Created',
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

function makeCapture() {
  return {
    setGenerationId: jest.fn(),
    setBody: jest.fn(),
    setReadError: jest.fn(),
  };
}

function makeStreamObserver() {
  return { onError: jest.fn(), onReadError: jest.fn(), onCancel: jest.fn() };
}

const sseUsageContext = {
  requested_model: 'openai/gpt-5',
  provider: 'openrouter',
  api_kind: 'chat_completions',
  is_free: true,
  user_byok: false,
  pricing: null,
} satisfies ResponseUsageContext;

function rewriteSse(
  response: Response,
  options: {
    capture?: ReturnType<typeof makeCapture>;
    streamObserver?: ReturnType<typeof makeStreamObserver>;
  } = {}
) {
  const capture = options.capture ?? makeCapture();
  const streamObserver = options.streamObserver ?? makeStreamObserver();
  const result = rewriteSseStream({
    responseParams: {
      response,
      usageContext: sseUsageContext,
      responseIds: { usageId: 'usage-id', onUpstreamId: () => {} },
      capture,
      vercelRequestId: null,
      reasoningEffort: null,
      streamObserver,
    },
    headers: new Headers({ 'content-type': 'text/event-stream', 'x-test': 'kept' }),
    kind: 'chat_completions',
    acceptsDone: true,
    onEvent(_event, writer, json) {
      writer.send(json);
      return undefined;
    },
    makeReadError: ({ message, errorType }) => ({ error: { message, type: errorType } }),
  });
  return { result, capture, streamObserver };
}

async function readStreamText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    text += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function sseDataPayloads(sse: string): unknown[] {
  return sse
    .split('\n')
    .filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice('data: '.length)));
}

function isWellFormedUtf16(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

describe('rewriteJsonResponse', () => {
  test('returns the mutated body with the upstream status and the given headers', async () => {
    const { args, capture } = params(jsonResponse('{"value":1}'), body => {
      body.value = 2;
    });

    const result = await rewriteJsonResponse(args);

    expect(result.status).toBe(201);
    expect(result.statusText).toBe('Created');
    expect(result.headers.get('x-test')).toBe('kept');
    expect(await result.json()).toEqual({ value: 2 });
    expect(capture.setBody).toHaveBeenCalledWith('{"value":1}');
  });

  test.each(['not-json{', ''])('passes the invalid JSON body %j through', async text => {
    const mutate = jest.fn();
    const { args } = params(jsonResponse(text), mutate);

    const result = await rewriteJsonResponse(args);

    expect(result.status).toBe(201);
    expect(await result.text()).toBe(text);
    expect(mutate).not.toHaveBeenCalled();
  });

  test.each(['null', '[{"value":1}]', '"text"', '7', 'false'])(
    'passes the non-object JSON body %s through without mutating it',
    async text => {
      const mutate = jest.fn();
      const { args } = params(jsonResponse(text), mutate);

      const result = await rewriteJsonResponse(args);

      expect(result.status).toBe(201);
      expect(await result.text()).toBe(text);
      expect(mutate).not.toHaveBeenCalled();
    }
  );

  test('ignores a throwing onJsonResponse capture hook', async () => {
    const { args, capture } = params(jsonResponse('{"value":1}'), body => {
      body.value = 2;
    });
    capture.onJsonResponse = () => {
      throw new Error('capture hook failed');
    };

    const result = await rewriteJsonResponse(args);

    expect(result.status).toBe(201);
    expect(await result.json()).toEqual({ value: 2 });
    expect(capture.setBody).toHaveBeenCalledWith('{"value":1}');
  });

  test('returns the read-error response and settles the capture when the body times out', async () => {
    const error = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(error);
      },
    });
    const mutate = jest.fn();
    const { args, capture } = params(
      new Response(body, { headers: { 'content-type': 'application/json' } }),
      mutate
    );

    const result = await rewriteJsonResponse(args);

    expect(result.status).toBe(503);
    expect((await result.json()).error_type).toBe('timeout');
    expect(capture.setReadError).toHaveBeenCalledWith(error);
    expect(capture.setBody).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
  });
});

describe('readResponseText response size limits', () => {
  test('rejects an oversized uncompressed body by Content-Length and cancels the body', async () => {
    const cancel = jest.fn<() => void>();
    const body = new ReadableStream<Uint8Array>({
      start() {},
      cancel,
    });
    const response = new Response(body, {
      headers: {
        'content-type': 'application/json',
        'content-length': String(MAX_RESPONSE_BODY_BYTES + 1),
      },
    });
    const capture = makeCapture();
    const headers = new Headers({ 'content-type': 'application/json', 'x-test': 'kept' });

    const result = await readResponseText(response, headers, null, capture, null);

    expect('errorResponse' in result).toBe(true);
    if (!('errorResponse' in result)) throw new Error('expected an error response');
    expect(result.errorResponse.status).toBe(502);
    expect(result.errorResponse.headers.get('x-test')).toBe('kept');
    expect(await result.errorResponse.json()).toMatchObject({
      error_type: 'response_too_large',
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(capture.setReadError).toHaveBeenCalledTimes(1);
    expect(capture.setBody).not.toHaveBeenCalled();
  });

  test('stops reading a chunked body once the byte limit is exceeded', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    // Keep the stream open past the limit so cancellation reaches the underlying source.
    let remaining = Math.ceil(MAX_RESPONSE_BODY_BYTES / chunk.byteLength) + 10;
    const cancel = jest.fn<() => void>();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (remaining > 0) {
          remaining -= 1;
          controller.enqueue(chunk);
        } else {
          controller.error(new Error('the reader did not stop at the byte limit'));
        }
      },
      cancel,
    });
    const response = new Response(body, {
      headers: { 'content-type': 'application/json' },
    });
    const capture = makeCapture();
    const headers = new Headers({ 'content-type': 'application/json' });

    const result = await readResponseText(response, headers, null, capture, null);

    expect('errorResponse' in result).toBe(true);
    if (!('errorResponse' in result)) throw new Error('expected an error response');
    expect(result.errorResponse.status).toBe(502);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(capture.setReadError).toHaveBeenCalledTimes(1);
    expect(capture.setBody).not.toHaveBeenCalled();
  });

  test('answers an oversized content-length without waiting for a teed sibling branch', async () => {
    const gate = Promise.withResolvers<void>();
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start() {},
        cancel: () => gate.promise,
      }),
      {
        headers: {
          'content-type': 'application/json',
          'content-length': String(MAX_RESPONSE_BODY_BYTES + 1),
        },
      }
    );
    const sibling = response.clone();
    const capture = makeCapture();
    const headers = new Headers({ 'content-type': 'application/json' });

    const result = await readResponseText(response, headers, null, capture, null);

    expect('errorResponse' in result).toBe(true);
    expect(capture.setReadError).toHaveBeenCalledTimes(1);
    gate.resolve();
    await sibling.body?.cancel().catch(() => undefined);
  });

  test('answers an oversized streamed body without waiting for a teed sibling branch', async () => {
    const gate = Promise.withResolvers<void>();
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += 1;
          if (sent > MAX_RESPONSE_BODY_BYTES / chunk.byteLength) {
            controller.enqueue(new Uint8Array([1]));
            controller.close();
            return;
          }
          controller.enqueue(chunk);
        },
        cancel: () => gate.promise,
      }),
      { headers: { 'content-type': 'application/json' } }
    );
    const sibling = response.clone();
    const capture = makeCapture();
    const headers = new Headers({ 'content-type': 'application/json' });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      readResponseText(response, headers, null, capture, null).then(result => ({ result })),
      new Promise<{ timeout: true }>(resolve => {
        timer = setTimeout(() => resolve({ timeout: true }), 100);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);

    expect('result' in outcome && 'errorResponse' in outcome.result).toBe(true);
    expect(capture.setReadError).toHaveBeenCalledTimes(1);
    gate.resolve();
    await sibling.body?.cancel().catch(() => undefined);
  });
});

describe('rewriteSseStream resource bounds', () => {
  test('emits an error event, cancels upstream, and settles capture when an SSE line is too large', async () => {
    const encoder = new TextEncoder();
    const cancel = jest.fn<() => void>();
    const body = 'data: {"ok":true}\n\n' + `data: ${'a'.repeat(MAX_SSE_EVENT_BYTES + 1)}\n\n`;
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(body));
        },
        cancel,
      }),
      { headers: { 'content-type': 'text/event-stream' } }
    );
    const capture = makeCapture();
    const streamObserver = makeStreamObserver();
    const { result } = rewriteSse(upstream, { capture, streamObserver });

    const output = await readStreamText(result);
    const payloads = sseDataPayloads(output);

    expect(payloads.at(-1)).toEqual({
      error: { message: expect.any(String), type: 'response_too_large' },
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(streamObserver.onReadError).toHaveBeenCalledTimes(1);
    expect(streamObserver.onCancel).not.toHaveBeenCalled();
    expect(capture.setReadError).toHaveBeenCalledTimes(1);
    expect(capture.setBody).not.toHaveBeenCalled();
  });

  test('does not let a comment inside a data block reset the event frame limit', async () => {
    const cancel = jest.fn<() => void>();
    const dataLine = `data: ${'a'.repeat(600_000)}\n`;
    const body = `${dataLine}: keepalive\n${dataLine}\n`;
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body));
        },
        cancel,
      }),
      { headers: { 'content-type': 'text/event-stream' } }
    );
    const streamObserver = makeStreamObserver();
    const { result } = rewriteSse(upstream, { streamObserver });

    const output = await readStreamText(result);

    expect(sseDataPayloads(output).at(-1)).toEqual({
      error: { message: expect.any(String), type: 'response_too_large' },
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(streamObserver.onReadError).toHaveBeenCalledTimes(1);
  });

  test('bounds capture by UTF-8 bytes without splitting characters', async () => {
    const pad = '😀'.repeat(40_000);
    const event = `data: {"note":"x","pad":${JSON.stringify(pad)}}\n\n`;
    const eventBytes = new TextEncoder().encode(event).byteLength;
    const eventCount = Math.ceil(MAX_SSE_CAPTURE_BYTES / eventBytes) + 4;
    const upstream = new Response(event.repeat(eventCount), {
      headers: { 'content-type': 'text/event-stream' },
    });
    const capture = makeCapture();
    const { result } = rewriteSse(upstream, { capture });

    const output = await readStreamText(result);
    const captured = capture.setBody.mock.calls[0]?.[0] as string;

    expect(sseDataPayloads(output)).toHaveLength(eventCount);
    expect(capture.setBody).toHaveBeenCalledTimes(1);
    expect(capture.setReadError).not.toHaveBeenCalled();
    const capturedBytes = new TextEncoder().encode(captured).byteLength;
    expect(capturedBytes).toBeLessThanOrEqual(MAX_SSE_CAPTURE_BYTES);
    expect(capturedBytes).toBeGreaterThan(MAX_SSE_CAPTURE_BYTES - 8);
    expect(isWellFormedUtf16(captured)).toBe(true);
  });

  test('stops capturing when a multi-byte character does not fit instead of splicing later chunks', async () => {
    const encoder = new TextEncoder();
    const comment = (length: number) => `: ${'a'.repeat(length)}\n`;
    const prefix = `${comment(100_000)}${comment(MAX_SSE_CAPTURE_BYTES - 9 - 100_000)}: `;
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(prefix));
          controller.enqueue(encoder.encode('😀'));
          controller.enqueue(encoder.encode('\ndata: {"after":true}\n\n'));
          controller.close();
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } }
    );
    const capture = makeCapture();
    const { result } = rewriteSse(upstream, { capture });

    const output = await readStreamText(result);

    expect(encoder.encode(prefix).byteLength).toBe(MAX_SSE_CAPTURE_BYTES - 1);
    expect(sseDataPayloads(output)).toEqual([{ after: true }]);
    expect(capture.setBody).toHaveBeenCalledWith(prefix);
    expect(capture.setReadError).not.toHaveBeenCalled();
  });

  test('keeps capture complete when the upstream yields very small chunks', async () => {
    const encoder = new TextEncoder();
    const body = 'data: {"n":1}\n\n'.repeat(200);
    const chunks = Array.from(body, character => encoder.encode(character));
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } }
    );
    const capture = makeCapture();
    const { result } = rewriteSse(upstream, { capture });

    const output = await readStreamText(result);

    expect(sseDataPayloads(output)).toHaveLength(200);
    expect(capture.setBody).toHaveBeenCalledTimes(1);
    expect(capture.setBody).toHaveBeenCalledWith(body);
    expect(capture.setReadError).not.toHaveBeenCalled();
  });

  test('closes the client stream when reporting an oversized event fails', async () => {
    const upstream = new Response(`data: ${'a'.repeat(MAX_SSE_EVENT_BYTES + 1)}\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    });
    const streamObserver = makeStreamObserver();
    streamObserver.onReadError.mockImplementation(() => {
      throw new Error('observer failed');
    });
    const capture = makeCapture();
    const { result } = rewriteSse(upstream, { capture, streamObserver });

    await expect(readStreamText(result)).rejects.toThrow('observer failed');
    expect(capture.setReadError).toHaveBeenCalledTimes(1);
  });

  test('keeps valid CRLF streams and standalone keep-alive comments intact', async () => {
    const upstream = new Response(
      ': keep-alive\r\n\r\ndata: {"value":1}\r\n\r\ndata: {"value":2}\n\n',
      { headers: { 'content-type': 'text/event-stream' } }
    );
    const capture = makeCapture();
    const { result } = rewriteSse(upstream, { capture });

    const output = await readStreamText(result);

    expect(sseDataPayloads(output)).toEqual([{ value: 1 }, { value: 2 }]);
    expect(capture.setReadError).not.toHaveBeenCalled();
  });

  test('bounds request-log capture without truncating the client stream', async () => {
    const event = `data: ${JSON.stringify({ pad: 'x'.repeat(4096) })}\n\n`;
    const eventCount = Math.ceil(MAX_SSE_CAPTURE_BYTES / event.length) + 20;
    const upstream = new Response(event.repeat(eventCount), {
      headers: { 'content-type': 'text/event-stream' },
    });
    const capture = makeCapture();
    const { result } = rewriteSse(upstream, { capture });

    const output = await readStreamText(result);
    const captured = capture.setBody.mock.calls[0]?.[0] as string;

    expect(sseDataPayloads(output)).toHaveLength(eventCount);
    expect(capture.setReadError).not.toHaveBeenCalled();
    expect(capture.setBody).toHaveBeenCalledTimes(1);
    expect(captured.length).toBeLessThanOrEqual(MAX_SSE_CAPTURE_BYTES);
    expect(captured.length).toBeGreaterThan(0);
  });

  test('does not drain upstream until the client reads and pauses with backpressure', async () => {
    const encoder = new TextEncoder();
    let upstreamPulls = 0;
    const cancel = jest.fn<() => void>();
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          upstreamPulls += 1;
          if (upstreamPulls <= 10) {
            controller.enqueue(encoder.encode(`data: {"n":${upstreamPulls}}\n\n`));
          } else {
            controller.close();
          }
        },
        cancel,
      }),
      { headers: { 'content-type': 'text/event-stream' } }
    );
    const { result } = rewriteSse(upstream);

    await Promise.resolve();
    expect(upstreamPulls).toBeLessThanOrEqual(1);

    const reader = result.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(upstreamPulls).toBeGreaterThan(0);
    expect(upstreamPulls).toBeLessThan(10);

    await reader.cancel();
  });

  test('cancelling the rewritten stream cancels upstream without reporting a read error', async () => {
    const cancel = jest.fn<() => void>();
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start() {},
        cancel,
      }),
      { headers: { 'content-type': 'text/event-stream' } }
    );
    const capture = makeCapture();
    const streamObserver = makeStreamObserver();
    const { result } = rewriteSse(upstream, { capture, streamObserver });

    const reader = result.body!.getReader();
    await reader.cancel();

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(streamObserver.onCancel).toHaveBeenCalledTimes(1);
    expect(streamObserver.onReadError).not.toHaveBeenCalled();
    expect(capture.setReadError).toHaveBeenCalledTimes(1);
    expect(capture.setBody).not.toHaveBeenCalled();
  });

  test('cancelling a teed rewritten stream does not wait for its sibling branch', async () => {
    const gate = Promise.withResolvers<void>();
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start() {},
        cancel: () => gate.promise,
      }),
      { headers: { 'content-type': 'text/event-stream' } }
    );
    const sibling = upstream.clone();
    const { result } = rewriteSse(upstream);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      result
        .body!.getReader()
        .cancel()
        .then(() => 'cancelled' as const),
      new Promise<'timeout'>(resolve => {
        timer = setTimeout(() => resolve('timeout'), 100);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    expect(outcome).toBe('cancelled');

    gate.resolve();
    await sibling.body?.cancel().catch(() => undefined);
  });

  test('cancels an unparseable upstream event so a split accounting branch finishes', async () => {
    const upstream = new Response('data: {not-json}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
    const branches = splitResponseForAccounting(upstream);
    const accountingRead = branches.accounting.text();
    const { result } = rewriteSse(branches.client);
    const clientOutcome = readStreamText(result).then(
      () => 'read',
      () => 'failed'
    );

    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      Promise.all([clientOutcome, accountingRead]),
      new Promise<'timeout'>(resolve => {
        timer = setTimeout(() => resolve('timeout'), 100);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);

    expect(outcome).toEqual(['failed', 'data: {not-json}\n\n']);
  });

  test('releases the upstream reader at a terminal event before a teed sibling settles', async () => {
    const gate = Promise.withResolvers<void>();
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
        },
        cancel: () => gate.promise,
      }),
      { headers: { 'content-type': 'text/event-stream' } }
    );
    const sibling = upstream.clone();
    const { result } = rewriteSse(upstream);

    const output = await readStreamText(result);

    expect(output).toContain('data: [DONE]');
    expect(upstream.body?.locked).toBe(false);
    gate.resolve();
    await sibling.body?.cancel().catch(() => undefined);
  });
});

describe('splitResponseForAccounting', () => {
  const encoder = new TextEncoder();

  function chunkedResponse(upstreamPulls: { count: number }, chunks: string[]) {
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const next = chunks[upstreamPulls.count];
            upstreamPulls.count += 1;
            if (next === undefined) {
              controller.close();
              return;
            }
            controller.enqueue(encoder.encode(next));
          },
        },
        { highWaterMark: 0 }
      ),
      { headers: { 'content-type': 'text/event-stream' } }
    );
  }

  function readAll(response: Response): Promise<string> {
    return response.text();
  }

  test('advances the upstream only while both consumers have a pending read', async () => {
    const upstreamPulls = { count: 0 };
    const chunks = ['one', 'two', 'three'];
    const { client, accounting } = splitResponseForAccounting(
      chunkedResponse(upstreamPulls, chunks)
    );
    const accountingRead = readAll(accounting);
    const clientReader = client.body!.getReader();

    await new Promise(resolve => setTimeout(resolve, 0));
    expect(upstreamPulls.count).toBe(0);

    const first = await clientReader.read();
    const firstText = new TextDecoder().decode(first.value);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(upstreamPulls.count).toBe(1);

    const rest: string[] = [firstText];
    while (true) {
      const { done, value } = await clientReader.read();
      if (done) break;
      rest.push(new TextDecoder().decode(value));
    }
    expect(rest.join('')).toBe(chunks.join(''));
    expect(await accountingRead).toBe(chunks.join(''));
  });

  test('lets the client finish when accounting is abandoned', async () => {
    const upstreamPulls = { count: 0 };
    const chunks = ['one', 'two'];
    const { client, accounting, abandonAccounting } = splitResponseForAccounting(
      chunkedResponse(upstreamPulls, chunks)
    );

    abandonAccounting();

    expect(await readAll(client)).toBe(chunks.join(''));
    expect(upstreamPulls.count).toBe(chunks.length + 1);
    expect(accounting.body).not.toBeNull();
  });

  test('lets accounting finish when the client response is replaced', async () => {
    const upstreamPulls = { count: 0 };
    const chunks = ['one', 'two'];
    const { accounting, abandonClient } = splitResponseForAccounting(
      chunkedResponse(upstreamPulls, chunks)
    );

    const accountingRead = readAll(accounting);
    abandonClient();

    expect(await accountingRead).toBe(chunks.join(''));
    expect(upstreamPulls.count).toBe(chunks.length + 1);
  });

  test('keeps the other branch readable when one consumer cancels', async () => {
    const upstreamPulls = { count: 0 };
    const chunks = ['one', 'two'];
    const { client, accounting } = splitResponseForAccounting(
      chunkedResponse(upstreamPulls, chunks)
    );

    const accountingRead = readAll(accounting);
    await client.body!.cancel();
    expect(client.body!.locked).toBe(false);

    expect(await accountingRead).toBe(chunks.join(''));
  });

  test('keeps both branches readable when one consumer starts reading asynchronously', async () => {
    const upstreamPulls = { count: 0 };
    const chunks = ['one', 'two'];
    const { client, accounting } = splitResponseForAccounting(
      chunkedResponse(upstreamPulls, chunks)
    );

    const accountingRead = Promise.resolve().then(() => accounting.text());
    const clientRead = client.text();

    expect(await clientRead).toBe(chunks.join(''));
    expect(await accountingRead).toBe(chunks.join(''));
  });

  test('does not lock the upstream body until a branch reads', async () => {
    const upstream = chunkedResponse({ count: 0 }, ['one', 'two']);
    const first = splitResponseForAccounting(upstream);
    first.abandonAccounting();

    expect(upstream.body!.locked).toBe(false);

    const second = splitResponseForAccounting(upstream);
    second.abandonAccounting();
    expect(await readAll(second.client)).toBe('onetwo');
    first.abandonClient();
  });

  test('releases a cancelled source reader without waiting for a teed sibling', async () => {
    const gate = Promise.withResolvers<void>();
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start() {},
        cancel: () => gate.promise,
      }),
      { headers: { 'content-type': 'text/event-stream' } }
    );
    const sibling = upstream.clone();
    const { client, accounting } = splitResponseForAccounting(upstream);
    const clientReader = client.body!.getReader();
    const accountingReader = accounting.body!.getReader();
    void clientReader.read().catch(() => undefined);
    void accountingReader.read().catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(upstream.body!.locked).toBe(true);

    await Promise.all([clientReader.cancel(), accountingReader.cancel()]);
    expect(upstream.body!.locked).toBe(false);

    gate.resolve();
    await sibling.body?.cancel().catch(() => undefined);
  });
});

describe('rewriteErrorBodyIds', () => {
  const upstreamIds: string[] = [];
  const ids = {
    usageId: '019e0000-0000-7000-8000-000000000001',
    onUpstreamId: (id: string) => upstreamIds.push(id),
  };

  beforeEach(() => {
    upstreamIds.length = 0;
  });

  test('replaces the id and drops the Vercel copies of it', () => {
    const body = {
      id: 'gen-upstream',
      generationId: 'gen-upstream',
      provider_metadata: { gateway: { generationId: 'gen-upstream' } },
      providerMetadata: { gateway: { generationId: 'gen-upstream' } },
      error: { message: 'nope' },
    };
    rewriteErrorBodyIds(body, ids);
    expect(body).toEqual({ id: ids.usageId, error: { message: 'nope' } });
    expect(upstreamIds).toEqual(['gen-upstream']);
  });

  test.each([
    ['provider_metadata', { provider_metadata: { gateway: { generationId: 'gen-vercel' } } }],
    ['providerMetadata', { providerMetadata: { gateway: { generationId: 'gen-vercel' } } }],
    ['generationId', { generationId: 'gen-vercel' }],
  ])('archives the id of %s when the body has no id, and adds none', (_name, fields) => {
    const body = { error: { message: 'nope' }, ...fields };
    rewriteErrorBodyIds(body, ids);
    expect(body).toEqual({ error: { message: 'nope' } });
    expect(upstreamIds).toEqual(['gen-vercel']);
  });

  test('prefers the top-level id over the metadata id', () => {
    rewriteErrorBodyIds(
      { id: 'gen-top', provider_metadata: { gateway: { generationId: 'gen-vercel' } } },
      ids
    );
    expect(upstreamIds).toEqual(['gen-top']);
  });

  test.each([{}, { provider_metadata: 'x' }, { provider_metadata: { gateway: null } }])(
    'archives nothing for %j',
    fields => {
      const body = { ...fields };
      rewriteErrorBodyIds(body, ids);
      expect(body).toEqual({});
      expect(upstreamIds).toEqual([]);
    }
  );
});

describe('forwardErrorResponse', () => {
  const ids = { usageId: 'usage-id', onUpstreamId: jest.fn() };

  test('removes the upstream id copies of a JSON error body, keeping status and headers', async () => {
    const forwarded = await forwardErrorResponse(
      new Response(
        JSON.stringify({
          id: 'gen-upstream',
          generationId: 'gen-upstream',
          provider_metadata: { gateway: { generationId: 'gen-upstream' } },
          error: 'nope',
        }),
        { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '3' } }
      ),
      ids
    );
    expect(forwarded.status).toBe(429);
    expect(forwarded.headers.get('retry-after')).toBe('3');
    expect(await forwarded.json()).toEqual({ id: 'usage-id', error: 'nope' });
  });

  test('passes a body that is not a JSON object through', async () => {
    const forwarded = await forwardErrorResponse(
      new Response('[{"generationId":"gen"}]', {
        status: 500,
        headers: { 'content-type': 'application/json' },
      }),
      ids
    );
    expect(await forwarded.text()).toBe('[{"generationId":"gen"}]');
  });
});

describe('rewriteResponseMetadata', () => {
  const context = {
    requested_model: 'openai/gpt-5',
    provider: 'openrouter',
    api_kind: 'chat_completions',
    is_free: false,
    user_byok: false,
    pricing: null,
  } satisfies ResponseUsageContext;

  test.each([
    ['provider_metadata', { provider_metadata: { gateway: { cost: '0.25' } } }],
    ['providerMetadata', { providerMetadata: { gateway: { cost: '0.25' } } }],
  ] as const)(
    'strips the %s metadata and generationId, rewrites the model, and does not log',
    (_name, fields) => {
      const debug = jest.spyOn(console, 'debug').mockImplementation(() => {});
      try {
        const value: ResponseMetadata = {
          model: 'upstream/model',
          generationId: 'gen-upstream',
          ...fields,
        };

        rewriteResponseMetadata(value, context);

        expect(value).toEqual({ model: context.requested_model });
        expect(debug).not.toHaveBeenCalled();
      } finally {
        debug.mockRestore();
      }
    }
  );

  test('keeps an exempt model while stripping provider metadata and generationId', () => {
    const value: ResponseMetadata = {
      model: 'upstream/model',
      generationId: 'gen-upstream',
      provider_metadata: { gateway: { cost: '0.25' } },
      providerMetadata: { gateway: { cost: '0.25' } },
    };

    rewriteResponseMetadata(value, { ...context, requested_model: 'openrouter/auto' });

    expect(value).toEqual({ model: 'upstream/model' });
  });
});
