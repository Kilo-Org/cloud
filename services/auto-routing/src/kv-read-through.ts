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

export async function kvReadThrough<T>(options: {
  kv: KVNamespace;
  key: string;
  ttlSeconds: number;
  fetchOrigin: () => Promise<T | null>;
  parse: (raw: string) => T | null;
  serialize?: (value: T) => string;
  waitUntil?: (promise: Promise<unknown>) => void;
}): Promise<KvReadThroughResult<T> | null> {
  const {
    kv,
    key,
    ttlSeconds,
    fetchOrigin,
    parse,
    serialize = JSON.stringify,
    waitUntil,
  } = options;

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
  const value = await fetchOrigin();
  if (value === null) {
    return null;
  }

  // Without waitUntil the put must be awaited: an unawaited promise may be
  // cancelled when the request ends, silently dropping the cache write. With
  // waitUntil it is handed off so the KV write stays off the request critical
  // path. A put failure must not discard the value we already fetched, so the
  // catch is attached before the promise escapes to waitUntil.
  // `writtenAt` stamps when this value was first built, so a caller that
  // rewrites the key in place can hold the original expiry instead of
  // restarting the TTL.
  const writtenAt = Date.now();
  const write = kv
    .put(key, serialize(value), {
      expirationTtl: ttlSeconds,
      metadata: { writtenAt } satisfies KvReadThroughMetadata,
    })
    .catch((error: unknown) =>
      console.warn(
        JSON.stringify({ event: 'kv_read_through_put_failed', key, error: String(error) })
      )
    );
  if (waitUntil) {
    waitUntil(write);
  } else {
    await write;
  }
  return { value, writtenAt };
}
