import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { fetchStreamTicket, StreamTicketFetchError } from './fetch-stream-ticket';

const originalFetch = globalThis.fetch;

describe('fetchStreamTicket', () => {
  const mockFetch = jest.fn<typeof fetch>();

  beforeEach(() => {
    mockFetch.mockReset();
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: mockFetch,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: originalFetch,
    });
  });

  it('returns ticket and expiresAt on success', async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ ticket: 'uts-ticket-1', expiresAt: 1_800_000_000 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(fetchStreamTicket('workspace_123', 'org_456')).resolves.toEqual({
      ticket: 'uts-ticket-1',
      expiresAt: 1_800_000_000,
    });
    expect(mockFetch).toHaveBeenCalledWith('/api/cloud-agent-next/sessions/stream-ticket', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cloudAgentSessionId: 'workspace_123',
        organizationId: 'org_456',
      }),
      signal: expect.any(AbortSignal),
    });
  });

  it('marks network, 429, and 5xx failures (including non-JSON error pages) as retryable', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(fetchStreamTicket('workspace_123')).rejects.toMatchObject({
      name: 'StreamTicketFetchError',
      retryable: true,
    });

    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Rate limited' }), {
        status: 429,
        headers: { 'Retry-After': '5' },
      })
    );
    await expect(fetchStreamTicket('workspace_123')).rejects.toMatchObject({
      name: 'StreamTicketFetchError',
      message: 'Rate limited',
      retryable: true,
      retryAfterMs: 5_000,
    });

    mockFetch.mockResolvedValueOnce(new Response('<html>Bad Gateway</html>', { status: 502 }));
    await expect(fetchStreamTicket('workspace_123')).rejects.toMatchObject({
      name: 'StreamTicketFetchError',
      message: 'Failed to get stream ticket',
      retryable: true,
    });

    mockFetch.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new TypeError('stream aborted'));
          },
        }),
        { status: 200 }
      )
    );
    await expect(fetchStreamTicket('workspace_123')).rejects.toMatchObject({
      name: 'StreamTicketFetchError',
      message: 'Failed to get stream ticket',
      retryable: true,
    });
  });

  it('marks 4xx refusals and malformed 200 payloads as non-retryable', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })
    );
    await expect(fetchStreamTicket('workspace_123')).rejects.toMatchObject({
      name: 'StreamTicketFetchError',
      message: 'Unauthorized',
      retryable: false,
    });

    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 })
    );
    const forbidden = await fetchStreamTicket('workspace_123').catch((err: unknown) => err);
    if (!(forbidden instanceof StreamTicketFetchError)) {
      throw new Error('Expected StreamTicketFetchError');
    }
    expect(forbidden.retryable).toBe(false);

    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ticket: '' }), { status: 200 }));
    await expect(fetchStreamTicket('workspace_123')).rejects.toMatchObject({
      name: 'StreamTicketFetchError',
      message: 'Missing ticket in stream-ticket response',
      retryable: false,
    });

    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ticket: 'uts-ticket-1' }), { status: 200 })
    );
    await expect(fetchStreamTicket('workspace_123')).rejects.toMatchObject({
      name: 'StreamTicketFetchError',
      message: 'Missing expiresAt in stream-ticket response',
      retryable: false,
    });

    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ expiresAt: 123 }), { status: 200 })
    );
    await expect(fetchStreamTicket('workspace_123')).rejects.toMatchObject({
      name: 'StreamTicketFetchError',
      message: 'Missing ticket in stream-ticket response',
      retryable: false,
    });

    const teardownController = new AbortController();
    mockFetch.mockImplementationOnce(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError'))
          );
        })
    );
    const pending = fetchStreamTicket('workspace_123', undefined, {
      signal: teardownController.signal,
    });
    teardownController.abort();
    await expect(pending).rejects.toMatchObject({
      name: 'StreamTicketFetchError',
      message: 'Review stream disconnected',
      retryable: false,
    });
  });

  it('preserves the caller-abort error when aborted during the response body read', async () => {
    let markBodyReadStarted: (() => void) | undefined;
    const bodyReadStarted = new Promise<void>(resolve => {
      markBodyReadStarted = resolve;
    });
    mockFetch.mockImplementationOnce(
      async (_input, init) =>
        new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener('abort', () =>
                controller.error(new DOMException('Aborted', 'AbortError'))
              );
            },
            pull() {
              markBodyReadStarted?.();
              return new Promise(() => {});
            },
          }),
          { status: 200 }
        )
    );
    const controller = new AbortController();
    const pending = fetchStreamTicket('workspace_123', undefined, {
      signal: controller.signal,
    });
    await bodyReadStarted;
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      name: 'StreamTicketFetchError',
      message: 'Review stream disconnected',
      retryable: false,
    });
  });
});
