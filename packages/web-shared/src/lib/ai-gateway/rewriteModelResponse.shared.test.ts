import { beforeEach, describe, test, expect, jest } from '@jest/globals';
import {
  FIRST_BYTE_KEEP_ALIVE_INTERVAL_MS,
  KEEP_ALIVE_COMMENT,
  MAX_CAPTURED_STREAM_BYTES,
  MAX_JSON_RESPONSE_BYTES,
  MAX_SSE_EVENT_BYTES,
  forwardErrorResponse,
  readResponseText,
  rewriteErrorBodyIds,
  rewriteJsonResponse,
  rewriteResponseMetadata,
  rewriteSseStream,
  startFirstByteKeepAlive,
  type RequestLogCapture,
  type ResponseUsageContext,
  type ResponseMetadata,
  type StreamObserver,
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

function sseResponse(body: ReadableStream<Uint8Array>): Response {
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function rewriteTestSse(
  response: Response,
  options: {
    capture?: RequestLogCapture;
    streamObserver?: StreamObserver;
    onEvent?: (
      event: unknown,
      writer: { send: (data: unknown, eventName?: string) => void },
      json: unknown
    ) => string | undefined;
  } = {}
) {
  return rewriteSseStream({
    responseParams: {
      response,
      vercelRequestId: null,
      capture: options.capture ?? null,
      reasoningEffort: null,
      usageContext: {
        requested_model: 'upstream-model',
        provider: 'openrouter',
        is_free: true,
        pricing: null,
        user_byok: false,
        api_kind: 'chat_completions',
      },
      responseIds: {
        usageId: '00000000-0000-7000-8000-000000000001',
        onUpstreamId: () => {},
      },
      ...(options.streamObserver ? { streamObserver: options.streamObserver } : {}),
    },
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    kind: 'chat_completions',
    acceptsDone: false,
    onEvent:
      options.onEvent ??
      ((
        _event: unknown,
        writer: { send: (data: unknown, eventName?: string) => void },
        json: unknown
      ) => {
        writer.send(json);
        return undefined;
      }),
    makeReadError: ({ message, errorType }) => ({ error: { message, error_type: errorType } }),
  });
}

function makeStreamObserver(): StreamObserver {
  return { onError: jest.fn(), onReadError: jest.fn(), onCancel: jest.fn() };
}

async function readOutput(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let out = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    out += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
  }
  out += decoder.decode();
  return out;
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

describe('readResponseText', () => {
  test('cancels an oversized JSON response and returns a bounded 502 error', async () => {
    const cancel = jest.fn(() => {});
    const capture = params(jsonResponse(''), () => {}).capture;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_JSON_RESPONSE_BYTES + 1));
      },
      cancel,
    });
    const headers = new Headers({ 'x-test': 'kept' });

    const result = await readResponseText(
      new Response(body, { headers: { 'content-type': 'application/json' } }),
      headers,
      null,
      capture,
      null
    );

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(capture.setReadError).toHaveBeenCalledTimes(1);
    expect(capture.setBody).not.toHaveBeenCalled();
    if (!('errorResponse' in result)) throw new Error('expected an error response');
    expect(result.errorResponse.status).toBe(502);
    expect(result.errorResponse.headers.get('x-test')).toBe('kept');
    expect(await result.errorResponse.json()).toEqual({
      error: expect.stringContaining('maximum allowed size'),
      error_type: 'upstream_response_too_large',
      message: expect.stringContaining('maximum allowed size'),
    });
  });

  test('returns the bounded 502 without waiting for a pending upstream cancellation', async () => {
    let releaseCancel!: () => void;
    const cancelPending = new Promise<void>(resolve => {
      releaseCancel = resolve;
    });
    const cancel = jest.fn(() => cancelPending);
    const capture = params(jsonResponse(''), () => {}).capture;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_JSON_RESPONSE_BYTES + 1));
      },
      cancel,
    });

    const result = await Promise.race([
      readResponseText(
        new Response(body, { headers: { 'content-type': 'application/json' } }),
        new Headers(),
        null,
        capture,
        null
      ),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('readResponseText waited for cancellation')), 1000);
      }),
    ]);

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(capture.setReadError).toHaveBeenCalledTimes(1);
    if (!('errorResponse' in result)) throw new Error('expected an error response');
    expect(result.errorResponse.status).toBe(502);
    releaseCancel();
  });
});

describe('rewriteSseStream', () => {
  test('cancels an oversized SSE event, settles capture, and emits a structured error event', async () => {
    const capture = params(jsonResponse(''), () => {}).capture;
    const streamObserver = makeStreamObserver();
    const upstreamCancel = jest.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new Uint8Array(MAX_SSE_EVENT_BYTES + 1).fill(0x61) // 'a', no event boundary
        );
      },
      cancel: upstreamCancel,
    });

    const result = rewriteTestSse(sseResponse(body), { capture, streamObserver });
    const output = await readOutput(result);

    expect(upstreamCancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
    expect(capture.setReadError).toHaveBeenCalledTimes(1);
    expect(capture.setBody).not.toHaveBeenCalled();
    expect(streamObserver.onReadError).toHaveBeenCalledTimes(1);
    expect(streamObserver.onCancel).not.toHaveBeenCalled();
    expect(JSON.parse(output.trim().slice('data: '.length))).toEqual({
      error: {
        message: expect.stringContaining('maximum allowed size'),
        error_type: 'upstream_response_too_large',
      },
    });
  }, 20_000);

  test('does not wait for a pending upstream cancellation after a terminal event', async () => {
    const encoder = new TextEncoder();
    const upstreamCancel = jest.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"terminal":true}\n\n'));
      },
      cancel: upstreamCancel,
    });
    const capture = params(jsonResponse(''), () => {}).capture;

    const result = rewriteTestSse(sseResponse(body), {
      capture,
      onEvent: (_event, writer, json) => {
        writer.send(json);
        return 'terminal';
      },
    });
    await Promise.race([
      readOutput(result),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('stream waited for upstream cancellation')), 1000);
      }),
    ]);

    expect(upstreamCancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
    expect(capture.setBody).toHaveBeenCalledTimes(1);
  });

  test('cancels upstream when an unexpected stream error ends the rewrite', async () => {
    const encoder = new TextEncoder();
    const upstreamCancel = jest.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {not-json}\n\n'));
      },
      cancel: upstreamCancel,
    });

    const result = rewriteTestSse(sseResponse(body));
    const reader = result.body!.getReader();
    await Promise.race([
      expect(reader.read()).rejects.toBeInstanceOf(SyntaxError),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('stream waited for upstream cancellation')), 1000);
      }),
    ]);

    expect(upstreamCancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  test('rejects a complete oversized event whose closing bytes arrive in the next slice', async () => {
    const encoder = new TextEncoder();
    const prefix = encoder.encode('data: {"a":"');
    const suffix = encoder.encode('"}\n\n');
    const first = new Uint8Array(MAX_SSE_EVENT_BYTES);
    first.set(prefix);
    first.fill(0x61, prefix.byteLength);
    const upstreamCancel = jest.fn(() => {});
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(first);
        controller.enqueue(suffix);
      },
      cancel: upstreamCancel,
    });
    const capture = params(jsonResponse(''), () => {}).capture;

    const result = rewriteTestSse(sseResponse(body), { capture });
    const output = await readOutput(result);

    expect(upstreamCancel).toHaveBeenCalledTimes(1);
    expect(capture.setReadError).toHaveBeenCalledTimes(1);
    expect(capture.setBody).not.toHaveBeenCalled();
    expect(JSON.parse(output.trim().slice('data: '.length)).error.error_type).toBe(
      'upstream_response_too_large'
    );
  }, 20_000);

  test('counts non-dispatching comment separators toward the SSE event byte limit', async () => {
    const encoder = new TextEncoder();
    const half = Math.floor(MAX_SSE_EVENT_BYTES / 2) + 1024;
    const comment = `:${'a'.repeat(half - 3)}\n\n`;
    const upstreamCancel = jest.fn(() => {});
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(comment));
        controller.enqueue(encoder.encode(comment));
      },
      cancel: upstreamCancel,
    });
    const capture = params(jsonResponse(''), () => {}).capture;

    const result = rewriteTestSse(sseResponse(body), { capture });
    const output = await readOutput(result);

    expect(upstreamCancel).toHaveBeenCalledTimes(1);
    expect(capture.setReadError).toHaveBeenCalledTimes(1);
    expect(capture.setBody).not.toHaveBeenCalled();
    const errorLine = output.slice(output.lastIndexOf('data: ') + 'data: '.length).trim();
    expect(JSON.parse(errorLine).error.error_type).toBe('upstream_response_too_large');
  }, 20_000);

  test('does not decode an unbounded terminal-event tail', async () => {
    const encoder = new TextEncoder();
    const terminal = encoder.encode('data: {"terminal":true}\n\n');
    const tailLength = 4 * 1024 * 1024;
    const chunk = new Uint8Array(terminal.byteLength + tailLength);
    chunk.set(terminal);
    chunk.fill(0x78, terminal.byteLength);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const decodeSpy = jest.spyOn(TextDecoder.prototype, 'decode');
    try {
      const result = rewriteTestSse(sseResponse(body), {
        onEvent: () => 'stop',
      });
      await readOutput(result);
      const largestDecode = decodeSpy.mock.calls.reduce((largest, [input]) => {
        const size = input instanceof Uint8Array ? input.byteLength : 0;
        return Math.max(largest, size);
      }, 0);
      expect(largestDecode).toBeLessThan(1024 * 1024);
    } finally {
      decodeSpy.mockRestore();
    }
  });

  test('keeps counting bytes for the event following a boundary in the same slice', async () => {
    const encoder = new TextEncoder();
    const firstEvent = encoder.encode('data: {"first":1}\n\n');
    const secondPrefix = encoder.encode('data: "');
    const secondSuffix = encoder.encode('"\n\n');
    const initialFill = 128;
    const firstChunk = new Uint8Array(
      firstEvent.byteLength + secondPrefix.byteLength + initialFill
    );
    firstChunk.set(firstEvent);
    firstChunk.set(secondPrefix, firstEvent.byteLength);
    firstChunk.fill(0x61, firstEvent.byteLength + secondPrefix.byteLength);
    const remainingFill = new Uint8Array(
      MAX_SSE_EVENT_BYTES - secondPrefix.byteLength - initialFill
    ).fill(0x61);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(firstChunk);
        controller.enqueue(remainingFill);
        controller.enqueue(secondSuffix);
        controller.close();
      },
    });
    const seen: unknown[] = [];
    const capture = params(jsonResponse(''), () => {}).capture;

    const result = rewriteTestSse(sseResponse(body), {
      capture,
      onEvent: (_event, _writer, json) => {
        seen.push(json);
        return undefined;
      },
    });
    const output = await readOutput(result);

    expect(seen).toEqual([{ first: 1 }]);
    expect(capture.setReadError).toHaveBeenCalledTimes(1);
    expect(capture.setBody).not.toHaveBeenCalled();
    expect(JSON.parse(output.trim().slice('data: '.length)).error.error_type).toBe(
      'upstream_response_too_large'
    );
  }, 20_000);

  test('only reads upstream while the client has demand', async () => {
    const encoder = new TextEncoder();
    const totalChunks = 10;
    let upstreamPulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const index = upstreamPulls++;
        if (index >= totalChunks) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(`data: {"index":${index}}\n\n`));
      },
    });

    const result = rewriteTestSse(sseResponse(body));
    const reader = result.body!.getReader();
    const decoder = new TextDecoder();
    let output = '';
    try {
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(upstreamPulls).toBeLessThan(totalChunks);

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        output += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
      }
      output += decoder.decode();

      expect(output).toContain('"index":0');
      expect(output).toContain(`"index":${totalChunks - 1}`);
      expect(upstreamPulls).toBeGreaterThanOrEqual(totalChunks);
    } finally {
      await reader.cancel().catch(() => {});
    }
  });

  test('pauses a large upstream chunk when demand is exhausted and resumes without data loss', async () => {
    const encoder = new TextEncoder();
    const count = 600;
    const payload = Array.from(
      { length: count },
      (_value, index) => `data: {"i":${index},"pad":"${'x'.repeat(100)}"}\n\n`
    ).join('');
    const bytes = encoder.encode(payload);
    expect(bytes.byteLength).toBeGreaterThanOrEqual(64 * 1024);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    const processed: number[] = [];

    const result = rewriteTestSse(sseResponse(body), {
      onEvent: (_event, writer, json) => {
        const { i } = json as { i: number };
        processed.push(i);
        writer.send({ i });
        return undefined;
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(processed).toEqual([0]);

    const output = await readOutput(result);
    expect(processed).toEqual(Array.from({ length: count }, (_value, index) => index));
    const delivered = output
      .trim()
      .split('\n\n')
      .map(block => JSON.parse(block.slice('data: '.length)).i);
    expect(delivered).toEqual(Array.from({ length: count }, (_value, index) => index));
  });

  test('cancels upstream and settles capture once when the client cancels', async () => {
    const encoder = new TextEncoder();
    const upstreamCancel = jest.fn(() => {});
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"gen-1"}\n\n'));
      },
      cancel: upstreamCancel,
    });
    const capture = params(jsonResponse(''), () => {}).capture;
    const streamObserver = makeStreamObserver();

    const result = rewriteTestSse(sseResponse(body), { capture, streamObserver });
    const reader = result.body!.getReader();
    await reader.read();
    await reader.cancel('client gone');
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(upstreamCancel).toHaveBeenCalledTimes(1);
    expect(streamObserver.onCancel).toHaveBeenCalledTimes(1);
    expect(streamObserver.onReadError).not.toHaveBeenCalled();
    expect(capture.setReadError).toHaveBeenCalledTimes(1);
    expect(capture.setReadError).toHaveBeenCalledWith(
      expect.any(Error),
      'data: {"id":"gen-1"}\n\n'
    );
    expect(capture.setBody).not.toHaveBeenCalled();
  });

  test('does not wait for a pending upstream cancellation when the client cancels', async () => {
    const encoder = new TextEncoder();
    const upstreamCancel = jest.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"gen-1"}\n\n'));
      },
      cancel: upstreamCancel,
    });
    const capture = params(jsonResponse(''), () => {}).capture;

    const result = rewriteTestSse(sseResponse(body), { capture });
    const reader = result.body!.getReader();
    await reader.read();
    await Promise.race([
      reader.cancel(),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('client cancel waited for upstream cancellation')), 1000);
      }),
    ]);

    expect(upstreamCancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
    expect(capture.setReadError).toHaveBeenCalledTimes(1);
  });

  test('bounds the captured stream body while continuing to process events', async () => {
    const encoder = new TextEncoder();
    const fill = 'a'.repeat(1024 * 1024);
    const event = encoder.encode(`data: {"x":"${fill}"}\n\n`);
    const finalEvent = encoder.encode(`data: {"x":"${fill}","final":true}\n\n`);
    const eventCount = Math.ceil(MAX_CAPTURED_STREAM_BYTES / event.byteLength) + 1;
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= eventCount) {
          controller.close();
          return;
        }
        controller.enqueue(sent++ === eventCount - 1 ? finalEvent : event);
      },
    });
    const setBody = jest.fn();
    const capture = {
      ...params(jsonResponse(''), () => {}).capture,
      setBody,
    };
    let processed = 0;

    const result = rewriteTestSse(sseResponse(body), {
      capture,
      onEvent: (_event, writer, json) => {
        processed += 1;
        if ((json as { final?: boolean }).final) writer.send(json as object);
        return undefined;
      },
    });
    const output = await readOutput(result);

    expect(capture.setReadError).not.toHaveBeenCalled();
    expect(processed).toBe(eventCount);
    expect(output).toContain('"final":true');
    expect(setBody).toHaveBeenCalledTimes(1);
    const captured = setBody.mock.calls[0]?.[0] as string;
    expect(captured.length).toBeLessThanOrEqual(MAX_CAPTURED_STREAM_BYTES);
    expect(captured.length).toBeGreaterThan(0);
  }, 20_000);
});

describe('startFirstByteKeepAlive', () => {
  test('does not start when the cancellation signal is already aborted', () => {
    let controller!: ReadableStreamDefaultController<string>;
    const reader = new ReadableStream<string>({
      start(c) {
        controller = c;
      },
    }).getReader();
    const abort = new AbortController();
    abort.abort();
    try {
      expect(
        startFirstByteKeepAlive(controller, {
          enabled: true,
          response: new Response(''),
          signal: abort.signal,
        })
      ).toBeNull();
    } finally {
      void reader.cancel().catch(() => {});
    }
  });

  test('requires a cancellation signal to start', () => {
    let controller!: ReadableStreamDefaultController<string>;
    const reader = new ReadableStream<string>({
      start(c) {
        controller = c;
      },
    }).getReader();
    const options = {
      enabled: true,
      response: new Response(''),
    } as unknown as Parameters<typeof startFirstByteKeepAlive>[1];
    try {
      expect(() => startFirstByteKeepAlive(controller, options)).toThrow(TypeError);
    } finally {
      void reader.cancel().catch(() => {});
    }
  });

  test('stops its timer when the cancellation signal fires', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    const setIntervalSpy = jest.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = jest.spyOn(globalThis, 'clearInterval');
    try {
      let controller!: ReadableStreamDefaultController<string>;
      const reader = new ReadableStream<string>({
        start(c) {
          controller = c;
        },
      }).getReader();
      const abort = new AbortController();
      const keepAlive = startFirstByteKeepAlive(controller, {
        enabled: true,
        response: new Response(''),
        signal: abort.signal,
      });
      const timer = setIntervalSpy.mock.results[0]?.value as
        | ReturnType<typeof setInterval>
        | undefined;
      await expect(reader.read()).resolves.toEqual({
        done: false,
        value: KEEP_ALIVE_COMMENT,
      });
      // A cancelled stream's controller reports desiredSize 0; the abort signal
      // must still stop the interval instead of leaving it running forever.
      abort.abort();
      expect(clearIntervalSpy).toHaveBeenCalledWith(timer);
      controller.close();
      keepAlive?.stop();
      await reader.cancel().catch(() => {});
    } finally {
      jest.restoreAllMocks();
      jest.useRealTimers();
    }
  });

  test('skips a tick under backpressure and resumes after the client drains', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    let controller!: ReadableStreamDefaultController<string>;
    const reader = new ReadableStream<string>({
      start(c) {
        controller = c;
      },
    }).getReader();
    const abort = new AbortController();
    const keepAlive = startFirstByteKeepAlive(controller, {
      enabled: true,
      response: new Response(''),
      signal: abort.signal,
    });
    try {
      expect(controller.desiredSize).toBe(0);

      // The queue is full: the skipped tick must not permanently stop the timer.
      jest.advanceTimersByTime(FIRST_BYTE_KEEP_ALIVE_INTERVAL_MS);
      expect(controller.desiredSize).toBe(0);

      await expect(reader.read()).resolves.toEqual({
        done: false,
        value: KEEP_ALIVE_COMMENT,
      });
      expect(controller.desiredSize).toBe(1);

      jest.advanceTimersByTime(FIRST_BYTE_KEEP_ALIVE_INTERVAL_MS);
      expect(controller.desiredSize).toBe(0);
      await expect(reader.read()).resolves.toEqual({
        done: false,
        value: KEEP_ALIVE_COMMENT,
      });
    } finally {
      keepAlive?.stop();
      jest.useRealTimers();
      await reader.cancel().catch(() => {});
    }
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
