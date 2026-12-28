/**
 * The deadline seam of the remote MCP plugin.
 *
 * React Native's `AbortSignal` has neither `timeout` nor `any`, so the timer
 * and joined signals are built by hand. Everything else, including the
 * response body cleanup, lives with the request in `http.ts`.
 */

/**
 * The part of a runtime's `AbortSignal` this plugin uses.
 *
 * The two methods are optional because a runtime without them still gets a
 * bounded request; it simply cannot be cancelled early.
 */
interface RemoteMcpAbort {
  readonly aborted: boolean;
  addEventListener?(type: 'abort', listener: () => void): void;
  removeEventListener?(type: 'abort', listener: () => void): void;
}

interface RemoteMcpAbortController {
  readonly signal: RemoteMcpAbort;
  abort(): void;
}

declare const AbortController: new () => RemoteMcpAbortController;
declare const setTimeout: (handler: () => void, timeoutMs: number) => unknown;
declare const clearTimeout: (handle: unknown) => void;

/** One deadline, and the ways it ends. */
interface Deadline {
  readonly signal: RemoteMcpAbort;
  abort: () => void;
  /** Joins a signal to the deadline until `stop`. A signal joined twice is joined once. */
  link: (signal: RemoteMcpAbort) => void;
  /** Takes one joined signal back off without ending the deadline. */
  unlink: (signal: RemoteMcpAbort) => void;
  stop: () => void;
}

/**
 * The deadline every request of one operation shares.
 */
const makeDeadline = (timeoutMs?: number, caller?: RemoteMcpAbort): Deadline => {
  const controller = new AbortController();
  const abort = (): void => {
    controller.abort();
  };
  const timer = timeoutMs === undefined ? undefined : setTimeout(abort, timeoutMs);
  const linked = new Set<RemoteMcpAbort>();
  const link = (signal: RemoteMcpAbort): void => {
    if (linked.has(signal)) {
      return;
    }
    linked.add(signal);
    signal.addEventListener?.('abort', abort);
    if (signal.aborted) {
      abort();
    }
  };
  const unlink = (signal: RemoteMcpAbort): void => {
    linked.delete(signal);
    signal.removeEventListener?.('abort', abort);
  };
  if (caller !== undefined) {
    link(caller);
  }
  return {
    signal: controller.signal,
    abort,
    link,
    unlink,
    stop: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      for (const signal of linked) {
        signal.removeEventListener?.('abort', abort);
      }
      linked.clear();
    },
  };
};

export type { Deadline, RemoteMcpAbort };
export { makeDeadline };
