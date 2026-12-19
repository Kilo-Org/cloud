import { makeDeadline, type Deadline, type RemoteMcpAbort } from './http.js';

/** How long closing a session waits for its server to accept termination. */
const shutdownTimeoutMs = 1_000;

/** The parts of a pooled session that closing needs. */
interface ClosableConnection {
  readonly connection: { readonly client: { close(): Promise<void> } };
  readonly terminate: (deadline: Deadline) => Promise<void>;
  readonly lifetime: Deadline;
  closed: boolean;
}

/** Resolves when a signal aborts, or at once when it already has. */
const whenAborted = (signal: RemoteMcpAbort): Promise<void> => {
  if (signal.aborted) {
    return Promise.resolve();
  }
  const { promise, resolve } = Promise.withResolvers<void>();
  signal.addEventListener?.('abort', resolve);
  return promise;
};

const closeConnection = (state: ClosableConnection): void => {
  if (state.closed) {
    return;
  }
  state.closed = true;
  const closing = async (): Promise<void> => {
    const shutdown = makeDeadline(shutdownTimeoutMs);
    try {
      await Promise.race([state.terminate(shutdown).catch(() => {}), whenAborted(shutdown.signal)]);
    } finally {
      shutdown.stop();
    }
    try {
      await state.connection.client.close();
    } catch {
      // The client may already have closed its transport.
    }
    state.lifetime.abort();
    state.lifetime.stop();
  };
  void closing();
};

export type { ClosableConnection };
export { closeConnection };
