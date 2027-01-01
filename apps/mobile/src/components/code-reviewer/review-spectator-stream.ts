import {
  type CloudAgentEvent,
  type Connection,
  createConnection,
  type StreamError,
} from '@kilocode/cloud-agent-sdk';
import { buildCloudAgentStreamConfig } from '@/lib/cloud-agent-stream';
import { fetchCloudAgentStreamTicket } from '@/lib/cloud-agent-stream-ticket';

export type { Connection };

/**
 * Open a raw cloud-agent stream that only watches a review; it never sends a
 * prompt or command. `createConnection` owns reconnect and teardown.
 */
export async function createReviewSpectatorStream(input: {
  cloudAgentSessionId: string;
  organizationId?: string;
  onEvent: (event: CloudAgentEvent) => void;
  onConnected: () => void;
  onReconnected: () => void;
  onDisconnected: () => void;
  onError: (error: StreamError) => void;
}): Promise<Connection> {
  const organizationId =
    input.organizationId && input.organizationId.length > 0 ? input.organizationId : undefined;
  const ticketResult = await fetchCloudAgentStreamTicket(input.cloudAgentSessionId, organizationId);

  return createConnection(
    buildCloudAgentStreamConfig(input.cloudAgentSessionId, {
      ticket: ticketResult,
      onEvent: input.onEvent,
      onConnected: input.onConnected,
      onReconnected: input.onReconnected,
      onDisconnected: input.onDisconnected,
      onError: input.onError,
      onRefreshTicket: async () => {
        const ticket = await fetchCloudAgentStreamTicket(input.cloudAgentSessionId, organizationId);
        return ticket;
      },
    })
  );
}
