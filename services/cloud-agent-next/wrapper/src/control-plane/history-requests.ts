import {
  workspaceHistorySessionsSchema,
  type WorkspaceHistorySession,
  type ControlPlaneHistoryPageFrame,
  type ControlPlaneHistoryResultFrame,
  type ControlPlaneWrapperFrame,
} from '../../../src/shared/control-plane-protocol.js';
import { createBoundedRequests } from './bounded-requests.js';

const HISTORY_PAGE_TIMEOUT_MS = 30_000;
const MAX_PENDING_HISTORY_PAGES = 16;

export type HistoryPageRequest = {
  sessionId: string;
  kiloSessionId: string;
  cursor?: string;
  workspaceSessionId?: string;
  signal?: AbortSignal;
};

/**
 * Wrapper-initiated reads of a session's Cloud history over the control socket.
 * Each page waits for its `history.result` within a bound; a dropped socket
 * fails every waiting page at once.
 */
export function createHistoryRequests(deps: { send(frame: ControlPlaneWrapperFrame): void }) {
  const bounded = createBoundedRequests<unknown>({
    maxPending: MAX_PENDING_HISTORY_PAGES,
    timeoutMs: HISTORY_PAGE_TIMEOUT_MS,
    timeoutMessage: 'History read timed out',
    tooManyMessage: 'Too many history reads are waiting',
    abortedMessage: 'History read was aborted',
    disconnectedMessage: 'Control connection closed during a history read',
  });

  return {
    readPage({ signal, ...request }: HistoryPageRequest): Promise<unknown> {
      return bounded.request(signal, requestId =>
        deps.send({ type: 'history.page', ...request, requestId })
      );
    },
    async readRecent(request: {
      sessionId: string;
      signal?: AbortSignal;
    }): Promise<WorkspaceHistorySession[]> {
      return workspaceHistorySessionsSchema.parse(
        await bounded.request(request.signal, requestId =>
          deps.send({ type: 'history.recent', requestId, sessionId: request.sessionId })
        )
      );
    },
    handle(frame: ControlPlaneHistoryResultFrame): void {
      const entry = bounded.get(frame.requestId);
      if (entry === undefined) return;
      if (frame.ok) entry.resolve(frame.page);
      else entry.reject(new Error(`History read failed: ${frame.error.code}`));
    },
    disconnected(): void {
      bounded.disconnected();
    },
  };
}
