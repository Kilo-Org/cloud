import {
  buildStreamTicketRequestBody,
  CLOUD_AGENT_STREAM_TICKET_PATH,
  DEFAULT_STREAM_TICKET_TIMEOUT_MS,
  parseStreamTicketResponse,
  readStreamTicketRefusalMessage,
  requestCloudAgentStreamTicket,
  StreamTicketHttpError,
  streamTicketRequestSchema,
} from './stream-ticket';

describe('stream-ticket contract', () => {
  it('declares the canonical route path', () => {
    expect(CLOUD_AGENT_STREAM_TICKET_PATH).toBe('/api/cloud-agent-next/sessions/stream-ticket');
  });

  it('builds a request body that omits an absent or empty organizationId', () => {
    expect(buildStreamTicketRequestBody('session-1', 'org-1')).toEqual({
      cloudAgentSessionId: 'session-1',
      organizationId: 'org-1',
    });
    expect(buildStreamTicketRequestBody('session-1')).toEqual({
      cloudAgentSessionId: 'session-1',
    });
    expect(buildStreamTicketRequestBody('session-1', '')).toEqual({
      cloudAgentSessionId: 'session-1',
    });
    expect(streamTicketRequestSchema.parse(buildStreamTicketRequestBody('session-1'))).toEqual({
      cloudAgentSessionId: 'session-1',
    });
  });

  it('accepts a non-empty ticket and numeric expiresAt', () => {
    expect(parseStreamTicketResponse({ ticket: 'ticket-1', expiresAt: 123 })).toEqual({
      ok: true,
      ticket: 'ticket-1',
      expiresAt: 123,
    });
  });

  it.each([
    [null, 'ticket'],
    [{}, 'ticket'],
    [{ ticket: '', expiresAt: 123 }, 'ticket'],
    [{ ticket: 123, expiresAt: 123 }, 'ticket'],
    [{ ticket: 'ticket-1' }, 'expiresAt'],
    [{ ticket: 'ticket-1', expiresAt: 'soon' }, 'expiresAt'],
  ])('rejects malformed payload %j', (payload, reason) => {
    expect(parseStreamTicketResponse(payload)).toEqual({ ok: false, reason });
  });

  it('reads a non-empty refusal error and falls back otherwise', async () => {
    await expect(
      readStreamTicketRefusalMessage(Response.json({ error: 'Unauthorized' }))
    ).resolves.toBe('Unauthorized');
    await expect(readStreamTicketRefusalMessage(Response.json({ error: '' }))).resolves.toBe(
      undefined
    );
    await expect(readStreamTicketRefusalMessage(Response.json('nope'))).resolves.toBeUndefined();
    await expect(
      readStreamTicketRefusalMessage(new Response('<html>bad</html>', { status: 502 }))
    ).resolves.toBeUndefined();
  });
});

describe('requestCloudAgentStreamTicket', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('POSTs the canonical route with token, organization, and signal', async () => {
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ ticket: 'ticket-1', expiresAt: 123 }));
    const controller = new AbortController();

    await expect(
      requestCloudAgentStreamTicket('session-1', {
        baseUrl: 'https://api.test',
        organizationId: 'org-1',
        token: 'token-1',
        signal: controller.signal,
      })
    ).resolves.toEqual({ ticket: 'ticket-1', expiresAt: 123 });
    expect(fetchMock).toHaveBeenCalledWith(`https://api.test${CLOUD_AGENT_STREAM_TICKET_PATH}`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-1',
      },
      body: JSON.stringify({ cloudAgentSessionId: 'session-1', organizationId: 'org-1' }),
      signal: expect.any(AbortSignal),
    });
    const requestSignal = fetchMock.mock.calls[0]?.[1]?.signal;
    expect(requestSignal).not.toBe(controller.signal);
  });

  it('omits absent or empty tokens and organizationId', async () => {
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ ticket: 'ticket-1', expiresAt: 123 }));

    await requestCloudAgentStreamTicket('session-1', { baseUrl: 'https://api.test', token: '' });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.test/api/cloud-agent-next/sessions/stream-ticket',
      {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cloudAgentSessionId: 'session-1' }),
        signal: expect.any(AbortSignal),
      }
    );
  });

  it('applies the default deadline with no timeout or signal', async () => {
    jest.useFakeTimers();
    try {
      let requestSignal: AbortSignal | undefined;
      jest.spyOn(globalThis, 'fetch').mockImplementationOnce((_input, init) => {
        requestSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError'))
          );
        });
      });

      const pending = requestCloudAgentStreamTicket('session-1', { baseUrl: 'https://api.test' });
      await Promise.resolve();
      expect(requestSignal).toBeInstanceOf(AbortSignal);
      expect(requestSignal?.aborted).toBe(false);
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(DEFAULT_STREAM_TICKET_TIMEOUT_MS - 1);
      expect(requestSignal?.aborted).toBe(false);
      jest.advanceTimersByTime(1);
      await expect(pending).rejects.toMatchObject({
        name: 'StreamTicketFetchError',
        retryable: true,
      });
      expect(requestSignal?.aborted).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('lets an explicit timeoutMs override the default and clears it on success', async () => {
    jest.useFakeTimers();
    try {
      let requestSignal: AbortSignal | undefined;
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementationOnce((_input, init) => {
        requestSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError'))
          );
        });
      });

      const pending = requestCloudAgentStreamTicket('session-1', {
        baseUrl: 'https://api.test',
        timeoutMs: 50,
      });
      await Promise.resolve();
      expect(jest.getTimerCount()).toBe(1);
      jest.advanceTimersByTime(49);
      expect(requestSignal?.aborted).toBe(false);
      jest.advanceTimersByTime(1);
      await expect(pending).rejects.toMatchObject({
        name: 'StreamTicketFetchError',
        retryable: true,
      });
      expect(jest.getTimerCount()).toBe(0);

      fetchSpy.mockResolvedValueOnce(Response.json({ ticket: 'ticket-1', expiresAt: 123 }));
      await requestCloudAgentStreamTicket('session-1', { baseUrl: 'https://api.test' });
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.restoreAllMocks();
      jest.useRealTimers();
    }
  });

  it('throws StreamTicketHttpError carrying status and refusal message', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ error: 'Forbidden' }, { status: 403 }));

    await expect(
      requestCloudAgentStreamTicket('session-1', { baseUrl: 'https://api.test' })
    ).rejects.toMatchObject({
      name: 'StreamTicketHttpError',
      status: 403,
      message: 'Forbidden',
      retryable: false,
    });
  });

  it('classifies 429 and 5xx as retryable and parses Retry-After', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json({ error: 'Rate limited' }, { status: 429, headers: { 'Retry-After': '5' } })
      );
    await expect(
      requestCloudAgentStreamTicket('session-1', { baseUrl: 'https://api.test' })
    ).rejects.toMatchObject({
      name: 'StreamTicketHttpError',
      status: 429,
      message: 'Rate limited',
      retryable: true,
      retryAfterMs: 5_000,
    });

    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('<html>Bad Gateway</html>', { status: 502 }));
    await expect(
      requestCloudAgentStreamTicket('session-1', { baseUrl: 'https://api.test' })
    ).rejects.toMatchObject({
      name: 'StreamTicketHttpError',
      status: 502,
      message: 'Failed to get stream ticket',
      retryable: true,
    });
  });

  it('wraps fetch rejections and body-read failures as retryable fetch errors', async () => {
    jest.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(
      requestCloudAgentStreamTicket('session-1', { baseUrl: 'https://api.test' })
    ).rejects.toMatchObject({
      name: 'StreamTicketFetchError',
      message: 'Failed to get stream ticket',
      retryable: true,
      responseReceived: false,
    });

    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new TypeError('stream aborted'));
          },
        }),
        { status: 200 }
      )
    );
    await expect(
      requestCloudAgentStreamTicket('session-1', { baseUrl: 'https://api.test' })
    ).rejects.toMatchObject({
      name: 'StreamTicketFetchError',
      message: 'Failed to get stream ticket',
      retryable: true,
      responseReceived: true,
    });
  });

  it('marks caller aborts as non-retryable and timeouts as retryable', async () => {
    const controller = new AbortController();
    jest.spyOn(globalThis, 'fetch').mockImplementationOnce(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError'))
          );
        })
    );
    const callerAborted = requestCloudAgentStreamTicket('session-1', {
      baseUrl: 'https://api.test',
      signal: controller.signal,
    });
    controller.abort();
    await expect(callerAborted).rejects.toMatchObject({
      name: 'StreamTicketFetchError',
      message: 'Failed to get stream ticket',
      retryable: false,
    });

    jest.spyOn(globalThis, 'fetch').mockImplementationOnce((_input, init) =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(streamController) {
              init?.signal?.addEventListener('abort', () =>
                streamController.error(new DOMException('Aborted', 'AbortError'))
              );
            },
            pull() {
              return new Promise(() => {});
            },
          }),
          { status: 200 }
        )
      )
    );
    await expect(
      requestCloudAgentStreamTicket('session-1', {
        baseUrl: 'https://api.test',
        timeoutMs: 10,
      })
    ).rejects.toMatchObject({
      name: 'StreamTicketFetchError',
      message: 'Failed to get stream ticket',
      retryable: true,
    });
  });

  it('falls back to the generic refusal message and rejects malformed ok payloads', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 500 }));
    const fallback = await requestCloudAgentStreamTicket('session-1', {
      baseUrl: 'https://api.test',
    }).catch((error: unknown) => error);
    expect(fallback).toBeInstanceOf(StreamTicketHttpError);
    expect((fallback as StreamTicketHttpError).status).toBe(500);
    expect((fallback as Error).message).toBe('Failed to get stream ticket');

    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ expiresAt: 123 }));
    await expect(
      requestCloudAgentStreamTicket('session-1', { baseUrl: 'https://api.test' })
    ).rejects.toThrow('Missing ticket in stream-ticket response');

    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('<html>not json</html>', { status: 200 }));
    await expect(
      requestCloudAgentStreamTicket('session-1', { baseUrl: 'https://api.test' })
    ).rejects.toMatchObject({
      name: 'StreamTicketFetchError',
      message: 'Missing ticket in stream-ticket response',
      retryable: false,
    });
  });
});
