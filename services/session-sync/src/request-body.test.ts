import { afterEach, describe, expect, it, vi } from 'vitest';

import { app } from './app';
import type { Env } from './env';
import { LIMITS, type Principal } from './protocol';
import { declaredLength, readRequestJson, readRequestText } from './request-body';
import { grant, newSessionID, personal, testEnv } from '../test/helpers';

const encoder = new TextEncoder();

function requestWith(
  body: ReadableStream<Uint8Array> | null,
  options: { headers?: HeadersInit; signal?: AbortSignal } = {}
): Request {
  return {
    headers: new Headers(options.headers),
    body,
    signal: options.signal ?? new AbortController().signal,
  } as unknown as Request;
}

function streamOf(chunks: Uint8Array[], cancel = vi.fn()): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk === undefined) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
    },
    cancel,
  });
}

/** Deterministic LCG so injected chunk boundaries repeat identically on every run. */
function seededChunks(seed: number, payload: Uint8Array, pieces: number): Uint8Array[] {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state;
  };
  const chunks: Uint8Array[] = [];
  let offset = 0;
  for (let piece = 0; piece < pieces && offset < payload.byteLength; piece++) {
    const remaining = payload.byteLength - offset;
    const maxPiece = Math.max(1, Math.ceil(remaining / (pieces - piece)));
    const size = Math.min(remaining, 1 + (next() % maxPiece));
    chunks.push(payload.slice(offset, offset + size));
    offset += size;
  }
  if (offset < payload.byteLength) chunks.push(payload.slice(offset));
  return chunks;
}

function stalledStream() {
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start() {},
    cancel,
  });
  return { stream, cancel };
}

function truncatedStream(prefix: Uint8Array) {
  let sent = false;
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(prefix);
        return;
      }
      controller.error(new Error('synthetic truncated request body'));
    },
    cancel,
  });
  return { stream, cancel };
}

async function flushMicrotasks(turns = 25): Promise<void> {
  for (let turn = 0; turn < turns; turn++) await Promise.resolve();
}

async function settle<T>(work: Promise<T> | T, ms = 3_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(work),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`request did not settle within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function withBodyReadMs<T>(value: number, operation: () => Promise<T>): Promise<T> {
  const limits = LIMITS as unknown as { bodyReadMs: number };
  const previous = limits.bodyReadMs;
  limits.bodyReadMs = value;
  try {
    return await operation();
  } finally {
    limits.bodyReadMs = previous;
  }
}

function countingEnv() {
  const namespace = testEnv.SESSION_SYNC_DO;
  const get = vi.fn((id: DurableObjectId) => namespace.get(id));
  const idFromName = vi.fn((name: string) => namespace.idFromName(name));
  const env: Env = {
    ...testEnv,
    SESSION_SYNC_DO: { idFromName, get } as unknown as Env['SESSION_SYNC_DO'],
  };
  return { env, get };
}

async function sessionRequest(
  principal: Principal,
  path: string,
  init: {
    method?: string;
    body?: BodyInit | ReadableStream<Uint8Array>;
    headers?: HeadersInit;
    signal?: AbortSignal;
  } = {}
): Promise<Request> {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${await grant(principal)}`);
  if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  return new Request(`https://session-sync.test${path}`, {
    method: init.method ?? 'POST',
    headers,
    ...(init.body === undefined ? {} : { body: init.body as BodyInit }),
    ...(init.signal === undefined ? {} : { signal: init.signal }),
    ...(init.body instanceof ReadableStream ? { duplex: 'half' } : {}),
  } as RequestInit);
}

function exchangeRequest(body: ReadableStream<Uint8Array>): Request {
  return new Request('https://session-sync.test/v1/auth/exchange', {
    method: 'POST',
    headers: {
      authorization: 'Bearer synthetic-exchange-credential',
      'content-type': 'application/json',
    },
    body,
    duplex: 'half',
  } as RequestInit);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('bounded request bodies', () => {
  it('parses complete Content-Length values only', () => {
    expect(declaredLength(requestWith(null, { headers: { 'content-length': '42' } }))).toBe(42);
    expect(
      declaredLength(requestWith(null, { headers: { 'content-length': '42x' } }))
    ).toBeUndefined();
    expect(declaredLength(requestWith(null))).toBeUndefined();
  });

  it('times out a stalled body at LIMITS.bodyReadMs and releases the stream', async () => {
    vi.useFakeTimers();
    const { stream, cancel } = stalledStream();
    const reading = readRequestText(requestWith(stream), 64);

    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(LIMITS.bodyReadMs);

    await expect(reading).resolves.toEqual({
      ok: false,
      error: { code: 'request_timeout', message: 'The request body timed out' },
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  it('enforces one total deadline across slow multi-chunk bodies', async () => {
    let now = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const cancel = vi.fn();
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        now += 3_000;
        // Keep the stream open well past the deadline so timeout cancels it mid-read.
        if (pulls > 8) controller.close();
        else controller.enqueue(encoder.encode('x'));
      },
      cancel,
    });

    await expect(readRequestText(requestWith(stream), 64)).resolves.toEqual({
      ok: false,
      error: { code: 'request_timeout', message: 'The request body timed out' },
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  it('maps a mid-body stream failure to invalid_request', async () => {
    const { stream } = truncatedStream(encoder.encode('{"version":1'));
    await expect(readRequestJson(requestWith(stream), 1024)).resolves.toEqual({
      ok: false,
      error: { code: 'invalid_request', message: 'The request body could not be read' },
    });
    expect(stream.locked).toBe(false);
  });

  it('aborts an in-flight read when request.signal aborts', async () => {
    const controller = new AbortController();
    const { stream, cancel } = stalledStream();
    const reading = readRequestText(requestWith(stream, { signal: controller.signal }), 64);
    controller.abort();

    await expect(settle(reading)).resolves.toEqual({
      ok: false,
      error: { code: 'invalid_request', message: 'The request body was aborted' },
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  it('rejects an oversized chunked body, cancels it, and releases the lock', async () => {
    const cancel = vi.fn();
    // Keep bytes flowing past the cap so the stream is still open when the cap is crossed.
    const stream = streamOf(seededChunks(0x5eed, new Uint8Array(512).fill(0x20), 7), cancel);

    await expect(readRequestText(requestWith(stream), 128)).resolves.toEqual({
      ok: false,
      error: { code: 'request_too_large', message: 'The body exceeds 128 bytes' },
    });
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    expect(stream.locked).toBe(false);
  });

  it('rejects an oversized Content-Length without reading and cancels the body', async () => {
    const cancel = vi.fn();
    const pull = vi.fn();
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          pull();
          return new Promise<never>(() => {});
        },
        cancel,
      },
      // Zero buffering keeps the runtime from pulling before a consumer asks for bytes.
      { highWaterMark: 0 }
    );
    const request = requestWith(stream, { headers: { 'content-length': '129' } });

    await expect(readRequestJson(request, 128)).resolves.toEqual({
      ok: false,
      error: { code: 'request_too_large', message: 'The body exceeds 128 bytes' },
    });
    await flushMicrotasks();
    expect(pull).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    expect(stream.locked).toBe(false);
  });

  it('preserves a UTF-8 byte-order mark and rejects invalid UTF-8 and JSON', async () => {
    const bom = encoder.encode('\uFEFF{"version":1}');
    await expect(readRequestText(requestWith(streamOf([bom])), 64)).resolves.toEqual({
      ok: true,
      value: '\uFEFF{"version":1}',
    });
    await expect(
      readRequestText(requestWith(streamOf([new Uint8Array([0xff])])), 64)
    ).resolves.toEqual({
      ok: false,
      error: { code: 'invalid_request', message: 'The body is not valid UTF-8' },
    });
    await expect(
      readRequestJson(requestWith(streamOf([encoder.encode('{"version":1')])), 64)
    ).resolves.toEqual({
      ok: false,
      error: { code: 'invalid_request', message: 'The body is not valid JSON' },
    });
    await expect(readRequestJson(requestWith(null), 64)).resolves.toEqual({
      ok: false,
      error: { code: 'invalid_request', message: 'A JSON body is required' },
    });
  });
});

describe('session-sync HTTP body resilience', () => {
  it('times out a stalled session body with 408, skips the DO, and recovers', async () => {
    const principal = personal(`body-timeout-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const sourceID = crypto.randomUUID();
    const { env, get } = countingEnv();
    const { stream, cancel } = stalledStream();
    const request = await sessionRequest(principal, `/v1/sessions/${sessionID}`, {
      method: 'PUT',
      body: stream,
    });

    const response = await withBodyReadMs(0, () => settle(app.fetch(request, env)));
    expect(response.status).toBe(408);
    await expect(response.json()).resolves.toEqual({
      error: { code: 'request_timeout', message: 'The request body timed out' },
    });
    await flushMicrotasks();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(request.body?.locked).toBe(false);
    expect(get).not.toHaveBeenCalled();

    const valid = await sessionRequest(principal, `/v1/sessions/${sessionID}`, {
      method: 'PUT',
      body: JSON.stringify({ version: 1, sourceID }),
    });
    const recovered = await app.fetch(valid, env);
    expect(recovered.status).toBe(201);
    expect(get).toHaveBeenCalled();
  });

  it('maps a mid-body stream failure to 400, skips the DO, and recovers', async () => {
    const principal = personal(`body-error-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const sourceID = crypto.randomUUID();
    const { env, get } = countingEnv();
    const { stream } = truncatedStream(encoder.encode('{"version":1'));
    const request = await sessionRequest(principal, `/v1/sessions/${sessionID}`, {
      method: 'PUT',
      body: stream,
    });

    const response = await settle(app.fetch(request, env));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: { code: 'invalid_request', message: 'The request body could not be read' },
    });
    expect(request.body?.locked).toBe(false);
    expect(get).not.toHaveBeenCalled();

    const valid = await sessionRequest(principal, `/v1/sessions/${sessionID}`, {
      method: 'PUT',
      body: JSON.stringify({ version: 1, sourceID }),
    });
    const recovered = await app.fetch(valid, env);
    expect(recovered.status).toBe(201);
    expect(get).toHaveBeenCalled();
  });

  it('rejects a client-aborted streaming body with 400 and no DO RPC, then recovers', async () => {
    const principal = personal(`body-abort-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const sourceID = crypto.randomUUID();
    const { env, get } = countingEnv();
    const controller = new AbortController();
    const { stream } = stalledStream();
    const request = await sessionRequest(principal, `/v1/sessions/${sessionID}`, {
      method: 'PUT',
      body: stream,
      signal: controller.signal,
    });

    const pending = app.fetch(request, env);
    controller.abort();
    const response = await settle(pending);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: { code: 'invalid_request', message: 'The request body was aborted' },
    });
    expect(get).not.toHaveBeenCalled();

    const valid = await sessionRequest(principal, `/v1/sessions/${sessionID}`, {
      method: 'PUT',
      body: JSON.stringify({ version: 1, sourceID }),
    });
    const recovered = await app.fetch(valid, env);
    expect(recovered.status).toBe(201);
    expect(get).toHaveBeenCalled();
  });

  it('rejects oversized chunked and declared bodies without touching the DO', async () => {
    const principal = personal(`body-limit-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const { env, get } = countingEnv();

    const cancelChunked = vi.fn();
    const chunked = streamOf(
      seededChunks(0x5eed, new Uint8Array(4096).fill(0x20), 9),
      cancelChunked
    );
    const chunkedRequest = await sessionRequest(principal, `/v1/sessions/${sessionID}/status`, {
      method: 'PUT',
      body: chunked,
    });
    const chunkedResponse = await settle(app.fetch(chunkedRequest, env));
    expect(chunkedResponse.status).toBe(413);
    await expect(chunkedResponse.json()).resolves.toMatchObject({
      error: { code: 'request_too_large' },
    });
    await flushMicrotasks();
    await vi.waitFor(() => expect(cancelChunked).toHaveBeenCalledTimes(1));
    expect(chunkedRequest.body?.locked).toBe(false);

    const preflightRequest = await sessionRequest(principal, `/v1/sessions/${sessionID}/status`, {
      method: 'PUT',
      headers: { 'content-length': '2049' },
      body: '{}',
    });
    const preflightResponse = await settle(app.fetch(preflightRequest, env));
    expect(preflightResponse.status).toBe(413);
    await expect(preflightResponse.json()).resolves.toEqual({
      error: { code: 'request_too_large', message: 'The body exceeds 2048 bytes' },
    });
    expect(get).not.toHaveBeenCalled();
  });
});

describe('auth exchange body resilience', () => {
  it('preserves payload_too_large for an oversized exchange body', async () => {
    const body = seededChunks(0xbeef, new Uint8Array(1025).fill(0x78), 5);
    const response = await settle(app.fetch(exchangeRequest(streamOf(body)), testEnv));
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'payload_too_large' },
    });
  });

  it('returns 408 for a stalled exchange body and cancels it', async () => {
    const { stream, cancel } = stalledStream();
    const response = await withBodyReadMs(0, () =>
      settle(app.fetch(exchangeRequest(stream), testEnv))
    );
    expect(response.status).toBe(408);
    await expect(response.json()).resolves.toEqual({
      error: { code: 'request_timeout', message: 'The request body timed out' },
    });
    await flushMicrotasks();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('returns 400 for an exchange body that fails mid-stream', async () => {
    const { stream } = truncatedStream(encoder.encode('{"version":1'));
    const response = await settle(app.fetch(exchangeRequest(stream), testEnv));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: { code: 'invalid_request', message: 'The request body could not be read' },
    });
  });
});
