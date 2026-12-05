import {
  baseGetSandboxStatusNextOutputSchema,
  type SandboxStatusSnapshot,
} from '@/routers/cloud-agent-next-schemas';
import {
  createWebSocketManager,
  type WebSocketFailureCode,
} from '@/lib/cloud-agent-next/websocket-manager';
import { sandboxStatusTicketRefusalStatus } from './sandbox-status-ticket';

/** Why the subscription has no current evidence: a missing stream, or a refused ticket. */
export type SandboxStatusDisconnectReason =
  | { kind: 'transient' }
  | { kind: 'refused'; status: number };

export function subscribeSandboxStatus({
  baseUrl,
  sessionId,
  getTicket,
  refreshTicket,
  onSnapshot,
  onDisconnected,
  onStreamFailure,
}: {
  baseUrl: string;
  sessionId: string;
  getTicket: () => Promise<{ ticket: string }>;
  /** One request per reconnect attempt; the manager owns the retry bound. Defaults to getTicket. */
  refreshTicket?: () => Promise<{ ticket: string }>;
  onSnapshot: (snapshot: SandboxStatusSnapshot) => void;
  onDisconnected: (reason: SandboxStatusDisconnectReason) => void;
  onStreamFailure?: (code: WebSocketFailureCode) => void;
}) {
  let disposed = false;
  let manager: ReturnType<typeof createWebSocketManager> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelayMs = 1_000;
  const reportedFailures = new Set<WebSocketFailureCode>();
  // A refused refresh is reported through the manager's generic error state
  // afterwards; keep the refusal so that error does not replace it.
  let refreshRefusalStatus: number | null = null;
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
          singleUseTicket: true,
          onRefreshTicket: async () => {
            try {
              const refreshed = await (refreshTicket ?? getTicket)();
              refreshRefusalStatus = null;
              return refreshed.ticket;
            } catch (error) {
              const refusalStatus = sandboxStatusTicketRefusalStatus(error);
              if (refusalStatus !== null) {
                refreshRefusalStatus = refusalStatus;
                if (!disposed) onDisconnected({ kind: 'refused', status: refusalStatus });
              }
              throw error;
            }
          },
          onStateChange: state => {
            if (disposed) return;
            if (state.status === 'error' && state.code !== undefined) {
              if (!reportedFailures.has(state.code)) {
                reportedFailures.add(state.code);
                onStreamFailure?.(state.code);
              }
            }
            // The manager turns a failed refresh into one generic error. A
            // refusal it already reported must not be replaced by that reason.
            if (state.status === 'error' && refreshRefusalStatus !== null) return;
            if (state.status !== 'connected') onDisconnected({ kind: 'transient' });
          },
          onError: () => {
            if (!disposed) onDisconnected({ kind: 'transient' });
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
              onDisconnected({ kind: 'transient' });
              return;
            }
            onSnapshot(snapshot.data);
          },
        });
        manager.connect();
      })
      .catch(error => {
        if (disposed) return;
        // A refusal (no session, no access, a rejected body) answers the same
        // request the same way, so retrying only repeats it. The next focus or
        // visibility change starts a fresh subscription with a fresh cookie.
        const refusalStatus = sandboxStatusTicketRefusalStatus(error);
        onDisconnected(
          refusalStatus === null
            ? { kind: 'transient' }
            : { kind: 'refused', status: refusalStatus }
        );
        if (refusalStatus !== null) return;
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
