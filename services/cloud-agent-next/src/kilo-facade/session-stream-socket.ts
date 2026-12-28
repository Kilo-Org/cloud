import { withTimeout } from '@kilocode/worker-utils';
import type { SandboxSessionV2 } from '../control-plane/session/session-do.js';
import { logger } from '../logger.js';

/**
 * The DO-to-DO `/stream` opener shared by the Cloud Agent system feed and the
 * native `/event` live tail. A Durable Object uses a WebSocket as a client to
 * another Durable Object: the returned socket is the client end of the session
 * DO's hibernatable `/stream` socket.
 */
export type SessionStreamSocket = { close(): void };

export type SessionStreamOpenResult =
  | { kind: 'open'; socket: SessionStreamSocket }
  | { kind: 'stopped' }
  | { kind: 'unavailable' };

export type OpenSessionStreamSocketParams = {
  stub: DurableObjectStub<SandboxSessionV2>;
  search: string;
  operationName: string;
  onMessage: (payload: unknown) => void;
  onEnd: () => void;
};

const OPEN_DEADLINE_MS = 5_000;

/**
 * workerd throws when a WebSocket is closed before it is accepted. The server
 * side would then keep a hibernatable socket open with nobody attending it.
 */
function closeSocketAfterAccept(socket: WebSocket, reason: string): void {
  try {
    socket.accept();
  } catch {
    // Already accepted or closed by the peer.
  }
  try {
    socket.close(1000, reason);
  } catch {
    // Already closed by the peer.
  }
}

export async function openSessionStreamSocket(
  params: OpenSessionStreamSocketParams
): Promise<SessionStreamOpenResult> {
  const controller = new AbortController();
  const connect = params.stub.fetch(
    new Request(`https://session.internal/stream${params.search}`, {
      headers: { Upgrade: 'websocket' },
      signal: controller.signal,
    })
  );
  let response: Response;
  try {
    response = await withTimeout(connect, OPEN_DEADLINE_MS, 'Session stream open timed out');
  } catch {
    controller.abort();
    logger.withFields({ operation: params.operationName }).warn('Session stream open failed');
    // A timed-out upgrade can still resolve later. Accept and close its socket
    // so the server-side stream socket does not leak.
    void connect
      .then(late => {
        const socket = late.webSocket;
        if (socket) closeSocketAfterAccept(socket, 'Session stream open timed out');
      })
      .catch(() => undefined);
    return { kind: 'unavailable' };
  }
  if (response.status === 404) {
    if (response.webSocket) closeSocketAfterAccept(response.webSocket, 'Session stream stopped');
    return { kind: 'stopped' };
  }
  const socket = response.webSocket;
  if (!socket) return { kind: 'unavailable' };
  socket.addEventListener('message', event => {
    if (typeof event.data !== 'string') return;
    let payload: unknown;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    params.onMessage(payload);
  });
  socket.addEventListener('close', () => params.onEnd());
  socket.addEventListener('error', () => params.onEnd());
  socket.accept();
  return {
    kind: 'open',
    socket: {
      close() {
        try {
          socket.close(1000, 'Session stream closed');
        } catch {
          // The socket is already closed.
        }
      },
    },
  };
}
