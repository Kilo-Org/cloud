import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  fetchCloudAgentStreamTicket,
  fetchPersonalAgentHistoryStreamTicket,
  StreamTicketHttpError,
} from './cloud-agent-stream-ticket';
import { bumpAuthEpoch, currentAuthEpoch } from './auth/auth-epoch';

const getAuthTokenForRequestMock = vi.hoisted(() => vi.fn());
const fetchMock = vi.hoisted(() => vi.fn());
const accessTokenMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/uts-session', () => ({ mobileAccessToken: accessTokenMock }));

vi.mock('@/lib/auth/token-owner', () => ({
  getAuthTokenForRequest: getAuthTokenForRequestMock,
}));
vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'https://api.test',
  WEB_BASE_URL: 'http://localhost:3000',
}));

function okResponse(body: unknown): { ok: boolean; json: () => Promise<unknown> } {
  return { ok: true, json: vi.fn().mockResolvedValue(body) };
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
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer tok-1',
        },
        body: JSON.stringify({ cloudAgentSessionId: 'agent-1', organizationId: 'org-1' }),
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

  it('gets a personal history ticket with the exact Web scope and never the generic token', async () => {
    accessTokenMock.mockResolvedValueOnce('history-token');
    fetchMock.mockResolvedValue(okResponse({ ticket: 'history-ticket', expiresAt: 123 }));

    const epoch = currentAuthEpoch();
    await expect(fetchPersonalAgentHistoryStreamTicket('agent-1', epoch)).resolves.toEqual({
      ticket: 'history-ticket',
      expiresAt: 123,
    });
    expect(accessTokenMock).toHaveBeenCalledWith(
      'kilo-api:cloud-agent.sessions.read',
      'http://localhost:3000',
      epoch
    );
    expect(getAuthTokenForRequestMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/api/cloud-agent-next/sessions/stream-ticket',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer history-token' }),
        body: JSON.stringify({ cloudAgentSessionId: 'agent-1' }),
        credentials: 'omit',
        redirect: 'error',
      })
    );

    fetchMock.mockClear();
    accessTokenMock.mockImplementationOnce(async () => {
      bumpAuthEpoch();
      return 'retired-token';
    });
    await expect(fetchPersonalAgentHistoryStreamTicket('agent-1', epoch)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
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
    fetchMock.mockResolvedValue(okResponse({ ticket: 't-1', expiresAt: 123 }));
    const controller = new AbortController();

    await fetchCloudAgentStreamTicket('agent-1', undefined, { signal: controller.signal });

    const init = fetchMock.mock.calls[0]?.[1] as { signal?: AbortSignal };
    expect(init.signal).toBe(controller.signal);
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
