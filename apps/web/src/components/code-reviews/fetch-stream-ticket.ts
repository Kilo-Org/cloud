import * as z from 'zod';

const streamTicketEnvelopeSchema = z.object({
  ticket: z.unknown().optional(),
  expiresAt: z.unknown().optional(),
});

const streamTicketValueSchema = z.string().min(1);
const streamTicketExpiresAtSchema = z.number().finite();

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
  const envelope = streamTicketEnvelopeSchema.safeParse(rawPayload);
  if (!envelope.success) {
    throw new StreamTicketFetchError('Missing ticket in stream-ticket response', false);
  }
  const ticket = streamTicketValueSchema.safeParse(envelope.data.ticket);
  if (!ticket.success) {
    throw new StreamTicketFetchError('Missing ticket in stream-ticket response', false);
  }
  const expiresAt = streamTicketExpiresAtSchema.safeParse(envelope.data.expiresAt);
  if (!expiresAt.success) {
    throw new StreamTicketFetchError('Missing expiresAt in stream-ticket response', false);
  }
  return { ticket: ticket.data, expiresAt: expiresAt.data };
}
