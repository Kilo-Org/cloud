import { atom, useAtomValue } from 'jotai';

/**
 * The cloud agent session whose ticket request was last refused as
 * unauthenticated, or null. The page reads it for its own session, so a refusal
 * for another chat never shows here.
 */
export const streamTicketAuthRequiredAtom = atom<string | null>(null);

/**
 * Keeps the sign-in notice on the session and ticket request that produced it.
 * A newer request owns the notice, so a late response for a chat the reader left
 * cannot replace or clear the notice for the chat they are on.
 */
export function createStreamTicketAuthTracker(
  read: () => string | null,
  write: (cloudAgentSessionId: string | null) => void
): { begin: (cloudAgentSessionId: string) => (required: boolean) => void } {
  let serial = 0;
  let latest = 0;
  return {
    begin(cloudAgentSessionId) {
      const request = ++serial;
      latest = request;
      return required => {
        if (request !== latest) return;
        if (required) {
          write(cloudAgentSessionId);
          return;
        }
        if (read() === cloudAgentSessionId) write(null);
      };
    },
  };
}

/** The chat page's view of the sign-in state for this cloud agent session. */
export function useStreamTicketAuthRequired(cloudAgentSessionId: string | null): boolean {
  const refusedFor = useAtomValue(streamTicketAuthRequiredAtom);
  return cloudAgentSessionId !== null && refusedFor === cloudAgentSessionId;
}

/**
 * Requests one stream ticket for a chat stream. A 401 is this route's answer for
 * a request with no live browser session; report it so the page can offer the
 * sign-in that restores the stream. Any other refusal leaves that state alone.
 */
export async function requestChatStreamTicket({
  cloudAgentSessionId,
  organizationId,
  onAuthenticationRequired,
  onRequestFailed,
}: {
  cloudAgentSessionId: string;
  organizationId?: string;
  onAuthenticationRequired: (required: boolean) => void;
  /** The request got no HTTP answer, so the server has no log line for it. */
  onRequestFailed: () => void;
}): Promise<{ ticket: string; expiresAt: number }> {
  const body: Record<string, string> = { cloudAgentSessionId };
  if (organizationId) body.organizationId = organizationId;
  let response: Response;
  try {
    response = await fetch('/api/cloud-agent-next/sessions/stream-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (error) {
    onRequestFailed();
    throw error;
  }
  if (!response.ok) {
    if (response.status === 401) onAuthenticationRequired(true);
    const errorData = (await response.json()) as { error?: string };
    throw new Error(errorData.error ?? 'Failed to get stream ticket');
  }
  const data: unknown = await response.json();
  // Clear the notice only after a usable ticket arrived: a truncated or
  // malformed 200 leaves the stream without a ticket and must not hide it.
  if (
    typeof data !== 'object' ||
    data === null ||
    typeof (data as { ticket?: unknown }).ticket !== 'string' ||
    typeof (data as { expiresAt?: unknown }).expiresAt !== 'number'
  ) {
    throw new Error('Invalid stream ticket response');
  }
  onAuthenticationRequired(false);
  return data as { ticket: string; expiresAt: number };
}
