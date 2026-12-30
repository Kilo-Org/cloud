import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createStreamTicketAuthTracker, requestChatStreamTicket } from './chat-stream-ticket';
import { StreamTicketFetchError } from '@kilocode/cloud-agent-sdk';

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

describe('requestChatStreamTicket', () => {
  it('requests the ticket and clears the sign-in flag', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ticket: 'ticket-1', expiresAt: 123 }));
    const onAuthenticationRequired = jest.fn();
    const onRequestFailed = jest.fn();

    await expect(
      requestChatStreamTicket({
        cloudAgentSessionId: 'workspace_1',
        organizationId: 'org-1',
        onAuthenticationRequired,
        onRequestFailed,
      })
    ).resolves.toEqual({ ticket: 'ticket-1', expiresAt: 123 });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/cloud-agent-next/sessions/stream-ticket',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ cloudAgentSessionId: 'workspace_1', organizationId: 'org-1' }),
      })
    );
    expect(onAuthenticationRequired).toHaveBeenCalledWith(false);
    expect(onRequestFailed).not.toHaveBeenCalled();
  });

  it('reports a 401 as a sign-out and keeps its refusal message', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { error: 'Unauthorized' }));
    const onAuthenticationRequired = jest.fn();
    const onRequestFailed = jest.fn();

    const error = await captureError(
      requestChatStreamTicket({
        cloudAgentSessionId: 'workspace_1',
        onAuthenticationRequired,
        onRequestFailed,
      })
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('Unauthorized');
    expect(onAuthenticationRequired).toHaveBeenCalledWith(true);
    // A refused request reached the route, which logs it itself.
    expect(onRequestFailed).not.toHaveBeenCalled();
  });

  it('does not report a sign-out for an access refusal', async () => {
    fetchMock.mockResolvedValue(jsonResponse(403, { error: 'Session not found or access denied' }));
    const onAuthenticationRequired = jest.fn();
    const onRequestFailed = jest.fn();

    const error = await captureError(
      requestChatStreamTicket({
        cloudAgentSessionId: 'workspace_1',
        onAuthenticationRequired,
        onRequestFailed,
      })
    );

    expect((error as Error).message).toBe('Session not found or access denied');
    expect(onAuthenticationRequired).not.toHaveBeenCalled();
    expect(onRequestFailed).not.toHaveBeenCalled();
  });

  it('reports a request that got no answer, which the server cannot log', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const onAuthenticationRequired = jest.fn();
    const onRequestFailed = jest.fn();

    const error = await captureError(
      requestChatStreamTicket({
        cloudAgentSessionId: 'workspace_1',
        onAuthenticationRequired,
        onRequestFailed,
      })
    );

    expect(error).toBeInstanceOf(StreamTicketFetchError);
    expect((error as StreamTicketFetchError).retryable).toBe(true);
    expect(onRequestFailed).toHaveBeenCalledTimes(1);
    expect(onAuthenticationRequired).not.toHaveBeenCalled();
  });

  it('does not report a body-read failure after the server answered', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new TypeError('stream aborted'));
          },
        }),
        { status: 200 }
      )
    );
    const onAuthenticationRequired = jest.fn();
    const onRequestFailed = jest.fn();

    const error = await captureError(
      requestChatStreamTicket({
        cloudAgentSessionId: 'workspace_1',
        onAuthenticationRequired,
        onRequestFailed,
      })
    );

    expect(error).toBeInstanceOf(StreamTicketFetchError);
    expect((error as StreamTicketFetchError).retryable).toBe(true);
    expect((error as StreamTicketFetchError).responseReceived).toBe(true);
    expect(onRequestFailed).not.toHaveBeenCalled();
    expect(onAuthenticationRequired).not.toHaveBeenCalled();
  });

  it('keeps the sign-in flag when a 200 body is not a usable ticket', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ticket: 'ticket-1' }));
    const onAuthenticationRequired = jest.fn();
    const onRequestFailed = jest.fn();

    const error = await captureError(
      requestChatStreamTicket({
        cloudAgentSessionId: 'workspace_1',
        onAuthenticationRequired,
        onRequestFailed,
      })
    );

    expect((error as Error).message).toBe('Invalid stream ticket response');
    expect(onAuthenticationRequired).not.toHaveBeenCalled();
    expect(onRequestFailed).not.toHaveBeenCalled();
  });

  it('keeps the sign-in flag when a 200 body is not JSON', async () => {
    fetchMock.mockResolvedValue(new Response('not-json', { status: 200 }));
    const onAuthenticationRequired = jest.fn();

    const error = await captureError(
      requestChatStreamTicket({
        cloudAgentSessionId: 'workspace_1',
        onAuthenticationRequired,
        onRequestFailed: jest.fn(),
      })
    );

    expect((error as Error).message).toBe('Invalid stream ticket response');
    expect(onAuthenticationRequired).not.toHaveBeenCalled();
  });
});

describe('createStreamTicketAuthTracker', () => {
  function createTracker() {
    let refusedFor: string | null = null;
    const tracker = createStreamTicketAuthTracker(
      () => refusedFor,
      sessionId => {
        refusedFor = sessionId;
      }
    );
    return { tracker, refused: () => refusedFor };
  }

  it('keeps a refusal for the current chat when a late response for another chat succeeds', () => {
    const { tracker, refused } = createTracker();
    const chatA = tracker.begin('workspace_a');
    const chatB = tracker.begin('workspace_b');

    chatB(true);
    expect(refused()).toBe('workspace_b');

    // The reader switched to B; A's late success must not clear B's notice.
    chatA(false);
    expect(refused()).toBe('workspace_b');
  });

  it('lets only the latest request for a chat set or clear its notice', () => {
    const { tracker, refused } = createTracker();
    const first = tracker.begin('workspace_a');
    first(true);
    expect(refused()).toBe('workspace_a');

    const second = tracker.begin('workspace_a');
    second(false);
    expect(refused()).toBeNull();

    // A superseded refusal does not bring the notice back.
    first(true);
    expect(refused()).toBeNull();
  });
});
