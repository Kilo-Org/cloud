import type { RemoteMcpClientDeps } from './deps.js';
import type { RemoteMcpServer } from './server.js';

/**
 * A bounded pool of idle sessions, keyed by everything that makes two sessions
 * interchangeable. Checkout removes an entry so no two operations share it;
 * check-in returns it to the idle set, where an idle cap, a global LRU bound
 * and an idle TTL decide whether it is kept or closed.
 *
 * Expiry is checked on checkout and check-in rather than by a background
 * timer, so an idle pool holds no running work.
 */

/** How many idle sessions the pool keeps across all keys. */
const maxIdleSessions = 16;

/** How many idle sessions one key may keep, for parallel operations that finish. */
const maxIdleSessionsPerKey = 4;

/** How long a session may sit idle before it is closed instead of reused. */
const idleSessionTtlMs = 60_000;

interface SessionPoolOptions<T> {
  readonly maxSize: number;
  readonly maxIdlePerKey: number;
  readonly idleTtlMs: number;
  readonly now?: () => number;
  readonly dispose: (value: T) => void;
}

interface SessionPool<T> {
  /** Removes and returns the newest unexpired idle session for a key. */
  take(key: string): T | undefined;
  /** Returns a healthy session to the idle set, evicting what the bounds refuse. */
  put(key: string, url: string, value: T): void;
  /** Drops one already-closed session if it is still idle. */
  remove(key: string, value: T): void;
  /** Drops and closes every idle session for one server URL. */
  invalidateUrl(url: string): void;
}

interface Entry<T> {
  readonly key: string;
  readonly url: string;
  readonly value: T;
  readonly idleSince: number;
}

interface PoolState<T> {
  readonly options: SessionPoolOptions<T>;
  readonly idle: Map<Entry<T>, true>;
  readonly byKey: Map<string, Entry<T>[]>;
  readonly clock: () => number;
}

/** A session's key and destination, before it is checked in. */
interface SessionIdentity {
  readonly key: string;
  readonly url: string;
}

const identities = new WeakMap<object, number>();
const identitySequence = { next: 0 };

const identityOf = (value: object): number => {
  const held = identities.get(value);
  if (held !== undefined) {
    return held;
  }
  identitySequence.next += 1;
  identities.set(value, identitySequence.next);
  return identitySequence.next;
};

const identityAt = (holder: object, name: string): number => {
  const value: unknown = Reflect.get(holder, name);
  if (typeof value === 'function' || (typeof value === 'object' && value !== null)) {
    return identityOf(value);
  }
  return 0;
};

const compareText = (left: string, right: string): number => {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
};

const canonicalEntries = (
  value: Readonly<Record<string, string>> | undefined
): readonly (readonly [string, string])[] => {
  const headers: Readonly<Record<string, string>> = value ?? {};
  return Object.entries(headers).sort(([left], [right]) => compareText(left, right));
};

const connectionKey = (
  server: RemoteMcpServer,
  deps: RemoteMcpClientDeps,
  credential: Readonly<Record<string, string>>
): string =>
  JSON.stringify([
    server.url,
    server.auth.type,
    canonicalEntries(server.headers),
    identityAt(deps, 'fetch'),
    identityAt(deps, 'resolveHostAddresses'),
    identityAt(deps, 'jsonSchemaValidator'),
    identityAt(deps, 'authProvider'),
    canonicalEntries(credential),
  ]);

const removeFromKey = <T>(state: PoolState<T>, entry: Entry<T>): void => {
  const entries = state.byKey.get(entry.key);
  if (entries === undefined) {
    return;
  }
  const index = entries.indexOf(entry);
  if (index !== -1) {
    entries.splice(index, 1);
  }
  if (entries.length === 0) {
    state.byKey.delete(entry.key);
  }
};

const dropEntry = <T>(state: PoolState<T>, entry: Entry<T>, close: boolean): void => {
  state.idle.delete(entry);
  removeFromKey(state, entry);
  if (close) {
    state.options.dispose(entry.value);
  }
};

const sweep = <T>(state: PoolState<T>, now: number): void => {
  for (const entry of state.idle.keys()) {
    if (now - entry.idleSince >= state.options.idleTtlMs) {
      dropEntry(state, entry, true);
    }
  }
};

const evictOldest = <T>(state: PoolState<T>): void => {
  const [oldest] = state.idle.keys();
  if (oldest !== undefined) {
    dropEntry(state, oldest, true);
  }
};

const takeEntry = <T>(state: PoolState<T>, key: string): Entry<T> | undefined => {
  const entries = state.byKey.get(key);
  if (entries === undefined) {
    return undefined;
  }
  const entry = entries.pop();
  if (entry === undefined) {
    return undefined;
  }
  if (entries.length === 0) {
    state.byKey.delete(key);
  }
  state.idle.delete(entry);
  return entry;
};

const enforceKeyCap = <T>(state: PoolState<T>, key: string): void => {
  const entries = state.byKey.get(key);
  if (entries === undefined || entries.length < state.options.maxIdlePerKey) {
    return;
  }
  const [oldest] = entries;
  if (oldest !== undefined) {
    dropEntry(state, oldest, true);
  }
};

const makeRoom = <T>(state: PoolState<T>): void => {
  while (state.idle.size >= state.options.maxSize) {
    evictOldest(state);
  }
};

const addEntry = <T>(state: PoolState<T>, entry: Entry<T>): void => {
  const entries = state.byKey.get(entry.key);
  if (entries === undefined) {
    state.byKey.set(entry.key, [entry]);
  } else {
    entries.push(entry);
  }
  state.idle.set(entry, true);
};

const putEntry = <T>(state: PoolState<T>, identity: SessionIdentity, value: T): void => {
  const { options } = state;
  if (options.maxSize <= 0 || options.maxIdlePerKey <= 0) {
    options.dispose(value);
    return;
  }
  const now = state.clock();
  sweep(state, now);
  enforceKeyCap(state, identity.key);
  makeRoom(state);
  addEntry(state, { ...identity, value, idleSince: now });
};

const removeEntry = <T>(state: PoolState<T>, key: string, value: T): void => {
  const entries = state.byKey.get(key);
  if (entries === undefined) {
    return;
  }
  const entry = entries.find(held => held.value === value);
  if (entry !== undefined) {
    dropEntry(state, entry, false);
  }
};

const invalidateUrlEntries = <T>(state: PoolState<T>, url: string): void => {
  for (const entry of state.idle.keys()) {
    if (entry.url === url) {
      dropEntry(state, entry, true);
    }
  }
};

const createSessionPool = <T>(options: SessionPoolOptions<T>): SessionPool<T> => {
  const state: PoolState<T> = {
    options,
    idle: new Map(),
    byKey: new Map(),
    clock: options.now ?? Date.now,
  };
  return {
    take: key => {
      sweep(state, state.clock());
      return takeEntry(state, key)?.value;
    },
    put: (key, url, value) => {
      putEntry(state, { key, url }, value);
    },
    remove: (key, value) => {
      removeEntry(state, key, value);
    },
    invalidateUrl: url => {
      invalidateUrlEntries(state, url);
    },
  };
};

export type { SessionPool, SessionPoolOptions };
export {
  connectionKey,
  createSessionPool,
  idleSessionTtlMs,
  maxIdleSessions,
  maxIdleSessionsPerKey,
};
