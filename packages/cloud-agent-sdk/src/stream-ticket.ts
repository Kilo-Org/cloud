import * as z from 'zod';

/** Canonical route path for the cloud-agent stream-ticket endpoint. */
export const CLOUD_AGENT_STREAM_TICKET_PATH = '/api/cloud-agent-next/sessions/stream-ticket';

/** Wire body accepted by the stream-ticket route. */
export const streamTicketRequestSchema = z.object({
  cloudAgentSessionId: z.string().min(1),
  organizationId: z.string().optional(),
});

/** Build the POST body, omitting an absent or empty organization context. */
export function buildStreamTicketRequestBody(
  cloudAgentSessionId: string,
  organizationId?: string
): { cloudAgentSessionId: string; organizationId?: string } {
  return organizationId ? { cloudAgentSessionId, organizationId } : { cloudAgentSessionId };
}

/**
 * Wire contract for the cloud-agent stream-ticket endpoint. `expiresAt` is the
 * Unix-epoch number `signStreamTicket` returns. All fields are optional here;
 * `parseStreamTicketResponse` rejects an otherwise-valid object missing
 * `ticket` or `expiresAt`.
 */
export const StreamTicketResponseSchema = z.object({
  ticket: z.string().optional(),
  expiresAt: z.number().optional(),
  error: z.string().optional(),
});

const streamTicketRefusalSchema = z.object({
  error: z.string().min(1).optional(),
});

const streamTicketEnvelopeSchema = z.object({
  ticket: z.unknown().optional(),
  expiresAt: z.unknown().optional(),
});

/**
 * The `error` field of a refused response, when its body happens to be the
 * documented object. Non-JSON, empty, scalar, or empty-error bodies fall back
 * to `undefined` so each caller can supply its own generic message.
 */
export async function readStreamTicketRefusalMessage(
  response: Response
): Promise<string | undefined> {
  try {
    const parsed = streamTicketRefusalSchema.safeParse(await response.json());
    return parsed.success ? parsed.data.error : undefined;
  } catch {
    return undefined;
  }
}

export type StreamTicketParseResult =
  | { ok: true; ticket: string; expiresAt: number }
  | { ok: false; reason: 'ticket' | 'expiresAt' };

/** The stream-ticket route refused the request with an HTTP status. */
export class StreamTicketHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'StreamTicketHttpError';
    this.status = status;
  }
}

/** Per-request knobs; `signal` lets a bounded caller cancel the POST. */
export type FetchStreamTicketOptions = { signal?: AbortSignal | undefined };

export type StreamTicketRequestOptions = FetchStreamTicketOptions & {
  baseUrl: string;
  organizationId?: string | undefined;
  token?: string | null | undefined;
};

/**
 * POST the cloud-agent stream ticket using the canonical route, body, and
 * response contract. Callers supply the base URL and optional bearer token.
 */
export async function requestCloudAgentStreamTicket(
  sessionId: string,
  options: StreamTicketRequestOptions
): Promise<{ ticket: string; expiresAt: number }> {
  const token = options.token;
  const response = await fetch(`${options.baseUrl}${CLOUD_AGENT_STREAM_TICKET_PATH}`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      ...(token === undefined || token === null || token === ''
        ? {}
        : { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(buildStreamTicketRequestBody(sessionId, options.organizationId)),
    ...(options.signal ? { signal: options.signal } : {}),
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

/** Validate a successful response body, naming the missing or malformed field. */
export function parseStreamTicketResponse(payload: unknown): StreamTicketParseResult {
  const envelope = streamTicketEnvelopeSchema.safeParse(payload);
  if (!envelope.success) {
    return { ok: false, reason: 'ticket' };
  }
  const { ticket, expiresAt } = envelope.data;
  if (typeof ticket !== 'string' || ticket.length === 0) {
    return { ok: false, reason: 'ticket' };
  }
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
    return { ok: false, reason: 'expiresAt' };
  }
  return { ok: true, ticket, expiresAt };
}
