// Async predicate-waiter queue shared by the callback server and stream client.

export type PredicateWaiterQueue<T> = {
  waitFor(predicate: (value: T) => boolean, timeoutMs: number): Promise<T | null>;
  notify(value: T): void;
  cancelAll(): void;
};

export function createPredicateWaiterQueue<T>(
  options: {
    findExisting?: (predicate: (value: T) => boolean) => T | undefined;
    isClosed?: () => boolean;
  } = {}
): PredicateWaiterQueue<T> {
  const listeners: Array<{
    predicate: (value: T) => boolean;
    resolve: (value: T | null) => void;
  }> = [];

  function remove(resolve: (value: T | null) => void): void {
    const idx = listeners.findIndex(l => l.resolve === resolve);
    if (idx >= 0) listeners.splice(idx, 1);
  }

  return {
    waitFor(predicate, timeoutMs) {
      const existing = options.findExisting?.(predicate);
      if (existing !== undefined) return Promise.resolve(existing);
      if (options.isClosed?.()) return Promise.resolve(null);
      return new Promise(resolve => {
        const timer = setTimeout(() => {
          remove(resolveOnce);
          resolve(null);
        }, timeoutMs);
        function resolveOnce(value: T | null): void {
          clearTimeout(timer);
          resolve(value);
        }
        listeners.push({ predicate, resolve: resolveOnce });
      });
    },
    notify(value) {
      for (let i = listeners.length - 1; i >= 0; i--) {
        const listener = listeners[i];
        if (listener?.predicate(value)) {
          listener.resolve(value);
          listeners.splice(i, 1);
        }
      }
    },
    cancelAll() {
      for (const listener of listeners.splice(0)) listener.resolve(null);
    },
  };
}
