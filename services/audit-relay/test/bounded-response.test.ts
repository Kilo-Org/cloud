import { describe, expect, it, vi } from 'vitest';
import { readBoundedResponse } from '../src/relay/bounded-response';

function bytesOf(...values: number[]): Uint8Array {
  return new Uint8Array(values);
}

describe('readBoundedResponse', () => {
  it('returns empty bytes for an absent body', async () => {
    expect(await readBoundedResponse(new Response(null), 4)).toEqual({
      ok: true,
      bytes: bytesOf(),
    });
  });

  it('accepts a body that exactly reaches the limit', async () => {
    const result = await readBoundedResponse(new Response(bytesOf(1, 2, 3)), 3);
    expect(result).toEqual({ ok: true, bytes: bytesOf(1, 2, 3) });
  });

  it('refuses a declared oversized body without reading it', async () => {
    const cancel = vi.fn(async () => undefined);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytesOf(1));
      },
      cancel,
    });
    const response = new Response(body, { headers: { 'content-length': '4' } });
    expect(await readBoundedResponse(response, 3)).toEqual({ ok: false, reason: 'too_large' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('refuses a streamed body one byte over the limit', async () => {
    expect(await readBoundedResponse(new Response(bytesOf(1, 2, 3, 4)), 3)).toEqual({
      ok: false,
      reason: 'too_large',
    });
  });

  it('reports non-byte stream chunks as a body failure', async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue('not bytes');
      },
    });
    const response = new Response(body as BodyInit);
    expect(await readBoundedResponse(response, 3)).toEqual({ ok: false, reason: 'body' });
  });

  it('returns unexpected stream errors for the caller to propagate', async () => {
    const failure = new Error('stream failed');
    const body = new ReadableStream({
      pull(controller) {
        controller.error(failure);
      },
    });
    const response = new Response(body as BodyInit);
    expect(await readBoundedResponse(response, 3)).toEqual({
      ok: false,
      reason: 'failed',
      error: failure,
    });
  });
});
