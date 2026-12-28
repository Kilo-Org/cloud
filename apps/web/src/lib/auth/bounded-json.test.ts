import {
  BoundedJsonTooLargeError,
  readBoundedFormData,
  readBoundedJson,
  readBoundedRequestBytes,
} from './bounded-json';

function requestWithBody(body: string, headers: Record<string, string> = {}): Request {
  return new Request('http://localhost:3000/api/auth/native/otp', {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function streamingRequest(
  url: string,
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): Request {
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST',
    body,
    duplex: 'half',
    ...(signal ? { signal } : {}),
  };
  return new Request(url, init);
}

describe('readBoundedJson', () => {
  it('parses a JSON body inside the bound', async () => {
    await expect(
      readBoundedJson(requestWithBody('{"email":"a@example.com"}'), 1024)
    ).resolves.toEqual({
      email: 'a@example.com',
    });
  });

  it('resolves undefined for a body that is not JSON', async () => {
    await expect(readBoundedJson(requestWithBody('{'), 1024)).resolves.toBeUndefined();
  });

  it('refuses a streamed body past the bound even with no Content-Length', async () => {
    const body = JSON.stringify({ pad: 'x'.repeat(2048) });
    await expect(readBoundedJson(requestWithBody(body), 1024)).rejects.toBeInstanceOf(
      BoundedJsonTooLargeError
    );
  });

  it('refuses on a declared Content-Length past the bound', async () => {
    await expect(
      readBoundedJson(requestWithBody('{}', { 'content-length': '99999' }), 1024)
    ).rejects.toBeInstanceOf(BoundedJsonTooLargeError);
  });

  it('refuses a chunked stream past the bound and cancels the stream early', async () => {
    let cancelled = false;
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(600).fill(0x61));
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = streamingRequest('http://localhost:3000/api/auth/native/otp', stream);

    await expect(readBoundedJson(request, 1024)).rejects.toBeInstanceOf(BoundedJsonTooLargeError);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(3);
  });

  it('resolves undefined and cancels a stalled stream when deadlineMs expires', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"partial":'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = streamingRequest('http://localhost:3000/api/auth/native/otp', stream);

    await expect(readBoundedJson(request, 1024, { deadlineMs: 25 })).resolves.toBeUndefined();
    expect(cancelled).toBe(true);
  });

  it('resolves undefined and cancels the stream when request.signal aborts', async () => {
    let cancelled = false;
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(new TextEncoder().encode('{"partial":'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = streamingRequest(
      'http://localhost:3000/api/auth/native/otp',
      stream,
      controller.signal
    );

    const pending = readBoundedJson(request, 1024, { deadlineMs: 5_000 });
    controller.abort();
    await expect(pending).resolves.toBeUndefined();
    expect(cancelled).toBe(true);
  });
});

describe('readBoundedFormData', () => {
  const formRequest = (body: FormData | URLSearchParams | string) =>
    new Request('http://localhost:3000/form', { method: 'POST', body });

  it('parses multipart files and urlencoded fields inside the bound', async () => {
    const form = new FormData();
    form.set('path', 'src/a.ts');
    form.set('file', new File(['content'], 'a.ts'));

    const multipart = await readBoundedFormData(formRequest(form), 1024);
    expect(multipart?.get('path')).toBe('src/a.ts');
    const file = multipart?.get('file');
    expect(file instanceof File ? await file.text() : null).toBe('content');

    const urlencoded = await readBoundedFormData(
      formRequest(new URLSearchParams({ state: 'token' })),
      1024
    );
    expect(urlencoded?.get('state')).toBe('token');
  });

  it('refuses a form past the bound and resolves undefined for a body that is no form', async () => {
    await expect(
      readBoundedFormData(formRequest(new URLSearchParams({ state: 'x'.repeat(2048) })), 1024)
    ).rejects.toBeInstanceOf(BoundedJsonTooLargeError);
    await expect(readBoundedFormData(formRequest('plain text'), 1024)).resolves.toBeUndefined();
  });
});

describe('readBoundedRequestBytes', () => {
  it('returns empty bytes when a request carries no body', async () => {
    const request = new Request('http://localhost:3000/api/auth/revoke-web-session', {
      method: 'POST',
    });
    const result = await readBoundedRequestBytes(request, 1024);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.bytes.byteLength).toBe(0);
    }
  });

  it('reports timeout separately from an empty body', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start() {
        // Never closes or yields bytes within the deadline.
      },
    });
    const request = streamingRequest('http://localhost:3000/api/auth/revoke-web-session', stream);

    await expect(readBoundedRequestBytes(request, 1024, { deadlineMs: 25 })).resolves.toEqual({
      ok: false,
      reason: 'timeout',
    });
  });

  it('reports aborted when request.signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const request = new Request('http://localhost:3000/api/auth/revoke-web-session', {
      method: 'POST',
      body: '{}',
      signal: controller.signal,
    });

    await expect(readBoundedRequestBytes(request, 1024)).resolves.toEqual({
      ok: false,
      reason: 'aborted',
    });
  });
});
