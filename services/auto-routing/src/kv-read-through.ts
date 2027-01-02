// Written alongside every read-through value so an in-place rewrite can keep
// the original expiry rather than pushing it forward.
export type KvReadThroughMetadata = { writtenAt: number };

// Generic read-through cache on top of a KV namespace.
// On KV hit: parse+validate; corrupt values are treated as misses.
// Returns the observed `writtenAt` alongside the value so callers can rewrite
// the same key in place while preserving its original expiry.
// On miss: fetch from origin; write to KV with expirationTtl on success.
// Origin null → no KV write; origin throw → propagates to caller.
export type KvReadThroughResult<T> = { value: T; writtenAt: number };

const IN_FLIGHT_LIMIT = 256;
// Matches the organization policy lookup budget so a stalled origin cannot hold
// callers (or a stale in-flight entry) forever.
const IN_FLIGHT_DEADLINE_MS = 6_000;
const IN_FLIGHT_POLL_MS = 10;

type InFlightState = 'pending' | 'resolved' | 'failed';

type InFlightEntry = {
  key: string;
  deadline: number;
  state: InFlightState;
  result: unknown;
  error: unknown;
  globalGeneration: number;
  registryGeneration: number;
};

type InFlightRegistry = {
  entries: Map<string, InFlightEntry>;
  generation: number;
};

// Each namespace gets its own registry so equal keys in different bindings never
// collide; the WeakMap lets dropped namespaces be garbage-collected.
const registries = new WeakMap<KVNamespace, InFlightRegistry>();

let globalGeneration = 0;

const INVALIDATED = Symbol('kv_read_through_invalidated');

type ReadThroughOptions<T> = {
  kv: KVNamespace;
  key: string;
  ttlSeconds: number;
  fetchOrigin: () => Promise<T | null>;
  parse: (raw: string) => T | null;
  serialize?: (value: T) => string;
  waitUntil?: (promise: Promise<unknown>) => void;
};

type InternalOptions<T> = {
  kv: KVNamespace;
  key: string;
  ttlSeconds: number;
  fetchOrigin: () => Promise<T | null>;
  serialize: (value: T) => string;
  waitUntil?: (promise: Promise<unknown>) => void;
};

function registryFor(kv: KVNamespace): InFlightRegistry {
  let registry = registries.get(kv);
  if (registry === undefined) {
    registry = { entries: new Map(), generation: 0 };
    registries.set(kv, registry);
  }
  return registry;
}

export function clearKvReadThroughCache(kv?: KVNamespace): void {
  if (kv === undefined) {
    globalGeneration += 1;
    return;
  }
  const registry = registries.get(kv);
  if (registry !== undefined) {
    registry.generation += 1;
    registry.entries.clear();
    registries.delete(kv);
  }
}

function isFlightValid(registry: InFlightRegistry, entry: InFlightEntry): boolean {
  return (
    entry.globalGeneration === globalGeneration && entry.registryGeneration === registry.generation
  );
}

function removeEntry(registry: InFlightRegistry, entry: InFlightEntry): void {
  // Only remove the exact entry we hold; a replacement for the same key may have taken its place.
  if (registry.entries.get(entry.key) === entry) registry.entries.delete(entry.key);
}

function settleResolved(
  registry: InFlightRegistry,
  entry: InFlightEntry,
  result: KvReadThroughResult<unknown> | null
): void {
  if (entry.state !== 'pending') return;
  removeEntry(registry, entry);
  entry.state = 'resolved';
  entry.result = result;
}

function settleFailed(registry: InFlightRegistry, entry: InFlightEntry, error: unknown): void {
  if (entry.state !== 'pending') return;
  removeEntry(registry, entry);
  entry.state = 'failed';
  entry.error = error;
}

function expireEntry(registry: InFlightRegistry, entry: InFlightEntry): void {
  if (entry.state !== 'pending') return;
  removeEntry(registry, entry);
  entry.state = 'failed';
  entry.error = new Error(`kv read-through timed out after ${IN_FLIGHT_DEADLINE_MS}ms`);
}

function pruneRegistry(registry: InFlightRegistry, now: number): void {
  for (const entry of registry.entries.values()) {
    if (entry.state !== 'pending') {
      removeEntry(registry, entry);
    } else if (entry.deadline <= now) {
      expireEntry(registry, entry);
    } else if (!isFlightValid(registry, entry)) {
      removeEntry(registry, entry);
    }
  }
}

async function runOriginFlight<T>(
  registry: InFlightRegistry,
  entry: InFlightEntry,
  options: InternalOptions<T>
): Promise<KvReadThroughResult<T> | null> {
  const work = (async () => {
    const value = await options.fetchOrigin();
    // A late resolution after the deadline must not touch KV or a replacement entry.
    if (entry.state !== 'pending') return null;
    if (value === null) {
      settleResolved(registry, entry, null);
      return null;
    }
    const serialized = options.serialize(value);
    const writtenAt = Date.now();
    const result = { value, writtenAt };
    if (!isFlightValid(registry, entry)) {
      // Invalidated while the origin fetch was in flight: do not write to KV.
      settleResolved(registry, entry, result);
      return result;
    }
    const write = options.kv
      .put(options.key, serialized, {
        expirationTtl: options.ttlSeconds,
        metadata: { writtenAt } satisfies KvReadThroughMetadata,
      })
      .catch((error: unknown) =>
        console.warn(
          JSON.stringify({
            event: 'kv_read_through_put_failed',
            key: options.key,
            error: String(error),
          })
        )
      );
    if (options.waitUntil) {
      options.waitUntil(write);
      settleResolved(registry, entry, result);
      return result;
    }
    await write;
    settleResolved(registry, entry, result);
    return result;
  })().catch((error: unknown) => {
    if (entry.state === 'pending') {
      settleFailed(registry, entry, error);
      throw error;
    }
    // The flight already failed (deadline) or was invalidated; swallow late rejections.
    return null;
  });

  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    deadlineTimer = setTimeout(() => {
      expireEntry(registry, entry);
      reject(
        entry.error instanceof Error
          ? entry.error
          : new Error(`kv read-through timed out after ${IN_FLIGHT_DEADLINE_MS}ms`)
      );
    }, IN_FLIGHT_DEADLINE_MS);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
  }
}

async function runIndependentLookup<T>(
  options: InternalOptions<T>,
  registry: InFlightRegistry,
  globalGenerationAtStart: number,
  registryGenerationAtStart: number
): Promise<KvReadThroughResult<T> | null> {
  let expired = false;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    deadlineTimer = setTimeout(() => {
      expired = true;
      reject(new Error(`kv read-through timed out after ${IN_FLIGHT_DEADLINE_MS}ms`));
    }, IN_FLIGHT_DEADLINE_MS);
  });
  const work = (async () => {
    const value = await options.fetchOrigin();
    if (expired) return null;
    if (value === null) return null;
    const serialized = options.serialize(value);
    if (expired) return null;
    const writtenAt = Date.now();
    const result = { value, writtenAt };
    const valid =
      globalGenerationAtStart === globalGeneration &&
      registryGenerationAtStart === registry.generation;
    if (valid) {
      const write = options.kv
        .put(options.key, serialized, {
          expirationTtl: options.ttlSeconds,
          metadata: { writtenAt } satisfies KvReadThroughMetadata,
        })
        .catch((error: unknown) =>
          console.warn(
            JSON.stringify({
              event: 'kv_read_through_put_failed',
              key: options.key,
              error: String(error),
            })
          )
        );
      if (options.waitUntil) {
        options.waitUntil(write);
        return result;
      }
      await write;
    }
    return result;
  })();
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
  }
}

// Joiners read plain shared state on their own bounded timer instead of awaiting
// the originating request's promise, which can be dropped when that request ends.
async function waitForEntry<T>(
  registry: InFlightRegistry,
  entry: InFlightEntry
): Promise<KvReadThroughResult<T> | null | typeof INVALIDATED> {
  while (entry.state === 'pending') {
    if (!isFlightValid(registry, entry)) return INVALIDATED;
    const remaining = entry.deadline - Date.now();
    if (remaining <= 0) {
      expireEntry(registry, entry);
      break;
    }
    await new Promise<void>(resolve => {
      setTimeout(resolve, Math.min(IN_FLIGHT_POLL_MS, remaining));
    });
  }
  if (!isFlightValid(registry, entry)) return INVALIDATED;
  if (entry.state === 'resolved') return entry.result as KvReadThroughResult<T> | null;
  throw entry.error;
}

export async function kvReadThrough<T>(
  options: ReadThroughOptions<T>
): Promise<KvReadThroughResult<T> | null> {
  const { kv, key, parse, serialize = JSON.stringify } = options;

  const { value: raw, metadata } = await kv.getWithMetadata<KvReadThroughMetadata>(key);
  if (raw !== null) {
    const parsed = parse(raw);
    if (parsed !== null) {
      return {
        value: parsed,
        writtenAt: typeof metadata?.writtenAt === 'number' ? metadata.writtenAt : Date.now(),
      };
    }
    console.warn(JSON.stringify({ event: 'kv_read_through_corrupt', key }));
  }

  // Miss (or corrupt value treated as miss): fetch from origin.
  const internalOptions: InternalOptions<T> = {
    ...options,
    serialize,
  };
  const registry = registryFor(kv);
  const now = Date.now();

  let existing = registry.entries.get(key);
  if (existing !== undefined) {
    if (existing.state !== 'pending') {
      removeEntry(registry, existing);
      existing = undefined;
    } else if (!isFlightValid(registry, existing)) {
      removeEntry(registry, existing);
      existing = undefined;
    } else if (existing.deadline <= now) {
      expireEntry(registry, existing);
      existing = undefined;
    }
  }
  if (existing !== undefined) {
    const joined = await waitForEntry<T>(registry, existing);
    if (joined !== INVALIDATED) return joined;
    const currentRegistry = registryFor(kv);
    return runIndependentLookup<T>(
      internalOptions,
      currentRegistry,
      globalGeneration,
      currentRegistry.generation
    );
  }

  pruneRegistry(registry, now);

  if (registry.entries.size >= IN_FLIGHT_LIMIT) {
    // Live work is never evicted; overflow calls perform their own lookup.
    return runIndependentLookup<T>(
      internalOptions,
      registry,
      globalGeneration,
      registry.generation
    );
  }

  const entry: InFlightEntry = {
    key,
    deadline: now + IN_FLIGHT_DEADLINE_MS,
    state: 'pending',
    result: null,
    error: null,
    globalGeneration,
    registryGeneration: registry.generation,
  };
  registry.entries.set(key, entry);
  return runOriginFlight<T>(registry, entry, internalOptions);
}
