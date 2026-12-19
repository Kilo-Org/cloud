import { makeDeadline, type Deadline } from './http.js';

/** How long each closing step waits before moving on. */
const shutdownTimeoutMs = 1_000;

declare const setTimeout: (handler: () => void, timeoutMs: number) => unknown;
declare const clearTimeout: (handle: unknown) => void;

/** The parts of a pooled session that closing needs. */
interface ClosableConnection {
  readonly connection: { readonly client: { close(): Promise<void> } };
  readonly terminate: (deadline: Deadline) => Promise<void>;
  readonly lifetime: Deadline;
  closed: boolean;
}

/** A timer that settles the timeout race without depending on signal listeners. */
const timedOut = (
  timeoutMs: number
): { readonly promise: Promise<'timeout'>; readonly cancel: () => void } => {
  const { promise, resolve } = Promise.withResolvers<'timeout'>();
  const handle = setTimeout(() => {
    resolve('timeout');
  }, timeoutMs);
  return {
    promise,
    cancel: () => {
      clearTimeout(handle);
    },
  };
};

/** Settles whether a closing step finished or failed, without rejecting the race. */
const settled = (work: () => Promise<void>): Promise<'done'> =>
  Promise.resolve()
    .then(work)
    .then(
      () => 'done' as const,
      () => 'done' as const
    );

const terminateWithin = async (state: ClosableConnection): Promise<void> => {
  const shutdown = makeDeadline(shutdownTimeoutMs);
  const timer = timedOut(shutdownTimeoutMs);
  try {
    const outcome = await Promise.race([settled(() => state.terminate(shutdown)), timer.promise]);
    if (outcome === 'timeout') {
      shutdown.abort();
    }
  } finally {
    timer.cancel();
    shutdown.stop();
  }
};

const closeWithin = async (state: ClosableConnection): Promise<void> => {
  const timer = timedOut(shutdownTimeoutMs);
  try {
    await Promise.race([settled(() => state.connection.client.close()), timer.promise]);
  } finally {
    timer.cancel();
  }
};

const closeConnection = (state: ClosableConnection): void => {
  if (state.closed) {
    return;
  }
  state.closed = true;
  const closing = async (): Promise<void> => {
    try {
      await terminateWithin(state);
    } finally {
      state.lifetime.abort();
      state.lifetime.stop();
    }
    await closeWithin(state);
  };
  void closing();
};

export type { ClosableConnection };
export { closeConnection };
