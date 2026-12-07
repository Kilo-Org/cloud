import { z } from 'zod';

const sandboxStatusTicketSchema = z.object({
  ticket: z.string().min(1),
  expiresAt: z.number(),
});

export type SandboxStatusTicket = z.infer<typeof sandboxStatusTicketSchema>;

type SandboxStatusTicketError = Error & { retryable: boolean };

function ticketError(message: string, retryable: boolean): SandboxStatusTicketError {
  return Object.assign(new Error(message), { retryable });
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
      isTransientStatus(response.status)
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
