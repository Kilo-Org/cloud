import * as z from 'zod';

const streamTicketResponseSchema = z.object({
  ticket: z.string().min(1),
  expiresAt: z.number().finite(),
});

const streamTicketErrorSchema = z.object({
  error: z.string().min(1).optional(),
});

export class StreamTicketFetchError extends Error {
  /** True for network errors, 429 and 5xx; permanent refusals fail at once. */
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = 'StreamTicketFetchError';
    this.retryable = retryable;
  }
}

export async function fetchStreamTicket(
  sessionId: string,
  organizationId?: string
): Promise<{ ticket: string; expiresAt: number }> {
  const body: { cloudAgentSessionId: string; organizationId?: string } = {
    cloudAgentSessionId: sessionId,
  };
  if (organizationId) {
    body.organizationId = organizationId;
  }
  let response: Response;
  try {
    response = await fetch('/api/cloud-agent-next/sessions/stream-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new StreamTicketFetchError('Failed to get stream ticket', true);
  }
  if (!response.ok) {
    const retryable = response.status === 429 || response.status >= 500;
    const rawError: unknown = await response.json().catch(() => null);
    const parsedError = streamTicketErrorSchema.safeParse(rawError);
    const message = parsedError.success
      ? (parsedError.data.error ?? 'Failed to get stream ticket')
      : 'Failed to get stream ticket';
    throw new StreamTicketFetchError(message, retryable);
  }
  const rawPayload: unknown = await response.json().catch(() => null);
  const parsed = streamTicketResponseSchema.safeParse(rawPayload);
  if (!parsed.success) {
    throw new StreamTicketFetchError('Invalid stream-ticket response', false);
  }
  return parsed.data;
}
