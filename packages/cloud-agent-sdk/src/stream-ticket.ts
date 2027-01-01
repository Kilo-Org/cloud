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

/** Default deadline for a stream-ticket request, matching the code-review wrapper bound. */
export const DEFAULT_STREAM_TICKET_TIMEOUT_MS = 15_000;

const MAX_RETRY_AFTER_MS = 60_000;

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

function createRequestSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined
): { signal: AbortSignal | undefined; cleanup: () => void } {
  if (timeoutMs === undefined) return { signal, cleanup: () => {} };
  // Build the deadline with an AbortController rather than AbortSignal.timeout/any:
  // React Native's Hermes runtime provides neither static method.
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

export type StreamTicketParseResult =
  | { ok: true; ticket: string; expiresAt: number }
  | { ok: false; reason: 'ticket' | 'expiresAt' };

/**
 * A transport, body-read, or response-contract failure. `retryable` is true
 * for network/timeout/body-read failures; malformed 200 responses are not.
 */
export class StreamTicketFetchError extends Error {
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  /** True when the server answered, and only reading the response body failed. */
  readonly responseReceived: boolean;

  constructor(
    message: string,
    retryable: boolean,
    retryAfterMs?: number,
    responseReceived: boolean = false
  ) {
    super(message);
    this.name = 'StreamTicketFetchError';
    this.retryable = retryable;
    this.responseReceived = responseReceived;
    if (retryAfterMs !== undefined) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}

/** The stream-ticket route refused the request with an HTTP status. */
export class StreamTicketHttpError extends Error {
  readonly status: number;
  /** True for 429 and 5xx; permanent refusals fail at once. */
  readonly retryable: boolean;
  /** Optional server-advertised retry cooldown in milliseconds (from `Retry-After`). */
  readonly retryAfterMs?: number;

  constructor(
    status: number,
    message: string,
    retryable: boolean = status === 429 || status >= 500,
    retryAfterMs?: number
  ) {
    super(message);
    this.name = 'StreamTicketHttpError';
    this.status = status;
    this.retryable = retryable;
    if (retryAfterMs !== undefined) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}

/** Per-request knobs; `signal` lets a bounded caller cancel the POST. */
export type FetchStreamTicketOptions = {
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
};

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
  const { signal, cleanup } = createRequestSignal(
    options.signal,
    options.timeoutMs ?? DEFAULT_STREAM_TICKET_TIMEOUT_MS
  );
  try {
    let response: Response;
    try {
      response = await fetch(`${options.baseUrl}${CLOUD_AGENT_STREAM_TICKET_PATH}`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          ...(token === undefined || token === null || token === ''
            ? {}
            : { Authorization: `Bearer ${token}` }),
        },
        body: JSON.stringify(buildStreamTicketRequestBody(sessionId, options.organizationId)),
        ...(signal ? { signal } : {}),
      });
    } catch {
      throw new StreamTicketFetchError('Failed to get stream ticket', !options.signal?.aborted);
    }
    if (!response.ok) {
      const retryable = response.status === 429 || response.status >= 500;
      const retryAfterMs = retryable
        ? parseRetryAfterMs(response.headers?.get('retry-after') ?? null)
        : undefined;
      throw new StreamTicketHttpError(
        response.status,
        (await readStreamTicketRefusalMessage(response)) ?? 'Failed to get stream ticket',
        retryable,
        retryAfterMs
      );
    }
    let rawText: string;
    try {
      rawText = await response.text();
    } catch {
      throw new StreamTicketFetchError(
        'Failed to get stream ticket',
        !options.signal?.aborted,
        undefined,
        true
      );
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
  } finally {
    cleanup();
  }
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
