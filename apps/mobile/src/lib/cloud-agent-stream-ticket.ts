import {
  buildStreamTicketRequestBody,
  CLOUD_AGENT_STREAM_TICKET_PATH,
  parseStreamTicketResponse,
  readStreamTicketRefusalMessage,
  StreamTicketResponseSchema,
} from '@kilocode/cloud-agent-sdk';

import { kiloApiAccessToken } from '@/lib/auth/uts-api';
import { CLOUD_AGENT_SESSIONS_READ_SCOPE } from '@/lib/auth/uts-config';
import { API_BASE_URL } from '@/lib/config';

export { StreamTicketResponseSchema };

/**
 * The stream-ticket route refused the request with an HTTP status.
 *
 * The status is the difference a caller that only retries cannot otherwise see:
 * a client error names a session this caller may never stream (terminal — the
 * glanceable Approve drops its ask), while 5xx and transport failures are worth
 * another attempt. A bare `Failed to get stream ticket` collapses both.
 */
export class StreamTicketHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'StreamTicketHttpError';
    this.status = status;
  }
}

/** Per-request knobs; `signal` lets a bounded caller cancel the POST. */
export type FetchStreamTicketOptions = { signal?: AbortSignal };

/**
 * POST the cloud-agent stream ticket. The route, headers, body, and response
 * contract come from the shared SDK; mobile adds its UTS bearer header.
 */
export async function fetchCloudAgentStreamTicket(
  sessionId: string,
  organizationId?: string,
  options?: FetchStreamTicketOptions
): Promise<{ ticket: string; expiresAt: number }> {
  // The route needs a session; a grant that cannot mint one leaves the header off, so the route
  // answers its own 401 and the caller classifies a status instead of an unmapped throw.
  let token: string | null = null;
  try {
    token = await kiloApiAccessToken(CLOUD_AGENT_SESSIONS_READ_SCOPE);
  } catch {
    token = null;
  }
  const response = await fetch(`${API_BASE_URL}${CLOUD_AGENT_STREAM_TICKET_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(buildStreamTicketRequestBody(sessionId, organizationId)),
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) {
    throw new StreamTicketHttpError(
      response.status,
      (await readStreamTicketRefusalMessage(response)) ?? 'Failed to get stream ticket'
    );
  }
  const parsed = parseStreamTicketResponse(await response.json());
  if (!parsed.ok) {
    throw new Error(
      parsed.reason === 'ticket'
        ? 'Missing ticket in stream-ticket response'
        : 'Missing expiresAt in stream-ticket response'
    );
  }
  return { ticket: parsed.ticket, expiresAt: parsed.expiresAt };
}
