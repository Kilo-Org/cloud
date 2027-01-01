/**
 * A small, shared cache of values decoded from wire text.
 *
 * A session sends its whole history on every request, and the prompt assembler
 * builds fresh parts each time, so caching by part identity would miss on every
 * request. The key here is the session, the value type and the exact source
 * text: identical text never needs parsing twice, and changed text can never
 * reuse an old result. A request without a session key stays uncached.
 */
type DecodeKind = 'tool-arguments' | 'reasoning-seal';

interface SessionCache {
  readonly 'tool-arguments': Map<string, CacheEntry>;
  readonly 'reasoning-seal': Map<string, CacheEntry>;
}

interface CacheEntry {
  readonly bucket: Map<string, CacheEntry>;
  readonly sessionKey: string;
  readonly session: SessionCache;
  readonly source: string;
  readonly value: unknown;
  readonly bytes: number;
  readonly expiresAt: number;
  mark: number;
  prev: CacheEntry | undefined;
  next: CacheEntry | undefined;
}

interface DecodeScope {
  readonly read: <T>(
    source: string,
    decode: (source: string) => T,
    clone: (stored: unknown) => T
  ) => T;
  readonly finish: () => void;
}

interface ScopeState {
  readonly sessionKey: string;
  readonly kind: DecodeKind;
  readonly mark: number;
  readonly now: number;
  session: SessionCache | undefined;
  live: number;
}

const cacheLimits = {
  maxEntries: 512,
  maxBytes: 1_000_000,
  ttlMs: 5 * 60 * 1000,
} as const;

const cache = {
  sessions: new Map<string, SessionCache>(),
  head: undefined as CacheEntry | undefined,
  tail: undefined as CacheEntry | undefined,
  entries: 0,
  bytesHeld: 0,
  generation: 0,
};

const unlink = (entry: CacheEntry): void => {
  if (entry.prev === undefined) {
    cache.head = entry.next;
  } else {
    entry.prev.next = entry.next;
  }
  if (entry.next === undefined) {
    cache.tail = entry.prev;
  } else {
    entry.next.prev = entry.prev;
  }
  entry.prev = undefined;
  entry.next = undefined;
};

const append = (entry: CacheEntry): void => {
  entry.prev = cache.tail;
  entry.next = undefined;
  if (cache.tail === undefined) {
    cache.head = entry;
  } else {
    cache.tail.next = entry;
  }
  cache.tail = entry;
};

const touch = (entry: CacheEntry): void => {
  if (cache.tail === entry) {
    return;
  }
  unlink(entry);
  append(entry);
};

const pruneSession = (sessionKey: string, session: SessionCache): void => {
  if (
    session['tool-arguments'].size === 0 &&
    session['reasoning-seal'].size === 0 &&
    cache.sessions.get(sessionKey) === session
  ) {
    cache.sessions.delete(sessionKey);
  }
};

const forget = (entry: CacheEntry): void => {
  const { bucket, session, sessionKey } = entry;
  bucket.delete(entry.source);
  unlink(entry);
  cache.entries -= 1;
  cache.bytesHeld -= entry.bytes;
  pruneSession(sessionKey, session);
};

const sessionOf = (sessionKey: string): SessionCache => {
  const found = cache.sessions.get(sessionKey);
  if (found !== undefined) {
    return found;
  }
  const created: SessionCache = {
    'tool-arguments': new Map<string, CacheEntry>(),
    'reasoning-seal': new Map<string, CacheEntry>(),
  };
  cache.sessions.set(sessionKey, created);
  return created;
};

const sessionIn = (state: ScopeState): SessionCache => {
  if (state.session === undefined || cache.sessions.get(state.sessionKey) !== state.session) {
    state.session = sessionOf(state.sessionKey);
  }
  return state.session;
};

const evict = (): void => {
  while (cache.entries > cacheLimits.maxEntries || cache.bytesHeld > cacheLimits.maxBytes) {
    const oldest = cache.head;
    if (oldest === undefined) {
      return;
    }
    forget(oldest);
  }
};

const remember = (entry: CacheEntry): void => {
  entry.bucket.set(entry.source, entry);
  cache.entries += 1;
  cache.bytesHeld += entry.bytes;
  append(entry);
  evict();
};

const bytesOf = (source: string): number =>
  /* Source text and its decoded copy weigh roughly the same, and both are
     retained by the entry. The constant covers object overhead. */
  source.length * 4 + 64;

const markUsed = (state: ScopeState, entry: CacheEntry): void => {
  if (entry.mark !== state.mark) {
    entry.mark = state.mark;
    state.live += 1;
  }
};

const lookup = (state: ScopeState, source: string): CacheEntry | undefined => {
  const found = sessionIn(state)[state.kind].get(source);
  if (found === undefined) {
    return undefined;
  }
  if (state.now >= found.expiresAt) {
    forget(found);
    return undefined;
  }
  touch(found);
  markUsed(state, found);
  return found;
};

const rememberDecoded = (state: ScopeState, source: string, value: unknown): void => {
  const bytes = bytesOf(source);
  if (bytes > cacheLimits.maxBytes) {
    return;
  }
  const session = sessionIn(state);
  const entry: CacheEntry = {
    bucket: session[state.kind],
    sessionKey: state.sessionKey,
    session,
    source,
    value,
    bytes,
    expiresAt: state.now + cacheLimits.ttlMs,
    mark: state.mark,
    prev: undefined,
    next: undefined,
  };
  remember(entry);
  state.live += 1;
};

const dropStale = (state: ScopeState): void => {
  const { sessionKey, kind, mark, live } = state;
  const session = state.session ?? cache.sessions.get(sessionKey);
  if (session === undefined) {
    return;
  }
  if (session[kind].size !== live) {
    for (const entry of session[kind].values()) {
      if (entry.mark !== mark) {
        forget(entry);
      }
    }
  }
  pruneSession(sessionKey, session);
};

const openDecodeScope = (
  cacheKey: string | undefined,
  kind: DecodeKind
): DecodeScope | undefined => {
  if (cacheKey === undefined) {
    return undefined;
  }
  cache.generation += 1;
  const state: ScopeState = {
    sessionKey: cacheKey,
    kind,
    mark: cache.generation,
    now: Date.now(),
    session: undefined,
    live: 0,
  };
  return {
    read: <T>(source: string, decode: (source: string) => T, clone: (stored: unknown) => T): T => {
      const hit = lookup(state, source);
      if (hit !== undefined) {
        return clone(hit.value);
      }
      const decoded = decode(source);
      rememberDecoded(state, source, clone(decoded));
      return decoded;
    },
    finish: () => {
      dropStale(state);
    },
  };
};

const resetDecodedCache = (): void => {
  cache.sessions.clear();
  cache.head = undefined;
  cache.tail = undefined;
  cache.entries = 0;
  cache.bytesHeld = 0;
  cache.generation = 0;
};

export type { DecodeScope };
export { cacheLimits, openDecodeScope, resetDecodedCache };
