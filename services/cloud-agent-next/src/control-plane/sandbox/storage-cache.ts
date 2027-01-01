/**
 * A bounded least-recently-used TTL cache of parsed values keyed by a Durable
 * Object storage (preferring the storage's synchronous KV view so wrappers over
 * the same storage share entries). Invalidation bumps a per-key version so an
 * in-flight read that started before the invalidation cannot cache stale data.
 */
export class StorageValueCache<T> {
  private readonly entries = new WeakMap<object, { data: T; expiresAt: number }>();
  private readonly versions = new WeakMap<object, number>();
  private readonly order: WeakRef<object>[] = [];

  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number
  ) {}

  keyFor(storage: object): object {
    return (storage as unknown as { kv?: object }).kv ?? storage;
  }

  version(key: object): number {
    return this.versions.get(key) ?? 0;
  }

  read(key: object): { data: T } | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.remove(key);
      return undefined;
    }
    this.touch(key);
    return entry;
  }

  write(key: object, data: T): void {
    this.entries.set(key, { data, expiresAt: Date.now() + this.ttlMs });
    this.touch(key);
  }

  /** Drops the cached value for a storage and defends against stale in-flight reads. */
  invalidate(storage: object): void {
    const key = this.keyFor(storage);
    this.remove(key);
    this.versions.set(key, this.version(key) + 1);
  }

  private remove(key: object): void {
    this.entries.delete(key);
    this.removeFromOrder(key);
  }

  private removeFromOrder(key: object): void {
    for (let index = this.order.length - 1; index >= 0; index -= 1) {
      const target = this.order[index].deref();
      if (target === undefined || target === key) this.order.splice(index, 1);
    }
  }

  private touch(key: object): void {
    this.removeFromOrder(key);
    this.order.push(new WeakRef(key));
    while (this.order.length > this.maxEntries) {
      const evicted = this.order.shift()?.deref();
      if (evicted !== undefined) this.entries.delete(evicted);
    }
  }
}
