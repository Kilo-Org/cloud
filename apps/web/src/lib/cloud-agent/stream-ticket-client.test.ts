import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  isTerminalStreamTicketFailure,
  requestStreamTicket,
  shouldRetryStreamTicketRequest,
  StreamTicketError,
  streamTicketRefusalStatus,
} from './stream-ticket-client';

const mockFetch = jest.fn<typeof fetch>();
global.fetch = mockFetch;

function answer(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

describe('requestStreamTicket', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  afterEach(() => {
    mockFetch.mockReset();
  });

  it('requests a ticket with the browser session and returns its fields', async () => {
    mockFetch.mockResolvedValue(answer(200, { ticket: 't', expiresAt: 123 }));

    await expect(
      requestStreamTicket({ cloudAgentSessionId: 'workspace_1', organizationId: 'org-1' })
    ).resolves.toEqual({ ticket: 't', expiresAt: 123 });

    expect(mockFetch).toHaveBeenCalledWith(
      '/api/cloud-agent-next/sessions/stream-ticket',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cloudAgentSessionId: 'workspace_1', organizationId: 'org-1' }),
      })
    );
  });

  it('omits an absent organization', async () => {
    mockFetch.mockResolvedValue(answer(200, { ticket: 't', expiresAt: 123 }));

    await requestStreamTicket({ cloudAgentSessionId: 'workspace_1' });

    expect(mockFetch).toHaveBeenCalledWith(
      '/api/cloud-agent-next/sessions/stream-ticket',
      expect.objectContaining({ body: JSON.stringify({ cloudAgentSessionId: 'workspace_1' }) })
    );
  });

  it('carries the HTTP status and the server reason of a refusal', async () => {
    mockFetch.mockResolvedValue(answer(401, { error: 'Unauthorized' }));

    const failure = requestStreamTicket({ cloudAgentSessionId: 'workspace_1' });

    await expect(failure).rejects.toBeInstanceOf(StreamTicketError);
    await expect(failure).rejects.toMatchObject({ status: 401, message: 'Unauthorized' });
  });

  it('keeps a refusal readable when its body is not JSON', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 403,
      json: () => Promise.reject(new Error('not json')),
    } as unknown as Response);

    await expect(requestStreamTicket({ cloudAgentSessionId: 'workspace_1' })).rejects.toMatchObject(
      { status: 403, message: 'Failed to get stream ticket' }
    );
  });

  it('rejects a success answer without the ticket fields', async () => {
    mockFetch.mockResolvedValue(answer(200, { ticket: 't' }));

    await expect(requestStreamTicket({ cloudAgentSessionId: 'workspace_1' })).rejects.toThrow(
      'Invalid stream-ticket response'
    );
  });
});

describe('isTerminalStreamTicketFailure', () => {
  it.each([400, 401, 403, 404])('stops on a %i refusal', status => {
    expect(isTerminalStreamTicketFailure(new StreamTicketError(status, 'refused'))).toBe(true);
  });

  it.each([408, 429, 500, 503])('retries a %i failure', status => {
    expect(isTerminalStreamTicketFailure(new StreamTicketError(status, 'later'))).toBe(false);
  });

  it('retries an error that carries no status', () => {
    expect(isTerminalStreamTicketFailure(new Error('network'))).toBe(false);
  });
});

describe('streamTicketRefusalStatus', () => {
  it.each([400, 401, 403, 404])('reports the %i status of a refusal', status => {
    expect(streamTicketRefusalStatus(new StreamTicketError(status, 'refused'))).toBe(status);
  });

  it.each([408, 429, 500, 503])('reports no refusal for a %i failure', status => {
    expect(streamTicketRefusalStatus(new StreamTicketError(status, 'later'))).toBeNull();
  });

  it('reports no refusal for an error that carries no status', () => {
    expect(streamTicketRefusalStatus(new Error('network'))).toBeNull();
  });
});

describe('shouldRetryStreamTicketRequest', () => {
  it('spends at most two retries on a transient failure', () => {
    const failure = new StreamTicketError(503, 'later');
    expect(shouldRetryStreamTicketRequest(0, failure)).toBe(true);
    expect(shouldRetryStreamTicketRequest(1, failure)).toBe(true);
    expect(shouldRetryStreamTicketRequest(2, failure)).toBe(false);
  });

  it('never retries a refusal', () => {
    expect(shouldRetryStreamTicketRequest(0, new StreamTicketError(401, 'Unauthorized'))).toBe(
      false
    );
  });
});
