import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { QueryClient } from '@tanstack/react-query';
import {
  createSandboxStatusTicketRequests,
  isRetryableSandboxTicketError,
} from './sandbox-status-ticket';

const originalFetch = globalThis.fetch;
const fetchMock = jest.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  globalThis.fetch = fetchMock;
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
});

function ticketRequests() {
  return createSandboxStatusTicketRequests({
    queryClient: new QueryClient(),
    queryKey: ['sandbox-status-ticket'],
    cloudAgentSessionId: 'workspace_1',
  });
}

describe('sandbox status ticket requests', () => {
  it('makes one HTTP ticket request per reconnect refresh during a sustained 503', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 503 }));
    const requests = ticketRequests();
    const outcome = requests.refreshTicket().then(
      () => {
        throw new Error('Expected the ticket refresh to fail');
      },
      error => error
    );

    await jest.advanceTimersByTimeAsync(2_000);
    const error = await outcome;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(isRetryableSandboxTicketError(error)).toBe(true);
  });

  it('keeps the bounded query retries for initial acquisition', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 503 }));
    const requests = ticketRequests();
    const outcome = requests.getTicket().then(
      () => {
        throw new Error('Expected the ticket request to fail');
      },
      error => error
    );

    await jest.advanceTimersByTimeAsync(2_000);
    const error = await outcome;

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(isRetryableSandboxTicketError(error)).toBe(true);
  });
});
