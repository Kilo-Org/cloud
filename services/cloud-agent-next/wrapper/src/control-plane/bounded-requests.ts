export type BoundedRequestOptions = {
  maxPending: number;
  timeoutMs: number;
  timeoutMessage: string;
  tooManyMessage: string;
  abortedMessage: string;
  disconnectedMessage: string;
};

export type PendingRequest<T> = {
  resolve(value: T): void;
  reject(error: unknown): void;
};

/**
 * Correlates wrapper-initiated control-socket requests by UUID with a pending
 * bound, per-request timeout, abort support, and disconnect cleanup.
 */
export function createBoundedRequests<T>(options: BoundedRequestOptions) {
  const pending = new Map<string, PendingRequest<T>>();

  function request(signal: AbortSignal | undefined, send: (requestId: string) => void): Promise<T> {
    if (signal?.aborted) return Promise.reject(new Error(options.abortedMessage));
    if (pending.size >= options.maxPending)
      return Promise.reject(new Error(options.tooManyMessage));
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const onAbort = () => entry.reject(new Error(options.abortedMessage));
      const timer = setTimeout(
        () => entry.reject(new Error(options.timeoutMessage)),
        options.timeoutMs
      );
      const entry: PendingRequest<T> & { settle(): void } = {
        settle() {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          pending.delete(requestId);
        },
        resolve(value: T) {
          entry.settle();
          resolve(value);
        },
        reject(error: unknown) {
          entry.settle();
          reject(error);
        },
      };
      pending.set(requestId, entry);
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        send(requestId);
      } catch (error) {
        entry.reject(error);
      }
    });
  }

  return {
    request,
    get(requestId: string): PendingRequest<T> | undefined {
      return pending.get(requestId);
    },
    disconnected(): void {
      for (const entry of [...pending.values()])
        entry.reject(new Error(options.disconnectedMessage));
    },
  };
}
