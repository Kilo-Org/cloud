/**
 * Cancellable fetch timeouts.
 *
 * `AbortSignal.timeout(ms)` cannot be cancelled: in workerd its timer stays pinned
 * open for the full duration (8 s in the DOs) even after a response finishes in under
 * a second. These helpers use an `AbortController` plus `setTimeout` instead and
 * ALWAYS `clearTimeout` once the work bounded by the timeout is done.
 */

function newTimeoutError(): Error {
  const error = new Error('The operation was aborted due to timeout');
  error.name = 'TimeoutError';
  return error;
}

export type TimeoutSignal = {
  signal: AbortSignal;
  /** Clears the timer and detaches any outer signal listener. */
  clear: () => void;
};

/**
 * Creates a signal that aborts after `timeoutMs` (or when `outerSignal` aborts,
 * forwarded with the outer reason). Call `clear()` once the bounded work settles.
 */
export function createTimeoutSignal(
  timeoutMs: number,
  outerSignal?: AbortSignal | null
): TimeoutSignal {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(outerSignal?.reason);
  if (outerSignal !== undefined && outerSignal !== null) {
    if (outerSignal.aborted) {
      controller.abort(outerSignal.reason);
    } else {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(newTimeoutError()), timeoutMs);
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      if (outerSignal !== undefined && outerSignal !== null) {
        outerSignal.removeEventListener('abort', onOuterAbort);
      }
    },
  };
}

/**
 * Runs `fn` with a signal that aborts after `timeoutMs` (or when `outerSignal`
 * aborts, forwarded with the outer reason). The timer and the outer-signal listener
 * are removed in `finally`, whether `fn` resolves or rejects.
 */
export async function withTimeoutSignal<T>(
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
  outerSignal?: AbortSignal | null
): Promise<T> {
  const timeout = createTimeoutSignal(timeoutMs, outerSignal);
  try {
    return await fn(timeout.signal);
  } finally {
    timeout.clear();
  }
}

/**
 * `fetch` bounded by a cancellable `timeoutMs` timer. The timer stays active across
 * both the fetch and consuming or cancelling the response body, and is cleared as
 * soon as the body is fully read, cancelled or errored (or at once when the response
 * has no body). Every supplied abort signal (`outerSignal`, `init.signal`, and
 * `input.signal` when `input` is a `Request`) is forwarded and unwired on settle.
 * Cancelling the returned body never waits on the source's own `cancel()`: a source
 * that never settles it cannot stall the caller.
 */
export async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  input: string | URL | Request,
  init: RequestInit | undefined,
  timeoutMs: number,
  outerSignal?: AbortSignal | null
): Promise<Response> {
  const requestSignal = input instanceof Request ? input.signal : undefined;
  const externalSignals: AbortSignal[] = [];
  for (const candidate of [outerSignal, init?.signal, requestSignal]) {
    if (candidate !== undefined && candidate !== null && !externalSignals.includes(candidate)) {
      externalSignals.push(candidate);
    }
  }
  const controller = new AbortController();
  const listeners: Array<{ signal: AbortSignal; onAbort: () => void }> = [];
  for (const signal of externalSignals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    const onAbort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    listeners.push({ signal, onAbort });
  }
  const timer = setTimeout(() => controller.abort(newTimeoutError()), timeoutMs);
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearTimeout(timer);
    for (const { signal, onAbort } of listeners) {
      signal.removeEventListener('abort', onAbort);
    }
  };
  let response: Response;
  try {
    response = await fetchImpl(input, { ...init, signal: controller.signal });
  } catch (error) {
    cleanup();
    throw error;
  }
  const body = response.body;
  if (
    body === null ||
    response.status === 101 ||
    response.status === 204 ||
    response.status === 205 ||
    response.status === 304
  ) {
    cleanup();
    return response;
  }
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const release = () => {
    try {
      reader?.releaseLock();
    } catch {
      // Already released, or a test double without a real lock.
    }
  };
  try {
    reader = body.getReader();
    const activeReader = reader;
    const settle = () => {
      cleanup();
      release();
    };
    const stream = new ReadableStream<Uint8Array>({
      async pull(streamController) {
        try {
          const { done, value } = await activeReader.read();
          if (done) {
            settle();
            streamController.close();
          } else if (value !== undefined) {
            streamController.enqueue(value);
          }
        } catch (error) {
          settle();
          streamController.error(error);
        }
      },
      cancel(reason) {
        // Starting the cancel reaches the source synchronously; its promise is not awaited,
        // so a source whose `cancel()` never settles cannot stall the caller's cancel.
        const cancelled = activeReader.cancel(reason);
        settle();
        void cancelled.catch(() => undefined);
      },
    });
    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch {
    // A body that cannot be wrapped (a test double, or one without a body stream at all):
    // unlock if locked, clear the timer, and serve the response as-is.
    release();
    cleanup();
    return response;
  }
}
