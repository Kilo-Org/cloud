import type {
  CheckedIn,
  Entry,
  PoolState,
  SessionPool,
  SessionPoolOptions,
  Taken,
  UrlState,
} from './pool-types.js';

/**
 * A bounded pool of idle sessions, keyed by everything that makes two sessions
 * interchangeable: checkout removes an entry, check-in returns it where an idle
 * cap, LRU bound and idle TTL decide whether it is kept or closed. An unref'd
 * timer closes the earliest expiring idle session without further activity, and
 * a per-URL revision stops a pre-invalidation checkout from being pooled later.
 */

/** How many idle sessions the pool keeps across all keys. */
const maxIdleSessions = 16;

/** How many idle sessions one key may keep, for parallel operations that finish. */
const maxIdleSessionsPerKey = 4;

/** How long a session may sit idle before it is closed instead of reused. */
const idleSessionTtlMs = 60_000;

declare const setTimeout: (handler: () => void, timeoutMs: number) => unknown;
declare const clearTimeout: (handle: unknown) => void;

const unrefTimer = (timer: unknown): void => {
  if (typeof timer !== 'object' || timer === null) {
    return;
  }
  const unref: unknown = Reflect.get(timer, 'unref');
  if (typeof unref === 'function') {
    Reflect.apply(unref, timer, []);
  }
};

const dropUrlState = <T>(state: PoolState<T>, urlState: UrlState): void => {
  if (urlState.active === 0 && urlState.idle === 0 && state.urls.get(urlState.url) === urlState) {
    state.urls.delete(urlState.url);
  }
};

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
  entry.urlState.idle -= 1;
  dropUrlState(state, entry.urlState);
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

const clearTimer = <T>(state: PoolState<T>): void => {
  if (state.timer !== undefined) {
    clearTimeout(state.timer);
    state.timer = undefined;
  }
};

const earliestExpiry = <T>(state: PoolState<T>): number => {
  let earliest = Number.POSITIVE_INFINITY;
  for (const entry of state.idle.keys()) {
    const expires = entry.idleSince + state.options.idleTtlMs;
    if (expires < earliest) {
      earliest = expires;
    }
  }
  return earliest;
};

const armTimer = <T>(state: PoolState<T>, delay: number): void => {
  const timer = setTimeout(() => {
    state.timer = undefined;
    sweep(state, state.clock());
    schedule(state);
  }, delay);
  unrefTimer(timer);
  state.timer = timer;
};

const schedule = <T>(state: PoolState<T>): void => {
  clearTimer(state);
  if (state.idle.size === 0) {
    return;
  }
  const earliest = earliestExpiry(state);
  if (!Number.isFinite(earliest)) {
    return;
  }
  armTimer(state, Math.max(0, earliest - state.clock()));
};

const evictOldest = <T>(state: PoolState<T>): void => {
  const [oldest] = state.idle.keys();
  if (oldest !== undefined) {
    dropEntry(state, oldest, true);
  }
};

const popEntry = <T>(state: PoolState<T>, key: string): Entry<T> | undefined => {
  const entries = state.byKey.get(key);
  if (entries === undefined) {
    return undefined;
  }
  const entry = entries.pop();
  if (entries.length === 0) {
    state.byKey.delete(key);
  }
  return entry;
};

const takeEntry = <T>(state: PoolState<T>, key: string): Taken<T> | undefined => {
  const entry = popEntry(state, key);
  if (entry === undefined) {
    return undefined;
  }
  state.idle.delete(entry);
  entry.urlState.idle -= 1;
  entry.urlState.active += 1;
  return { value: entry.value, revision: entry.urlState.revision };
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
  entry.urlState.idle += 1;
};

const prepareForIdle = <T>(
  state: PoolState<T>,
  { key, url, revision }: CheckedIn<T>
): { readonly urlState: UrlState; readonly now: number } | undefined => {
  const urlState = state.urls.get(url);
  if (urlState === undefined || urlState.revision !== revision) {
    return undefined;
  }
  if (state.options.maxSize <= 0 || state.options.maxIdlePerKey <= 0) {
    return undefined;
  }
  const now = state.clock();
  sweep(state, now);
  enforceKeyCap(state, key);
  makeRoom(state);
  return { urlState, now };
};

const putEntry = <T>(state: PoolState<T>, input: CheckedIn<T>): boolean => {
  const prepared = prepareForIdle(state, input);
  if (prepared === undefined) {
    return false;
  }
  const { urlState, now } = prepared;
  urlState.active -= 1;
  addEntry(state, {
    key: input.key,
    url: input.url,
    value: input.value,
    idleSince: now,
    urlState,
  });
  schedule(state);
  return true;
};

const removeEntry = <T>(state: PoolState<T>, key: string, value: T): void => {
  const entries = state.byKey.get(key);
  const entry = entries?.find(held => held.value === value);
  if (entry !== undefined) {
    dropEntry(state, entry, false);
    schedule(state);
  }
};

const invalidateUrlEntries = <T>(state: PoolState<T>, url: string): void => {
  const urlState = state.urls.get(url);
  if (urlState !== undefined) {
    urlState.revision += 1;
  }
  for (const entry of state.idle.keys()) {
    if (entry.url === url) {
      dropEntry(state, entry, true);
    }
  }
  schedule(state);
};

const clearEntries = <T>(state: PoolState<T>): void => {
  for (const urlState of state.urls.values()) {
    urlState.revision += 1;
  }
  for (const entry of state.idle.keys()) {
    dropEntry(state, entry, true);
  }
  schedule(state);
};

const createSessionPool = <T>(options: SessionPoolOptions<T>): SessionPool<T> => {
  const state: PoolState<T> = {
    options,
    idle: new Map(),
    byKey: new Map(),
    urls: new Map(),
    clock: options.now ?? Date.now,
    timer: undefined,
  };
  return {
    take: key => {
      sweep(state, state.clock());
      const taken = takeEntry(state, key);
      schedule(state);
      return taken;
    },
    checkout: url => {
      const existing = state.urls.get(url);
      if (existing !== undefined) {
        existing.active += 1;
        return existing.revision;
      }
      const created: UrlState = { url, revision: 0, active: 1, idle: 0 };
      state.urls.set(url, created);
      return created.revision;
    },
    put: input => putEntry(state, input),
    isCurrent: (url, revision) => state.urls.get(url)?.revision === revision,
    discard: url => {
      const urlState = state.urls.get(url);
      if (urlState === undefined) {
        return;
      }
      urlState.active -= 1;
      dropUrlState(state, urlState);
    },
    remove: (key, value) => {
      removeEntry(state, key, value);
    },
    invalidateUrl: url => {
      invalidateUrlEntries(state, url);
    },
    clear: () => {
      clearEntries(state);
    },
  };
};

export type { SessionPool, SessionPoolOptions } from './pool-types.js';
export { closeConnection } from './connection-close.js';
export { connectionKey } from './connection-key.js';
export { createSessionPool, idleSessionTtlMs, maxIdleSessions, maxIdleSessionsPerKey };
