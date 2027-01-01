import { NATIVE_SNAPSHOT_BLOB_CACHE_TTL_MS } from './limits';

/**
 * Retained attachment bytes and entity JSON bodies for the native snapshot reader. Blobs are
 * content addressed and immutable, so one settled read can answer every later snapshot of the
 * same session, across reconnects, resets and recovery cycles, without another download or parse.
 */

/** One resolved attachment body, already in the form the snapshot publishes. */
export type NativeSnapshotBlob = { bytes: number; base64: string };

/** One resolved entity JSON body, paired with its advertised wire byte size. */
export type NativeSnapshotEntity = { bytes: number; value: unknown };

type Namespace = 'asset' | 'entity';

type EntryBase = {
  namespace: Namespace;
  sessionID: string;
  hash: string;
  bytes: number;
  retained: number;
  expiresAt: number;
};

type AssetEntry = EntryBase & { namespace: 'asset'; base64: string };
type EntityEntry = EntryBase & { namespace: 'entity'; value: unknown };
type Entry = AssetEntry | EntityEntry;

/**
 * Memory one attachment entry keeps, in UTF-16 bytes: its retained body text plus its two keys.
 * `base64` is the only retained copy of the bytes, and a JavaScript string spends two bytes per
 * character, so a body costs about 2.67 times its raw size: four thirds for base64, doubled for
 * the string. The keys are charged too, so a body of zero bytes is still a positive cost and
 * cannot slip past the budget unmeasured.
 */
function assetRetained(sessionID: string, hash: string, base64: string): number {
  return base64.length * 2 + (sessionID.length + hash.length) * 2;
}

// Conservative per-node costs of the parsed JavaScript value retained for one entity JSON body.
// JSON text can be much smaller than the object graph it parses into: a number, boolean or null
// still occupies a value slot, and every string carries object overhead on top of its characters.
const JSON_VALUE_SLOT_BYTES = 8;
const JSON_STRING_OVERHEAD_BYTES = 16;
const JSON_ARRAY_OVERHEAD_BYTES = 16;
const JSON_OBJECT_OVERHEAD_BYTES = 24;

/**
 * Conservative retained memory of a parsed JSON value, in bytes. Strings are charged as UTF-16
 * text plus an object header, containers by their header and value slots, and primitive values by
 * a value slot. The traversal is iterative so a deeply nested body cannot overflow the stack while
 * being measured.
 */
function jsonValueRetained(value: unknown): number {
  let retained = 0;
  type Frame =
    | { kind: 'array'; items: readonly unknown[]; index: number }
    | { kind: 'object'; record: Record<string, unknown>; keys: readonly string[]; index: number };
  const stack: Frame[] = [];
  const addValue = (item: unknown) => {
    if (typeof item === 'string') {
      retained += JSON_STRING_OVERHEAD_BYTES + item.length * 2;
    } else if (Array.isArray(item)) {
      retained += JSON_ARRAY_OVERHEAD_BYTES + item.length * JSON_VALUE_SLOT_BYTES;
      stack.push({ kind: 'array', items: item, index: 0 });
    } else if (item !== null && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      const keys = Object.keys(record);
      retained += JSON_OBJECT_OVERHEAD_BYTES;
      for (const key of keys) {
        retained += JSON_STRING_OVERHEAD_BYTES + key.length * 2 + JSON_VALUE_SLOT_BYTES;
      }
      stack.push({ kind: 'object', record, keys, index: 0 });
    } else {
      // `null`, booleans and numbers all occupy a value slot.
      retained += JSON_VALUE_SLOT_BYTES;
    }
  };
  addValue(value);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame === undefined) break;
    if (frame.kind === 'array') {
      if (frame.index >= frame.items.length) {
        stack.pop();
        continue;
      }
      addValue(frame.items[frame.index++]);
    } else {
      const key = frame.keys[frame.index++];
      if (key === undefined) {
        stack.pop();
        continue;
      }
      addValue(frame.record[key]);
    }
  }
  return retained;
}

/**
 * Memory one entity JSON entry keeps, in bytes: a conservative estimate of its retained parsed
 * value plus its two keys. A parsed object graph costs materially more than its wire JSON, and a
 * zero-byte entity still costs its keys, so no entry can bypass the budget unmeasured.
 */
function entityRetained(sessionID: string, hash: string, value: unknown): number {
  return jsonValueRetained(value) + (sessionID.length + hash.length) * 2;
}

/** One key per retained body; the separators cannot appear in a session ID or hash. */
function entryKey(namespace: Namespace, sessionID: string, hash: string): string {
  return `${namespace}\u0000${sessionID}\u0000${hash}`;
}

/**
 * Attachment and entity JSON bodies retained across snapshot reads, keyed by session and content
 * hash under separate namespaces. The budget counts the retained text and parsed values over every
 * session of one client plus the keys of each entry, so an empty body still costs its keys. The
 * least recently read entries are evicted first, expired entries are swept lazily by the next
 * lookup or write, and a session's entries leave together when it closes.
 */
export class NativeSnapshotBlobCache {
  private readonly entries = new Map<string, Entry>();
  private retained = 0;

  constructor(
    private readonly budgetBytes: number,
    private readonly ttlMs: number = NATIVE_SNAPSHOT_BLOB_CACHE_TTL_MS,
    private readonly now: () => number = Date.now
  ) {}

  /** The retained attachment body for `hash`, or `undefined` when absent, expired or a different size. */
  read(sessionID: string, hash: string, bytes: number): NativeSnapshotBlob | undefined {
    const entry = this.lookup('asset', sessionID, hash, bytes);
    if (entry?.namespace !== 'asset') return undefined;
    return { bytes: entry.bytes, base64: entry.base64 };
  }

  /** One resolved attachment body, evicting the oldest entries until it fits the budget. */
  write(sessionID: string, hash: string, blob: NativeSnapshotBlob): void {
    const now = this.now();
    this.sweep(now);
    const retained = assetRetained(sessionID, hash, blob.base64);
    // A body that exceeds the whole budget alone is never retained: it would evict every other
    // entry and the cache would still be over its bound.
    if (retained > this.budgetBytes) return;
    const key = entryKey('asset', sessionID, hash);
    const previous = this.entries.get(key);
    if (previous) this.drop(key, previous);
    this.entries.set(key, {
      namespace: 'asset',
      sessionID,
      hash,
      bytes: blob.bytes,
      base64: blob.base64,
      retained,
      expiresAt: now + this.ttlMs,
    });
    this.retained += retained;
    this.evictToBudget();
  }

  /**
   * The retained entity JSON body for `hash`, or `undefined` when absent, expired or a different
   * size. The wrapper keeps falsy JSON values distinct from a cache miss.
   */
  readEntity(sessionID: string, hash: string, bytes: number): NativeSnapshotEntity | undefined {
    const entry = this.lookup('entity', sessionID, hash, bytes);
    if (entry?.namespace !== 'entity') return undefined;
    return { bytes: entry.bytes, value: entry.value };
  }

  /** Retain one resolved entity JSON body, evicting the oldest entries until it fits the budget. */
  writeEntity(sessionID: string, hash: string, bytes: number, value: unknown): void {
    const now = this.now();
    this.sweep(now);
    const retained = entityRetained(sessionID, hash, value);
    if (retained > this.budgetBytes) return;
    const key = entryKey('entity', sessionID, hash);
    const previous = this.entries.get(key);
    if (previous) this.drop(key, previous);
    this.entries.set(key, {
      namespace: 'entity',
      sessionID,
      hash,
      bytes,
      value,
      retained,
      expiresAt: now + this.ttlMs,
    });
    this.retained += retained;
    this.evictToBudget();
  }

  /** Drop every attachment and entity body retained for one session, which closes it. */
  forgetSession(sessionID: string): void {
    for (const [key, entry] of this.entries)
      if (entry.sessionID === sessionID) this.drop(key, entry);
  }

  private lookup(
    namespace: Namespace,
    sessionID: string,
    hash: string,
    bytes: number
  ): Entry | undefined {
    const now = this.now();
    this.sweep(now);
    const key = entryKey(namespace, sessionID, hash);
    const entry = this.entries.get(key);
    if (!entry || entry.namespace !== namespace) return undefined;
    if (entry.expiresAt <= now) {
      this.drop(key, entry);
      return undefined;
    }
    if (entry.bytes !== bytes) {
      // The advertised size disagrees with the settled body, so this entry cannot answer the
      // read. Drop it rather than serve bytes the caller did not authorize; the caller then
      // re-downloads and validates the fresh body.
      this.drop(key, entry);
      return undefined;
    }
    // Re-reads refresh the idle deadline and move the entry to the newest eviction position.
    entry.expiresAt = now + this.ttlMs;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  private sweep(now: number): void {
    while (true) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) return;
      const [key, entry] = oldest;
      if (entry.expiresAt > now) return;
      this.drop(key, entry);
    }
  }

  private evictToBudget(): void {
    while (this.retained > this.budgetBytes) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) {
        this.retained = 0;
        return;
      }
      this.drop(oldest[0], oldest[1]);
    }
  }

  private drop(key: string, entry: Entry): void {
    this.entries.delete(key);
    this.retained -= entry.retained;
  }
}
