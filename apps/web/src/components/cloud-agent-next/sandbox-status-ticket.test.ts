import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  fetchSandboxStatusTicket,
  isRetryableSandboxTicketError,
  sandboxStatusTicketRefusalStatus,
} from './sandbox-status-ticket';

const originalFetch = globalThis.fetch;
const fetchMock = jest.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  globalThis.fetch = fetchMock;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the promise to reject');
}

describe('fetchSandboxStatusTicket', () => {
  it('requests the status ticket for the session and returns it', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ticket: 'ticket-1', expiresAt: 123 }));

    await expect(
      fetchSandboxStatusTicket({ cloudAgentSessionId: 'workspace_1', organizationId: 'org-1' })
    ).resolves.toEqual({ ticket: 'ticket-1', expiresAt: 123 });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/cloud-agent-next/sessions/stream-ticket',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ cloudAgentSessionId: 'workspace_1', organizationId: 'org-1' }),
      })
    );
  });

  it('omits an absent organization from the request', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ticket: 'ticket-1', expiresAt: 123 }));

    await fetchSandboxStatusTicket({ cloudAgentSessionId: 'workspace_1' });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/cloud-agent-next/sessions/stream-ticket',
      expect.objectContaining({ body: JSON.stringify({ cloudAgentSessionId: 'workspace_1' }) })
    );
  });

  it.each([408, 429, 500, 503])(
    'marks a %s refusal as retryable without a refusal status',
    async status => {
      fetchMock.mockResolvedValue(jsonResponse(status, { error: 'Temporarily unavailable' }));

      const error = await captureError(
        fetchSandboxStatusTicket({ cloudAgentSessionId: 'workspace_1' })
      );

      expect(isRetryableSandboxTicketError(error)).toBe(true);
      expect(sandboxStatusTicketRefusalStatus(error)).toBeNull();
    }
  );

  it.each([400, 401, 403, 404])('carries a %s refusal as final with its status', async status => {
    fetchMock.mockResolvedValue(jsonResponse(status, { error: 'Refused' }));

    const error = await captureError(
      fetchSandboxStatusTicket({ cloudAgentSessionId: 'workspace_1' })
    );

    expect(isRetryableSandboxTicketError(error)).toBe(false);
    expect(sandboxStatusTicketRefusalStatus(error)).toBe(status);
  });

  it('marks a network failure as retryable without a refusal status', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

    const error = await captureError(
      fetchSandboxStatusTicket({ cloudAgentSessionId: 'workspace_1' })
    );

    expect(isRetryableSandboxTicketError(error)).toBe(true);
    expect(sandboxStatusTicketRefusalStatus(error)).toBeNull();
  });

  it('rethrows an abort without marking it retryable or as a refusal', async () => {
    fetchMock.mockRejectedValue(Object.assign(new Error('Aborted'), { name: 'AbortError' }));

    const error = await captureError(
      fetchSandboxStatusTicket({ cloudAgentSessionId: 'workspace_1' })
    );

    expect(error).toMatchObject({ name: 'AbortError' });
    expect(isRetryableSandboxTicketError(error)).toBe(false);
    expect(sandboxStatusTicketRefusalStatus(error)).toBeNull();
  });

  it.each([
    ['missing fields', { ticket: 'ticket-1' }],
    ['an empty ticket', { ticket: '', expiresAt: 123 }],
    ['a non-object body', 'ticket-1'],
  ])('marks a response with %s as final', async (_case, body) => {
    fetchMock.mockResolvedValue(jsonResponse(200, body));

    const error = await captureError(
      fetchSandboxStatusTicket({ cloudAgentSessionId: 'workspace_1' })
    );

    expect(isRetryableSandboxTicketError(error)).toBe(false);
    expect(sandboxStatusTicketRefusalStatus(error)).toBeNull();
  });
});
