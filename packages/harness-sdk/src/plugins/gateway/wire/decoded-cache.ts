/** Bounded, expiring per-session cache of decoded historical prompt parts. */
import {
  cloneArguments,
  cloneSeal,
  measure,
  type CachedEntry,
  type CachedValue,
  type Lookup,
  type ReasoningSeal,
  type RenderRef,
  type StoredValue,
  type ToolArguments,
} from './decoded-value.js';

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

const defaultMaxEntries = 4096;
const defaultMaxBytes = 16 * 1024 * 1024;
const defaultTtlMs = 10 * 60 * 1000;

class DecodedCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly scopes = new Map<string, Map<string, CachedEntry>>();
  /** LRU order: a hit moves its entry to the back, and eviction takes the front. */
  private readonly entries = new Map<CachedEntry, true>();
  /** Insertion order is expiry order: hits never change an expiry and the clock is monotonic. */
  private readonly expirations = new Map<CachedEntry, true>();
  /** Scopes whose working set did not fit; they stay uncached until their deadline. */
  private readonly blocked = new Map<string, number>();
  private renders = 0;
  private totalBytes = 0;
  private lastNow = Number.NEGATIVE_INFINITY;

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

  private clock(): number {
    const now = this.now();
    if (now > this.lastNow) {
      this.lastNow = now;
    }
    return this.lastNow;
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
    const now = this.clock();
    this.purgeExpired(now);
    if (this.isBlocked(scopeKey, now)) {
      return undefined;
    }
    const existing = this.scopes.get(scopeKey)?.get(request.source);
    return existing === undefined ? undefined : this.use(existing, request, now);
  }

  private use(existing: CachedEntry, request: Lookup, now: number): CachedValue | undefined {
    if (now >= existing.expiresAt || existing.value.kind !== request.kind) {
      this.remove(existing);
      return undefined;
    }
    existing.seen = request.seen;
    this.entries.delete(existing);
    this.entries.set(existing, true);
    return existing.value;
  }

  private store(scopeKey: string, request: StoredValue): void {
    const now = this.clock();
    if (this.isBlocked(scopeKey, now)) {
      return;
    }
    this.insert(scopeKey, request, now);
  }

  private insert(scopeKey: string, request: StoredValue, now: number): void {
    const bytes = request.source.length * 2 + measure(request.value.value);
    if (bytes > this.maxBytes) {
      return;
    }
    this.replace(scopeKey, request.source);
    const scope = this.scopeFor(scopeKey);
    const entry: CachedEntry = {
      scope: scopeKey,
      key: request.source,
      value: request.value,
      bytes,
      expiresAt: now + this.ttlMs,
      seen: request.seen,
    };
    scope.set(request.source, entry);
    this.track(entry, { scope: scopeKey, seen: request.seen });
  }

  private replace(scopeKey: string, key: string): void {
    const previous = this.scopes.get(scopeKey)?.get(key);
    if (previous !== undefined) {
      this.remove(previous);
    }
  }

  private scopeFor(scopeKey: string): Map<string, CachedEntry> {
    const scope = this.scopes.get(scopeKey) ?? new Map<string, CachedEntry>();
    this.scopes.set(scopeKey, scope);
    return scope;
  }

  private track(entry: CachedEntry, render: RenderRef): void {
    this.entries.set(entry, true);
    this.expirations.set(entry, true);
    this.totalBytes += entry.bytes;
    this.evict(render);
  }

  private evict(render: RenderRef): void {
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) {
        return;
      }
      /* Evicting a value stored earlier in the same render means that one
         scope's working set alone exceeds the cache, so storing the rest of it
         would only thrash other scopes out on every request. */
      const oversized = oldest.scope === render.scope && oldest.seen === render.seen;
      this.remove(oldest);
      if (oversized) {
        this.block(render.scope);
        return;
      }
    }
  }

  private block(scopeKey: string): void {
    const now = this.clock();
    this.pruneBlocked(now);
    this.blocked.set(scopeKey, now + this.ttlMs);
    while (this.blocked.size > this.maxEntries) {
      let oldestKey: string | undefined;
      let oldestDeadline = Number.POSITIVE_INFINITY;
      for (const [blockedKey, deadline] of this.blocked) {
        if (blockedKey !== scopeKey && deadline < oldestDeadline) {
          oldestKey = blockedKey;
          oldestDeadline = deadline;
        }
      }
      if (oldestKey === undefined) {
        break;
      }
      this.blocked.delete(oldestKey);
    }
    const scope = this.scopes.get(scopeKey);
    if (scope === undefined) {
      return;
    }
    for (const entry of scope.values()) {
      this.remove(entry);
    }
  }

  private pruneBlocked(now: number): void {
    for (const [blockedKey, deadline] of this.blocked) {
      if (now >= deadline) {
        this.blocked.delete(blockedKey);
      }
    }
  }

  private isBlocked(scopeKey: string, now: number): boolean {
    const until = this.blocked.get(scopeKey);
    if (until === undefined || now < until) {
      return until !== undefined;
    }
    this.blocked.delete(scopeKey);
    return false;
  }

  private purgeExpired(now: number): void {
    for (const entry of this.expirations.keys()) {
      if (now < entry.expiresAt) {
        break;
      }
      this.remove(entry);
    }
  }

  private retain(scopeKey: string, seen: number): void {
    this.purgeExpired(this.clock());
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
    this.expirations.delete(entry);
    this.totalBytes -= entry.bytes;
    const scope = this.scopes.get(entry.scope);
    if (scope === undefined || scope.get(entry.key) !== entry) {
      return;
    }
    scope.delete(entry.key);
    if (scope.size === 0) {
      this.scopes.delete(entry.scope);
    }
  }
}

export type { DecodedCacheOptions, ReasoningSealScope, ToolArgumentsScope };
export type { ReasoningSeal, ToolArguments } from './decoded-value.js';
export { DecodedCache };
