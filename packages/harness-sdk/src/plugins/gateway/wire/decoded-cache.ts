/** Bounded, expiring per-session cache of decoded historical prompt parts. */
type ToolArguments = Record<string, unknown>;
interface ReasoningSeal {
  readonly id: string;
  readonly encrypted_content: string;
}
interface ToolArgumentsScope {
  readonly read: (source: string, decode: () => ToolArguments) => ToolArguments;
  readonly retain: () => void;
}
interface ReasoningSealScope {
  readonly read: (source: string, decode: () => ReasoningSeal) => ReasoningSeal;
  readonly retain: () => void;
}
interface DecodedCacheOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
}
type CachedValue =
  | { readonly kind: 'arguments'; readonly value: ToolArguments }
  | { readonly kind: 'seal'; readonly value: ReasoningSeal };
interface CachedEntry {
  readonly scope: string;
  readonly key: string;
  readonly value: CachedValue;
  readonly bytes: number;
  readonly expiresAt: number;
  seen: number;
}
interface Lookup {
  readonly source: string;
  readonly seen: number;
  readonly kind: CachedValue['kind'];
}
interface StoredValue {
  readonly source: string;
  readonly seen: number;
  readonly value: CachedValue;
}

const defaultMaxEntries = 4096;
const defaultMaxBytes = 16 * 1024 * 1024;
const defaultTtlMs = 10 * 60 * 1000;

const cloneJson = (value: unknown): unknown => {
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(item => cloneJson(item));
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneJson(item)]));
};

const cloneArguments = (value: ToolArguments): ToolArguments =>
  Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneJson(item)]));

const cloneSeal = (value: ReasoningSeal): ReasoningSeal => ({ ...value });

const measureArray = (value: readonly unknown[]): number => {
  let bytes = 16;
  for (const item of value) {
    bytes += measure(item);
  }
  return bytes;
};

const measureObject = (value: object): number => {
  let bytes = 16;
  for (const key of Object.keys(value)) {
    bytes += key.length * 2 + measure(Reflect.get(value, key)) + 8;
  }
  return bytes;
};

const measure = (value: unknown): number => {
  if (typeof value === 'string') {
    return value.length * 2;
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    return 8;
  }
  if (typeof value !== 'object' || value === null) {
    return 4;
  }
  return Array.isArray(value) ? measureArray(value) : measureObject(value);
};

class DecodedCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly scopes = new Map<string, Map<string, CachedEntry>>();
  /** Insertion order is expiry order because every TTL is the same. */
  private readonly entries = new Map<CachedEntry, true>();
  private renders = 0;
  private totalBytes = 0;

  constructor(options: DecodedCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? defaultMaxEntries;
    this.maxBytes = options.maxBytes ?? defaultMaxBytes;
    this.ttlMs = options.ttlMs ?? defaultTtlMs;
    this.now = options.now ?? (() => Date.now());
  }

  get entryCount(): number {
    return this.entries.size;
  }

  get byteCount(): number {
    return this.totalBytes;
  }

  /** Tool-call arguments for one prompt; no session means no scope. */
  toolArguments(session: string | undefined): ToolArgumentsScope | undefined {
    const scopeKey = this.scopeKey('arguments', session);
    if (scopeKey === undefined) {
      return undefined;
    }
    const seen = ++this.renders;
    return {
      read: (source, decode) => this.readArguments(scopeKey, { source, decode, seen }),
      retain: () => {
        this.retain(scopeKey, seen);
      },
    };
  }

  /** Reasoning seals for one prompt, separate from tool arguments. */
  reasoningSeals(session: string | undefined): ReasoningSealScope | undefined {
    const scopeKey = this.scopeKey('seals', session);
    if (scopeKey === undefined) {
      return undefined;
    }
    const seen = ++this.renders;
    return {
      read: (source, decode) => this.readSeal(scopeKey, { source, decode, seen }),
      retain: () => {
        this.retain(scopeKey, seen);
      },
    };
  }

  private scopeKey(shape: string, session: string | undefined): string | undefined {
    if (session === undefined || this.maxEntries <= 0 || this.maxBytes <= 0 || this.ttlMs <= 0) {
      return undefined;
    }
    return `${shape}\u0000${session}`;
  }

  private readArguments(
    scopeKey: string,
    request: {
      readonly source: string;
      readonly decode: () => ToolArguments;
      readonly seen: number;
    }
  ): ToolArguments {
    const { source, decode, seen } = request;
    const hit = this.lookup(scopeKey, { source, seen, kind: 'arguments' });
    if (hit?.kind === 'arguments') {
      return cloneArguments(hit.value);
    }
    const value = decode();
    this.store(scopeKey, { source, seen, value: { kind: 'arguments', value } });
    return cloneArguments(value);
  }

  private readSeal(
    scopeKey: string,
    request: {
      readonly source: string;
      readonly decode: () => ReasoningSeal;
      readonly seen: number;
    }
  ): ReasoningSeal {
    const { source, decode, seen } = request;
    const hit = this.lookup(scopeKey, { source, seen, kind: 'seal' });
    if (hit?.kind === 'seal') {
      return cloneSeal(hit.value);
    }
    const value = decode();
    this.store(scopeKey, { source, seen, value: { kind: 'seal', value } });
    return cloneSeal(value);
  }

  private lookup(scopeKey: string, request: Lookup): CachedValue | undefined {
    const now = this.now();
    this.purgeExpired(now);
    const existing = this.scopes.get(scopeKey)?.get(request.source);
    if (existing === undefined) {
      return undefined;
    }
    if (now < existing.expiresAt && existing.value.kind === request.kind) {
      existing.seen = request.seen;
      return existing.value;
    }
    this.remove(existing);
    return undefined;
  }

  private store(scopeKey: string, request: StoredValue): void {
    const bytes = request.source.length * 2 + measure(request.value.value);
    if (bytes > this.maxBytes) {
      return;
    }
    const scope = this.scopeFor(scopeKey);
    const previous = scope.get(request.source);
    if (previous !== undefined) {
      this.remove(previous);
    }
    const entry: CachedEntry = {
      scope: scopeKey,
      key: request.source,
      value: request.value,
      bytes,
      expiresAt: this.now() + this.ttlMs,
      seen: request.seen,
    };
    scope.set(request.source, entry);
    this.track(entry);
  }

  private scopeFor(scopeKey: string): Map<string, CachedEntry> {
    const existing = this.scopes.get(scopeKey);
    if (existing !== undefined) {
      return existing;
    }
    const created = new Map<string, CachedEntry>();
    this.scopes.set(scopeKey, created);
    return created;
  }

  private track(entry: CachedEntry): void {
    this.entries.set(entry, true);
    this.totalBytes += entry.bytes;
    this.evict();
  }

  private evict(): void {
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) {
        return;
      }
      this.remove(oldest);
    }
  }

  private purgeExpired(now: number): void {
    for (const entry of this.entries.keys()) {
      if (now < entry.expiresAt) {
        break;
      }
      this.remove(entry);
    }
  }

  private retain(scopeKey: string, seen: number): void {
    this.purgeExpired(this.now());
    const scope = this.scopes.get(scopeKey);
    if (scope === undefined) {
      return;
    }
    for (const entry of scope.values()) {
      if (entry.seen !== seen) {
        this.remove(entry);
      }
    }
  }

  private remove(entry: CachedEntry): void {
    if (!this.entries.delete(entry)) {
      return;
    }
    this.totalBytes -= entry.bytes;
    const scope = this.scopes.get(entry.scope);
    if (scope === undefined) {
      return;
    }
    scope.delete(entry.key);
    if (scope.size === 0) {
      this.scopes.delete(entry.scope);
    }
  }
}

export type {
  DecodedCacheOptions,
  ReasoningSeal,
  ReasoningSealScope,
  ToolArguments,
  ToolArgumentsScope,
};
export { DecodedCache };
