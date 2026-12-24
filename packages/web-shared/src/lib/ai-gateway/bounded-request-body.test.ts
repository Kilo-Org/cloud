import { describe, expect, it } from '@jest/globals';
import { readRequestBytes, readRequestJson, readRequestText } from './bounded-request-body';

const url = 'http://localhost:3000/api/v1/chat/completions';

function streamedRequest(body: ReadableStream<Uint8Array>): Request {
  const init: RequestInit & { duplex: 'half' } = { method: 'POST', body, duplex: 'half' };
  return new Request(url, init);
}

describe('bounded request reads', () => {
  it('stops an undeclared body at the cap instead of buffering all of it', async () => {
    const chunk = new Uint8Array(1024);
    let sentChunks = 0;
    let cancelled = false;
    const request = streamedRequest(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          sentChunks += 1;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      })
    );

    await expect(readRequestBytes(request, 10 * 1024)).resolves.toEqual({
      ok: false,
      reason: 'too_large',
    });
    expect(sentChunks).toBeLessThan(20);
    expect(cancelled).toBe(true);
  });

  it('refuses a declared oversized body without reading it', async () => {
    const request = new Request(url, {
      method: 'POST',
      headers: { 'content-length': '11' },
      body: '{}',
    });

    await expect(readRequestText(request, 10)).resolves.toEqual({
      ok: false,
      reason: 'too_large',
    });
    expect(request.bodyUsed).toBe(false);
  });

  it('gives up on a body that stalls past its deadline', async () => {
    const request = streamedRequest(new ReadableStream<Uint8Array>({ pull() {} }));

    await expect(readRequestJson(request, 1024, 5)).resolves.toEqual({
      ok: false,
      reason: 'unreadable',
    });
  });

  it('reads a body of exactly the cap and parses it', async () => {
    const body = JSON.stringify({ text: 'é' });
    const bytes = new TextEncoder().encode(body).byteLength;

    await expect(
      readRequestJson(new Request(url, { method: 'POST', body }), bytes)
    ).resolves.toEqual({ ok: true, value: { text: 'é' } });
  });

  it.each(['{', ''])('reports %j as unreadable JSON', async body => {
    await expect(readRequestJson(new Request(url, { method: 'POST', body }), 1024)).resolves.toEqual(
      { ok: false, reason: 'unreadable' }
    );
  });
});
