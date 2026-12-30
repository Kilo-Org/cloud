import { atom, useAtomValue } from 'jotai';
import {
  requestCloudAgentStreamTicket,
  StreamTicketFetchError,
  StreamTicketHttpError,
} from '@kilocode/cloud-agent-sdk';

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
  try {
    const ticket = await requestCloudAgentStreamTicket(cloudAgentSessionId, {
      baseUrl: '',
      organizationId,
    });
    onAuthenticationRequired(false);
    return ticket;
  } catch (error) {
    if (error instanceof StreamTicketHttpError) {
      if (error.status === 401) onAuthenticationRequired(true);
      throw new Error(error.message);
    }
    if (error instanceof StreamTicketFetchError) {
      if (error.retryable) {
        // Only a request with no HTTP answer is missing from the server log;
        // a body-read failure after a response was received is logged there.
        if (!error.responseReceived) onRequestFailed();
        throw error;
      }
      // Clear the notice only after a usable ticket arrived: a truncated or
      // malformed 200 leaves the stream without a ticket and must not hide it.
      throw new Error('Invalid stream ticket response');
    }
    onRequestFailed();
    throw error;
  }
}
