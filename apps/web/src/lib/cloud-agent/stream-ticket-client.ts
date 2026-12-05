/**
 * A refused stream-ticket request. The status tells a caller a definitive
 * refusal, which the same request cannot turn into a success, from a transient
 * failure that a retry can outlast.
 */
export class StreamTicketError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'StreamTicketError';
    this.status = status;
  }
}

/**
 * A 4xx answer refuses the request itself, so retrying it only repeats the
 * same answer. A timeout and a rate limit are transient and stay retryable.
 */
export function isTerminalStreamTicketFailure(error: unknown): error is StreamTicketError {
  if (!(error instanceof StreamTicketError)) return false;
  return error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
}

/** The status of a refused ticket, or null for a failure a retry can outlast. */
export function streamTicketRefusalStatus(error: unknown): number | null {
  return isTerminalStreamTicketFailure(error) ? error.status : null;
}

/** The two retries a query spends on a transient failure, none on a refusal. */
export function shouldRetryStreamTicketRequest(failureCount: number, error: unknown): boolean {
  return failureCount < 2 && !isTerminalStreamTicketFailure(error);
}

/**
 * Requests a single-use ticket for the cloud-agent-next stream, using the
 * browser session cookie of the calling page.
 */
export async function requestStreamTicket({
  cloudAgentSessionId,
  organizationId,
  signal,
}: {
  cloudAgentSessionId: string;
  organizationId?: string;
  signal?: AbortSignal;
}): Promise<{ ticket: string; expiresAt: number }> {
  const body: Record<string, string> = { cloudAgentSessionId };
  if (organizationId) body.organizationId = organizationId;
  const response = await fetch('/api/cloud-agent-next/sessions/stream-ticket', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  const answer: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error =
      typeof answer === 'object' && answer !== null
        ? (answer as { error?: unknown }).error
        : undefined;
    throw new StreamTicketError(
      response.status,
      typeof error === 'string' && error.length > 0 ? error : 'Failed to get stream ticket'
    );
  }
  if (
    typeof answer !== 'object' ||
    answer === null ||
    typeof (answer as { ticket?: unknown }).ticket !== 'string' ||
    typeof (answer as { expiresAt?: unknown }).expiresAt !== 'number'
  ) {
    throw new Error('Invalid stream-ticket response');
  }
  const { ticket, expiresAt } = answer as { ticket: string; expiresAt: number };
  return { ticket, expiresAt };
}
