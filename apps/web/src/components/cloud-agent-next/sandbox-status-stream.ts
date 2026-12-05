import {
  baseGetSandboxStatusNextOutputSchema,
  type SandboxStatusSnapshot,
} from '@/routers/cloud-agent-next-schemas';
import { createWebSocketManager } from '@/lib/cloud-agent/websocket-manager';
import { isTerminalStreamTicketFailure } from '@/lib/cloud-agent/stream-ticket-client';

export function subscribeSandboxStatus({
  baseUrl,
  sessionId,
  getTicket,
  onSnapshot,
  onDisconnected,
}: {
  baseUrl: string;
  sessionId: string;
  getTicket: () => Promise<{ ticket: string; expiresAt: number }>;
  onSnapshot: (snapshot: SandboxStatusSnapshot) => void;
  onDisconnected: () => void;
}) {
  let disposed = false;
  let manager: ReturnType<typeof createWebSocketManager> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelayMs = 1_000;
  const connect = () => {
    void getTicket()
      .then(ticket => {
        if (disposed) return;
        const url = new URL('/stream', baseUrl);
        url.searchParams.set('cloudAgentSessionId', sessionId);
        url.searchParams.set('sandboxStatus', 'true');
        manager = createWebSocketManager({
          url: url.toString(),
          ticket: ticket.ticket,
          ticketExpiresAt: ticket.expiresAt,
          onRefreshTicket: getTicket,
          onStateChange: state => {
            if (!disposed && state.status !== 'connected') onDisconnected();
          },
          onError: () => {
            if (!disposed) onDisconnected();
          },
          onEvent: event => {
            if (
              disposed ||
              event.sessionId !== sessionId ||
              event.streamEventType !== 'cloud.sandbox.status'
            )
              return;
            const snapshot = baseGetSandboxStatusNextOutputSchema.safeParse(event.data);
            if (!snapshot.success) {
              onDisconnected();
              return;
            }
            onSnapshot(snapshot.data);
          },
        });
        manager.connect();
      })
      .catch(error => {
        if (disposed) return;
        onDisconnected();
        // A refusal (no session, no access, a rejected body) answers the same
        // request the same way, so retrying only repeats it. The next focus or
        // visibility change starts a fresh subscription with a fresh cookie.
        if (isTerminalStreamTicketFailure(error)) return;
        retryTimer = setTimeout(connect, retryDelayMs);
        retryDelayMs = Math.min(retryDelayMs * 2, 30_000);
      });
  };
  connect();
  return () => {
    disposed = true;
    clearTimeout(retryTimer);
    manager?.disconnect();
  };
}
