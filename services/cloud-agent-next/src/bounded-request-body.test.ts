import { describe, expect, it, vi } from 'vitest';
import { consumeBoundedRequestBodyBytes } from './bounded-request-body.js';

function streamRequest(body: ReadableStream<Uint8Array>, headers?: Record<string, string>) {
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST',
    ...(headers ? { headers } : {}),
    body,
    duplex: 'half',
  };
  return new Request('https://api.github.com/graphql', init);
}

describe('consumeBoundedRequestBodyBytes', () => {
  it('rejects a declared Content-Length above maxBytes before reading the stream', async () => {
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.close();
    });
    const request = streamRequest(new ReadableStream<Uint8Array>({ pull }), {
      'Content-Length': '1025',
    });

    await expect(consumeBoundedRequestBodyBytes(request, 1024)).resolves.toBeUndefined();
    expect(pull).not.toHaveBeenCalled();
  });

  it('rejects malformed Content-Length headers before reading the stream', async () => {
    const pull = vi.fn();
    const request = streamRequest(new ReadableStream<Uint8Array>({ pull }), {
      'Content-Length': '-5',
    });

    await expect(consumeBoundedRequestBodyBytes(request, 1024)).resolves.toBeUndefined();
    expect(pull).not.toHaveBeenCalled();
  });

  it('does not preallocate 6 MiB for a lying Content-Length with 1 byte sent and rejects short bodies', async () => {
    const allocatedSizes: number[] = [];
    const OriginalUint8Array = globalThis.Uint8Array;
    globalThis.Uint8Array = new Proxy(OriginalUint8Array, {
      construct(target, args, newTarget) {
        if (typeof args[0] === 'number') allocatedSizes.push(args[0]);
        return Reflect.construct(target, args, newTarget);
      },
    });
    try {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new OriginalUint8Array([0x7b]));
          controller.close();
        },
      });
      const request = streamRequest(stream, { 'Content-Length': String(6 * 1024 * 1024) });
      await expect(
        consumeBoundedRequestBodyBytes(request, 6 * 1024 * 1024)
      ).resolves.toBeUndefined();
    } finally {
      globalThis.Uint8Array = OriginalUint8Array;
    }
    expect(allocatedSizes.length).toBeGreaterThan(0);
    expect(Math.max(...allocatedSizes)).toBeLessThanOrEqual(64 * 1024);
  });

  it('rejects a body longer than its declared Content-Length', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
        controller.enqueue(new Uint8Array(5));
        controller.close();
      },
    });
    const request = streamRequest(stream, { 'Content-Length': '10' });
    await expect(consumeBoundedRequestBodyBytes(request, 1024)).resolves.toBeUndefined();
  });

  it('grows dynamically up to exact body length and trims chunked buffers', async () => {
    const payload = new TextEncoder().encode('x'.repeat(200 * 1024));
    const exactRequest = new Request('https://api.github.com/graphql', {
      method: 'POST',
      headers: { 'Content-Length': String(payload.byteLength) },
      body: payload,
    });
    const exact = await consumeBoundedRequestBodyBytes(exactRequest, 6 * 1024 * 1024);
    expect(exact).toBeDefined();
    expect(exact?.byteLength).toBe(payload.byteLength);
    expect(exact?.buffer.byteLength).toBe(payload.byteLength);

    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload.slice(0, 70 * 1024));
        controller.enqueue(payload.slice(70 * 1024));
        controller.close();
      },
    });
    const chunkedRequest = streamRequest(chunkedStream);
    const chunked = await consumeBoundedRequestBodyBytes(chunkedRequest, 6 * 1024 * 1024);
    expect(chunked).toBeDefined();
    expect(chunked?.byteLength).toBe(payload.byteLength);
    expect(chunked?.buffer.byteLength).toBe(payload.byteLength);
  });
});
