/** Serializes key transitions without holding the Durable Object's input gate across crypto. */
export class KeyLock {
  #busy = false;
  readonly #waiters: (() => void)[] = [];

  get busy(): boolean {
    return this.#busy;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#busy) {
      // Each caller waits on its own signal, not another event's I/O promise.
      const { promise, resolve } = Promise.withResolvers<void>();
      this.#waiters.push(resolve);
      await promise;
    } else {
      this.#busy = true;
    }
    try {
      return await work();
    } finally {
      const next = this.#waiters.shift();
      if (next === undefined) this.#busy = false;
      else next();
    }
  }
}
