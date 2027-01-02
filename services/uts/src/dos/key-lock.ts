/** Default lease and wait timeout: matches the 5 s caller deadlines around the Durable Objects. */
export const DEFAULT_KEY_LOCK_LEASE_MS = 5_000;

export class KeyLockTimeoutError extends Error {
  constructor(message = 'key lock timed out') {
    super(message);
    this.name = 'KeyLockTimeoutError';
  }
}

export type KeyLockOptions = {
  leaseMs?: number;
  waitTimeoutMs?: number;
};

type KeyLockRunOptions = {
  waitTimeoutMs?: number;
};

type Holder = {
  token: number;
  expiresAt: number;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout> | undefined;
};

type Waiter = {
  wake: (() => void) | null;
};

/** Serializes key transitions without holding the Durable Object's input gate across crypto. */
export class KeyLock {
  readonly #leaseMs: number;
  readonly #waitTimeoutMs: number;
  #holder: Holder | null = null;
  #nextToken = 1;
  readonly #waiters = new Set<Waiter>();

  constructor(options: KeyLockOptions = {}) {
    this.#leaseMs = options.leaseMs ?? DEFAULT_KEY_LOCK_LEASE_MS;
    this.#waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_KEY_LOCK_LEASE_MS;
  }

  get busy(): boolean {
    if (this.#holder === null) return false;
    this.#reapExpired(Date.now());
    return this.#holder !== null;
  }

  async run<T>(
    work: (signal: AbortSignal) => Promise<T>,
    options: KeyLockRunOptions = {}
  ): Promise<T> {
    const holder = await this.#acquire(options.waitTimeoutMs);
    const signal = holder.controller.signal;
    let workPromise: Promise<T>;
    try {
      // Invoke synchronously so a synchronous throw releases the lock through the same path.
      workPromise = Promise.resolve(work(signal));
    } catch (error) {
      this.#release(holder.token, false);
      throw error;
    }
    // Abandoned work after lease expiry must not surface as an unhandled rejection.
    void workPromise.catch(() => undefined);
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        reject(signal.reason instanceof Error ? signal.reason : new KeyLockTimeoutError());
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([workPromise, abortPromise]);
    } finally {
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
      this.#release(holder.token, false);
    }
  }

  async #acquire(waitTimeoutMs = this.#waitTimeoutMs): Promise<Holder> {
    const waitDeadline = Date.now() + waitTimeoutMs;
    while (true) {
      const now = Date.now();
      this.#reapExpired(now);
      if (now >= waitDeadline) throw new KeyLockTimeoutError('key lock wait timed out');
      const holder = this.#holder;
      if (holder === null) {
        const next: Holder = {
          token: this.#nextToken++,
          expiresAt: now + this.#leaseMs,
          controller: new AbortController(),
          timer: undefined,
        };
        this.#holder = next;
        this.#armLease(next);
        return next;
      }
      const waiter: Waiter = { wake: null };
      this.#waiters.add(waiter);
      const waitMs = Math.min(holder.expiresAt, waitDeadline) - now;
      try {
        await this.#waitForWake(waiter, waitMs);
      } finally {
        this.#waiters.delete(waiter);
      }
    }
  }

  #waitForWake(waiter: Waiter, ms: number): Promise<void> {
    return new Promise(resolve => {
      let settled = false;
      const timer = setTimeout(
        () => {
          if (settled) return;
          settled = true;
          waiter.wake = null;
          resolve();
        },
        Math.max(0, ms)
      );
      waiter.wake = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        waiter.wake = null;
        resolve();
      };
    });
  }

  #armLease(holder: Holder): void {
    const remaining = holder.expiresAt - Date.now();
    if (remaining <= 0) {
      this.#release(holder.token, true);
      return;
    }
    holder.timer = setTimeout(() => {
      holder.timer = undefined;
      if (this.#holder?.token !== holder.token) return;
      if (Date.now() < holder.expiresAt) {
        // A timer that fired early re-arms for the rest of the lease.
        this.#armLease(holder);
        return;
      }
      this.#release(holder.token, true);
    }, remaining);
  }

  #reapExpired(now: number): void {
    const holder = this.#holder;
    if (holder === null || now < holder.expiresAt) return;
    this.#release(holder.token, true);
  }

  #release(token: number, expired: boolean): void {
    const holder = this.#holder;
    if (holder === null || holder.token !== token) return;
    if (holder.timer !== undefined) {
      clearTimeout(holder.timer);
      holder.timer = undefined;
    }
    this.#holder = null;
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    if (expired) {
      holder.controller.abort(new KeyLockTimeoutError('key lock lease expired'));
    }
    for (const waiter of waiters) {
      const wake = waiter.wake;
      waiter.wake = null;
      wake?.();
    }
  }
}
