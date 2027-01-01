/**
 * Retained content-addressed blobs for the native snapshot reader. Bodies are immutable, so one
 * settled read can answer every later snapshot of the same session, across reconnects, resets and
 * recovery cycles, without another download, base64 encode or validation pass.
 */

/** One resolved attachment body, already in the form the snapshot publishes. */
export type NativeSnapshotBlob = { bytes: number; base64: string };

/** One parsed entity JSON blob, wrapped so a JSON `null` stays distinct from a cache miss. */
export type NativeSnapshotEntity = { value: unknown };

type AttachmentEntry = {
  kind: 'attachment';
  sessionID: string;
  hash: string;
  bytes: number;
  base64: string;
  retained: number;
  expiresAt: number;
};

type EntityEntry = {
  kind: 'entity';
  sessionID: string;
  hash: string;
  bytes: number;
  json: string;
  retained: number;
  expiresAt: number;
};

type Entry = AttachmentEntry | EntityEntry;

/** Default lifetime of one retained entry; sliding reads extend it from the read time. */
export const NATIVE_SNAPSHOT_BLOB_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * Memory one entry keeps, in UTF-16 bytes: its retained body text plus its two keys. `base64` is
 * the only retained copy of attachment bytes, and a JavaScript string spends two bytes per
 * character, so a body costs about 2.67 times its raw size: four thirds for base64, doubled for
 * the string. Entity blobs retain their serialized JSON text the same way. The keys are charged
 * too, so a body of zero bytes is still a positive cost and cannot slip past the budget
 * unmeasured.
 */
function entryRetained(sessionID: string, hash: string, body: string): number {
  return body.length * 2 + (sessionID.length + hash.length) * 2;
}

/** Serialize one JSON value exactly like `JSON.stringify`, except that negative zero stays `-0`. */
function serializeEntityJson(
  value: unknown,
  key = '',
  stack = new Set<object>()
): string | undefined {
  let current = value;
  if (current !== null && (typeof current === 'object' || typeof current === 'bigint')) {
    const toJSON = (current as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') current = toJSON.call(current, key);
  }
  if (current instanceof Number) current = Number(current);
  else if (current instanceof String) current = String(current);
  else if (current instanceof Boolean) current = Boolean.prototype.valueOf.call(current);
  if (current === null) return 'null';
  switch (typeof current) {
    case 'undefined':
    case 'function':
    case 'symbol':
      return undefined;
    case 'boolean':
      return current ? 'true' : 'false';
    case 'string':
      return JSON.stringify(current);
    case 'number':
      if (!Number.isFinite(current)) return 'null';
      return Object.is(current, -0) ? '-0' : String(current);
    case 'bigint':
      throw new TypeError('Do not know how to serialize a BigInt');
    case 'object': {
      if (stack.has(current)) throw new TypeError('Converting circular structure to JSON');
      stack.add(current);
      try {
        if (Array.isArray(current)) {
          const items: string[] = [];
          for (let index = 0; index < current.length; index++) {
            const item = serializeEntityJson(current[index], String(index), stack);
            items.push(item === undefined ? 'null' : item);
          }
          return `[${items.join(',')}]`;
        }
        const entries: string[] = [];
        for (const property of Object.keys(current)) {
          const child = serializeEntityJson(
            (current as Record<string, unknown>)[property],
            property,
            stack
          );
          if (child !== undefined) entries.push(`${JSON.stringify(property)}:${child}`);
        }
        return `{${entries.join(',')}}`;
      } finally {
        stack.delete(current);
      }
    }
  }
  return undefined;
}

/** One key per retained body, namespaced so attachments and entity JSON never collide. */
function entryKey(kind: Entry['kind'], sessionID: string, hash: string): string {
  return `${kind}\u0000${sessionID}\u0000${hash}`;
}

/**
 * Immutable snapshot blobs retained across snapshot reads, keyed by namespace, session and content
 * hash. The budget counts the retained UTF-16 body text over every session of one client plus the
 * keys of each entry, so an empty body still costs its keys. The least recently read entries are
 * evicted first, every entry expires after a bounded sliding TTL, and a session's entries leave
 * together when it closes.
 */
export class NativeSnapshotBlobCache {
  private readonly entries = new Map<string, Entry>();
  private retained = 0;

  constructor(
    private readonly budgetBytes: number,
    private readonly ttlMs: number = NATIVE_SNAPSHOT_BLOB_CACHE_TTL_MS
  ) {}

  /** The retained attachment body for `hash`, or `undefined` when it is absent or a different size. */
  read(sessionID: string, hash: string, bytes: number): NativeSnapshotBlob | undefined {
    const key = entryKey('attachment', sessionID, hash);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const now = Date.now();
    if (entry.expiresAt <= now) {
      this.drop(key, entry);
      return undefined;
    }
    if (entry.kind !== 'attachment' || entry.bytes !== bytes) {
      // The advertised size disagrees with the settled body, so this entry cannot answer the
      // read. Drop it rather than serve bytes the caller did not authorize; the caller then
      // re-downloads and the existing length check validates the fresh body.
      this.drop(key, entry);
      return undefined;
    }
    // Re-reads move the entry to the newest position the eviction reads and extend its TTL so
    // insertion order and expiry order stay aligned.
    this.touch(key, entry, now);
    return { bytes: entry.bytes, base64: entry.base64 };
  }

  /** Retain one resolved attachment body, evicting the oldest entries until it fits the budget. */
  write(sessionID: string, hash: string, blob: NativeSnapshotBlob): void {
    const retained = entryRetained(sessionID, hash, blob.base64);
    // A body that exceeds the whole budget alone is never retained: it would evict every other
    // entry and the cache would still be over its bound.
    if (retained > this.budgetBytes) return;
    const now = Date.now();
    this.sweepExpired(now);
    const key = entryKey('attachment', sessionID, hash);
    this.insert(key, {
      kind: 'attachment',
      sessionID,
      hash,
      bytes: blob.bytes,
      base64: blob.base64,
      retained,
      expiresAt: now + this.ttlMs,
    });
  }

  /** The parsed entity JSON for `hash`, or `undefined` when absent or a different size. */
  readEntity(sessionID: string, hash: string, bytes: number): NativeSnapshotEntity | undefined {
    const key = entryKey('entity', sessionID, hash);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const now = Date.now();
    if (entry.expiresAt <= now) {
      this.drop(key, entry);
      return undefined;
    }
    if (entry.kind !== 'entity' || entry.bytes !== bytes) {
      // A size disagreement invalidates the entry; the caller re-fetches and validates the
      // fresh body instead of trusting bytes the authoritative reference did not advertise.
      this.drop(key, entry);
      return undefined;
    }
    this.touch(key, entry, now);
    // Parse a fresh copy for every read so callers cannot mutate the retained entry.
    return { value: JSON.parse(entry.json) as unknown };
  }

  /** Retain one entity JSON blob, serialized so caller mutation cannot corrupt the cache. */
  writeEntity(sessionID: string, hash: string, bytes: number, value: unknown): void {
    const json = serializeEntityJson(value);
    if (json === undefined) return;
    const retained = entryRetained(sessionID, hash, json);
    if (retained > this.budgetBytes) return;
    const now = Date.now();
    this.sweepExpired(now);
    const key = entryKey('entity', sessionID, hash);
    this.insert(key, {
      kind: 'entity',
      sessionID,
      hash,
      bytes,
      json,
      retained,
      expiresAt: now + this.ttlMs,
    });
  }

  /** Drop every attachment and entity body retained for one session. */
  forgetSession(sessionID: string): void {
    for (const [key, entry] of this.entries)
      if (entry.sessionID === sessionID) this.drop(key, entry);
  }

  /** Drop every retained attachment and entity body. */
  clear(): void {
    this.entries.clear();
    this.retained = 0;
  }

  private insert(key: string, entry: Entry): void {
    const previous = this.entries.get(key);
    if (previous) this.drop(key, previous);
    this.entries.set(key, entry);
    this.retained += entry.retained;
    while (this.retained > this.budgetBytes) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) {
        this.retained = 0;
        return;
      }
      this.drop(oldest[0], oldest[1]);
    }
  }

  private touch(key: string, entry: Entry, now: number): void {
    this.entries.delete(key);
    entry.expiresAt = now + this.ttlMs;
    this.entries.set(key, entry);
  }

  /** Expired entries always sit at the front because reads and writes keep LRU and TTL aligned. */
  private sweepExpired(now: number): void {
    for (;;) {
      const oldest = this.entries.entries().next().value;
      if (!oldest || oldest[1].expiresAt > now) return;
      this.drop(oldest[0], oldest[1]);
    }
  }

  private drop(key: string, entry: Entry): void {
    this.entries.delete(key);
    this.retained -= entry.retained;
  }
}
