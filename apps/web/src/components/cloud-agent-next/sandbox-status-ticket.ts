import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { z } from 'zod';

const sandboxStatusTicketSchema = z.object({
  ticket: z.string().min(1),
  expiresAt: z.number(),
});

/** Initial acquisition keeps the previous bounded query retries; reconnects do not multiply them. */
const INITIAL_TICKET_QUERY_RETRIES = 2;

export type SandboxStatusTicket = z.infer<typeof sandboxStatusTicketSchema>;

type SandboxStatusTicketError = Error & { retryable: boolean; status: number | null };

function ticketError(
  message: string,
  retryable: boolean,
  status: number | null = null
): SandboxStatusTicketError {
  return Object.assign(new Error(message), { retryable, status });
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
  );
}

function isTransientStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export function isRetryableSandboxTicketError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'retryable' in error && error.retryable === true
  );
}

/**
 * The status of a definitive ticket refusal, or null for a transient failure or a
 * failure that carries no HTTP answer. A later request cannot turn a refusal into
 * a success, so a caller stops instead of repeating it.
 */
export function sandboxStatusTicketRefusalStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null;
  const { retryable, status } = error as { retryable?: unknown; status?: unknown };
  if (retryable !== false || typeof status !== 'number') return null;
  return status >= 400 && status < 500 && status !== 408 && status !== 429 ? status : null;
}

/**
 * Requests a stream ticket for the sandbox status socket. Network failures, timeouts and
 * temporary server refusals are marked retryable so the websocket manager can retry them
 * within its bound; auth and ownership refusals are final.
 */
export async function fetchSandboxStatusTicket({
  cloudAgentSessionId,
  organizationId,
  signal,
}: {
  cloudAgentSessionId: string;
  organizationId?: string;
  signal?: AbortSignal;
}): Promise<SandboxStatusTicket> {
  let response: Response;
  try {
    response = await fetch('/api/cloud-agent-next/sessions/stream-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cloudAgentSessionId,
        ...(organizationId === undefined ? {} : { organizationId }),
      }),
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw ticketError('Sandbox status ticket request failed', true);
  }

  if (!response.ok) {
    throw ticketError(
      `Sandbox status ticket request was refused with status ${response.status}`,
      isTransientStatus(response.status),
      response.status
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw ticketError('Sandbox status ticket response was invalid', false);
  }

  const parsed = sandboxStatusTicketSchema.safeParse(body);
  if (!parsed.success) {
    throw ticketError('Sandbox status ticket response was invalid', false);
  }
  return parsed.data;
}

/**
 * Builds the two ticket sources the status subscription needs. Initial acquisition keeps its
 * bounded query retries; a reconnect refresh makes exactly one request per WebSocket manager
 * attempt, because the manager owns the reconnect retry bound.
 */
export function createSandboxStatusTicketRequests({
  queryClient,
  queryKey,
  cloudAgentSessionId,
  organizationId,
  signal,
}: {
  queryClient: QueryClient;
  queryKey: QueryKey;
  cloudAgentSessionId: string;
  organizationId?: string;
  signal?: AbortSignal;
}): {
  getTicket: () => Promise<SandboxStatusTicket>;
  refreshTicket: () => Promise<SandboxStatusTicket>;
} {
  const request = (retry: number | ((failureCount: number, error: unknown) => boolean)) =>
    queryClient.query({
      queryKey,
      staleTime: 0,
      gcTime: 0,
      retry,
      retryDelay: 500,
      queryFn: () =>
        fetchSandboxStatusTicket({
          cloudAgentSessionId,
          ...(organizationId === undefined ? {} : { organizationId }),
          ...(signal === undefined ? {} : { signal }),
        }),
    });

  return {
    getTicket: () =>
      request(
        (failureCount, error) =>
          failureCount < INITIAL_TICKET_QUERY_RETRIES && isRetryableSandboxTicketError(error)
      ),
    refreshTicket: () => request(0),
  };
}
