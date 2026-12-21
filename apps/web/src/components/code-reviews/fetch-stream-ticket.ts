import {
  buildStreamTicketRequestBody,
  CLOUD_AGENT_STREAM_TICKET_PATH,
  parseStreamTicketResponse,
  readStreamTicketRefusalMessage,
} from '@kilocode/cloud-agent-sdk';

const MAX_RETRY_AFTER_MS = 60_000;
const STREAM_TICKET_TIMEOUT_MS = 15_000;

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS) : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isFinite(dateMs)) return undefined;
  const deltaMs = dateMs - Date.now();
  return deltaMs > 0 ? Math.min(deltaMs, MAX_RETRY_AFTER_MS) : undefined;
}

export class StreamTicketFetchError extends Error {
  /** True for network errors, 429 and 5xx; permanent refusals fail at once. */
  readonly retryable: boolean;
  /** Optional server-advertised retry cooldown in milliseconds (from `Retry-After`). */
  readonly retryAfterMs?: number;

  constructor(message: string, retryable: boolean, retryAfterMs?: number) {
    super(message);
    this.name = 'StreamTicketFetchError';
    this.retryable = retryable;
    if (retryAfterMs !== undefined) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}

export async function fetchStreamTicket(
  sessionId: string,
  organizationId?: string,
  options?: { signal?: AbortSignal }
): Promise<{ ticket: string; expiresAt: number }> {
  const callerSignal = options?.signal;
  if (callerSignal?.aborted) {
    throw new StreamTicketFetchError('Review stream disconnected', false);
  }
  const timeoutSignal = AbortSignal.timeout(STREAM_TICKET_TIMEOUT_MS);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
  let response: Response;
  try {
    response = await fetch(CLOUD_AGENT_STREAM_TICKET_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildStreamTicketRequestBody(sessionId, organizationId)),
      signal,
    });
  } catch {
    if (callerSignal?.aborted) {
      throw new StreamTicketFetchError('Review stream disconnected', false);
    }
    throw new StreamTicketFetchError('Failed to get stream ticket', true);
  }
  if (!response.ok) {
    const retryable = response.status === 429 || response.status >= 500;
    const retryAfterMs = retryable
      ? parseRetryAfterMs(response.headers?.get('retry-after') ?? null)
      : undefined;
    const message =
      (await readStreamTicketRefusalMessage(response)) ?? 'Failed to get stream ticket';
    throw new StreamTicketFetchError(message, retryable, retryAfterMs);
  }
  let rawText: string;
  try {
    rawText = await response.text();
  } catch {
    if (callerSignal?.aborted) {
      throw new StreamTicketFetchError('Review stream disconnected', false);
    }
    throw new StreamTicketFetchError('Failed to get stream ticket', true);
  }
  let rawPayload: unknown;
  try {
    rawPayload = JSON.parse(rawText);
  } catch {
    rawPayload = null;
  }
  const parsed = parseStreamTicketResponse(rawPayload);
  if (!parsed.ok) {
    throw new StreamTicketFetchError(
      parsed.reason === 'ticket'
        ? 'Missing ticket in stream-ticket response'
        : 'Missing expiresAt in stream-ticket response',
      false
    );
  }
  return { ticket: parsed.ticket, expiresAt: parsed.expiresAt };
}
