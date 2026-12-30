import {
  requestCloudAgentStreamTicket,
  StreamTicketFetchError,
  StreamTicketHttpError,
} from '@kilocode/cloud-agent-sdk';

export { StreamTicketFetchError };

const STREAM_TICKET_TIMEOUT_MS = 15_000;

export async function fetchStreamTicket(
  sessionId: string,
  organizationId?: string,
  options?: { signal?: AbortSignal }
): Promise<{ ticket: string; expiresAt: number }> {
  const callerSignal = options?.signal;
  if (callerSignal?.aborted) {
    throw new StreamTicketFetchError('Review stream disconnected', false);
  }
  try {
    return await requestCloudAgentStreamTicket(sessionId, {
      baseUrl: '',
      organizationId,
      timeoutMs: STREAM_TICKET_TIMEOUT_MS,
      signal: callerSignal,
    });
  } catch (error) {
    if (callerSignal?.aborted) {
      throw new StreamTicketFetchError('Review stream disconnected', false);
    }
    if (error instanceof StreamTicketHttpError) {
      throw new StreamTicketFetchError(error.message, error.retryable, error.retryAfterMs);
    }
    if (error instanceof StreamTicketFetchError) {
      throw error;
    }
    throw new StreamTicketFetchError('Failed to get stream ticket', true);
  }
}
