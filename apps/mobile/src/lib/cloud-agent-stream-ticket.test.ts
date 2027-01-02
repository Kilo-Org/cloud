import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StreamTicketFetchError } from '@kilocode/cloud-agent-sdk';

import { fetchCloudAgentStreamTicket, StreamTicketHttpError } from './cloud-agent-stream-ticket';

const getAuthTokenForRequestMock = vi.hoisted(() => vi.fn());
const fetchMock = vi.hoisted(() => vi.fn());

// The ticket read mints its authorization from the grant, which a Node test has none of.
vi.mock('@/lib/auth/uts-api', () => ({ kiloApiAccessToken: getAuthTokenForRequestMock }));
vi.mock('@/lib/config', () => ({
  WEB_BASE_URL: 'https://api.example.com',
  API_BASE_URL: 'https://api.test',
}));

function okResponse(body: unknown): {
  ok: boolean;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
} {
  return {
    ok: true,
    json: vi.fn().mockResolvedValue(body),
    text: vi.fn().mockResolvedValue(JSON.stringify(body)),
  };
}

function errorResponse(status: number, body: unknown): Response {
  return Response.json(body, { status });
}

beforeEach(() => {
  getAuthTokenForRequestMock.mockReset();
  getAuthTokenForRequestMock.mockResolvedValue('tok-1');
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fetchCloudAgentStreamTicket', () => {
  it('POSTs the stream-ticket route with the bearer header and org body', async () => {
    fetchMock.mockResolvedValue(okResponse({ ticket: 't-1', expiresAt: 123 }));

    await expect(fetchCloudAgentStreamTicket('agent-1', 'org-1')).resolves.toEqual({
      ticket: 't-1',
      expiresAt: 123,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.test/api/cloud-agent-next/sessions/stream-ticket',
      {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer tok-1',
        },
        body: JSON.stringify({ cloudAgentSessionId: 'agent-1', organizationId: 'org-1' }),
        signal: expect.any(AbortSignal),
      }
    );
  });

  it('omits the Authorization header when no token is held', async () => {
    getAuthTokenForRequestMock.mockResolvedValue(null);
    fetchMock.mockResolvedValue(okResponse({ ticket: 't-1', expiresAt: 123 }));

    await fetchCloudAgentStreamTicket('agent-1');

    const init = fetchMock.mock.calls[0]?.[1] as { headers: Record<string, string> };
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('omits an empty-string organizationId from the body', async () => {
    fetchMock.mockResolvedValue(okResponse({ ticket: 't-1', expiresAt: 123 }));

    await fetchCloudAgentStreamTicket('agent-1', '');

    const init = fetchMock.mock.calls[0]?.[1] as { body: string };
    expect(JSON.parse(init.body)).toEqual({ cloudAgentSessionId: 'agent-1' });
  });

  it('throws the server error message when the response is not ok', async () => {
    fetchMock.mockResolvedValue(errorResponse(500, { error: 'server exploded' }));

    await expect(fetchCloudAgentStreamTicket('agent-1')).rejects.toThrow('server exploded');
  });

  it('falls back to the generic message when a failed response carries no error', async () => {
    fetchMock.mockResolvedValue(errorResponse(500, {}));

    await expect(fetchCloudAgentStreamTicket('agent-1')).rejects.toThrow(
      'Failed to get stream ticket'
    );
  });

  it.each([400, 401, 403, 404, 410, 500])(
    'carries the HTTP status (%s) so a caller can tell a refusal from a blip',
    async status => {
      fetchMock.mockResolvedValue(errorResponse(status, { error: 'no stream for you' }));

      const rejection = await fetchCloudAgentStreamTicket('agent-1').catch(
        (error: unknown) => error
      );

      expect(rejection).toBeInstanceOf(StreamTicketHttpError);
      expect((rejection as StreamTicketHttpError).status).toBe(status);
      expect((rejection as Error).message).toBe('no stream for you');
    }
  );

  it('carries the status when a refused response body is not JSON', async () => {
    fetchMock.mockResolvedValue(new Response('<html>bad gateway</html>', { status: 403 }));

    const rejection = await fetchCloudAgentStreamTicket('agent-1').catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(StreamTicketHttpError);
    expect((rejection as StreamTicketHttpError).status).toBe(403);
    expect((rejection as Error).message).toBe('Failed to get stream ticket');
  });

  it('carries the status when a refused response has no body at all', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 404 }));

    const rejection = await fetchCloudAgentStreamTicket('agent-1').catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(StreamTicketHttpError);
    expect((rejection as StreamTicketHttpError).status).toBe(404);
    expect((rejection as Error).message).toBe('Failed to get stream ticket');
  });

  it('carries the status when a refused response body is a JSON scalar', async () => {
    fetchMock.mockResolvedValue(Response.json('nope', { status: 400 }));

    const rejection = await fetchCloudAgentStreamTicket('agent-1').catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(StreamTicketHttpError);
    expect((rejection as StreamTicketHttpError).status).toBe(400);
    expect((rejection as Error).message).toBe('Failed to get stream ticket');
  });

  it('forwards an AbortSignal so the caller can cancel the request', async () => {
    let resolveFetchInit: (init: RequestInit | undefined) => void = () => {
      throw new Error('fetch was called before the handler was installed');
    };
    const fetchInit = new Promise<RequestInit | undefined>(resolve => {
      resolveFetchInit = resolve;
    });
    fetchMock.mockImplementation((_input: string, init?: RequestInit) => {
      resolveFetchInit(init);
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });
    const controller = new AbortController();

    const captureOutcome = async (): Promise<unknown> => {
      try {
        return await fetchCloudAgentStreamTicket('agent-1', undefined, {
          signal: controller.signal,
        });
      } catch (error) {
        return error;
      }
    };
    const pending = captureOutcome();

    const init = await fetchInit;
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.signal).not.toBe(controller.signal);
    expect(init?.signal?.aborted).toBe(false);

    controller.abort();

    expect(init?.signal?.aborted).toBe(true);
    const rejection = await pending;
    expect(rejection).toBeInstanceOf(StreamTicketFetchError);
    expect((rejection as StreamTicketFetchError).retryable).toBe(false);
  });

  it('applies timeoutMs to the ticket request', async () => {
    fetchMock.mockImplementation(
      (_input: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        })
    );

    const rejection = await fetchCloudAgentStreamTicket('agent-1', undefined, {
      timeoutMs: 10,
    }).catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(StreamTicketFetchError);
    expect((rejection as StreamTicketFetchError).retryable).toBe(true);
  });

  it('builds the timeout deadline without AbortSignal.timeout or AbortSignal.any', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const any = vi.spyOn(AbortSignal, 'any');
    timeout.mockImplementation(() => {
      throw new TypeError('AbortSignal.timeout is not a function');
    });
    any.mockImplementation(() => {
      throw new TypeError('AbortSignal.any is not a function');
    });
    fetchMock.mockImplementation(
      (_input: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        })
    );

    const rejection = await fetchCloudAgentStreamTicket('agent-1', undefined, {
      timeoutMs: 10,
      signal: new AbortController().signal,
    }).catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(StreamTicketFetchError);
    expect((rejection as StreamTicketFetchError).retryable).toBe(true);
  });

  it('throws when ticket is missing from an ok response', async () => {
    fetchMock.mockResolvedValue(okResponse({ expiresAt: 123 }));

    await expect(fetchCloudAgentStreamTicket('agent-1')).rejects.toThrow(
      'Missing ticket in stream-ticket response'
    );
  });

  it('throws when expiresAt is missing from an ok response', async () => {
    fetchMock.mockResolvedValue(okResponse({ ticket: 't-1' }));

    await expect(fetchCloudAgentStreamTicket('agent-1')).rejects.toThrow(
      'Missing expiresAt in stream-ticket response'
    );
  });

  it('rejects a non-string ticket through the zod contract', async () => {
    fetchMock.mockResolvedValue(okResponse({ ticket: 123, expiresAt: 123 }));

    await expect(fetchCloudAgentStreamTicket('agent-1')).rejects.toThrow();
  });
});
