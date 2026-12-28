import { describe, expect, it } from '@jest/globals';
import { readRequestBytes, readRequestJson, readRequestText } from './bounded-request-body';

const url = 'http://localhost:3000/api/v1/chat/completions';

function streamedRequest(body: ReadableStream<Uint8Array>, options: RequestInit = {}): Request {
  const init: RequestInit & { duplex: 'half' } = {
    ...options,
    method: 'POST',
    body,
    duplex: 'half',
  };
  return new Request(url, init);
}

function limit(maxBytes: number, deadlineMs = 10_000) {
  return { maxBytes, deadlineMs };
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

    await expect(readRequestBytes(request, limit(10 * 1024))).resolves.toEqual({
      ok: false,
      reason: 'too_large',
    });
    expect(sentChunks).toBeLessThan(20);
    expect(cancelled).toBe(true);
  });

  it('refuses a declared oversized body and releases it unread', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const request = streamedRequest(body, { headers: { 'content-length': '11' } });

    await expect(readRequestText(request, limit(10))).resolves.toEqual({
      ok: false,
      reason: 'too_large',
    });
    expect(cancelled).toBe(true);
  });

  it('gives up on a body that stalls past its deadline', async () => {
    const request = streamedRequest(new ReadableStream<Uint8Array>({ pull() {} }));

    await expect(readRequestText(request, limit(1024, 5))).resolves.toEqual({
      ok: false,
      reason: 'unreadable',
    });
  });

  it('gives up on a stalled body once the client disconnects', async () => {
    const controller = new AbortController();
    const request = streamedRequest(new ReadableStream<Uint8Array>({ pull() {} }), {
      signal: controller.signal,
    });

    const read = readRequestJson(request, limit(1024));
    controller.abort();

    await expect(read).resolves.toEqual({ ok: false, reason: 'unreadable' });
  });

  it('reads a body of exactly the cap and parses it', async () => {
    const body = JSON.stringify({ text: 'é' });
    const bytes = new TextEncoder().encode(body).byteLength;

    await expect(
      readRequestJson(new Request(url, { method: 'POST', body }), limit(bytes))
    ).resolves.toEqual({ ok: true, value: { text: 'é' } });
  });

  it.each(['{', ''])('reports %j as unreadable JSON', async body => {
    await expect(
      readRequestJson(new Request(url, { method: 'POST', body }), limit(1024))
    ).resolves.toEqual({ ok: false, reason: 'unreadable' });
  });
});
