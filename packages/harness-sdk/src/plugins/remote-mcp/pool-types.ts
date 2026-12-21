interface SessionIdentity {
  readonly key: string;
  readonly url: string;
}

interface CheckedIn<T> extends SessionIdentity {
  readonly value: T;
  readonly revision: number;
}

interface SessionPoolOptions<T> {
  readonly maxSize: number;
  readonly maxIdlePerKey: number;
  readonly idleTtlMs: number;
  readonly now?: () => number;
  readonly dispose: (value: T) => void;
}

interface Taken<T> {
  readonly value: T;
  readonly revision: number;
}

interface SessionPool<T> {
  /** Removes and returns the newest unexpired idle session for a key. */
  take(key: string): Taken<T> | undefined;
  /** Registers a fresh connection checked out for one URL and returns its revision. */
  checkout(url: string): number;
  /** Returns a healthy session to the idle set when its revision is still current. */
  put(input: CheckedIn<T>): boolean;
  /** Whether a checked-out revision is still current for its URL. */
  isCurrent(url: string, revision: number): boolean;
  /** Releases a checked-out session that is not returned to the idle set. */
  discard(url: string): void;
  /** Drops one already-closed session if it is still idle. */
  remove(key: string, value: T): void;
  /** Drops and closes every idle session for one server URL. */
  invalidateUrl(url: string): void;
  /** Drops and closes every idle session and invalidates every checked-out one. */
  clear(): void;
}

interface UrlState {
  readonly url: string;
  revision: number;
  active: number;
  idle: number;
}

interface Entry<T> {
  readonly key: string;
  readonly url: string;
  readonly value: T;
  readonly idleSince: number;
  readonly urlState: UrlState;
}

interface PoolState<T> {
  readonly options: SessionPoolOptions<T>;
  readonly idle: Map<Entry<T>, true>;
  readonly byKey: Map<string, Entry<T>[]>;
  readonly urls: Map<string, UrlState>;
  readonly clock: () => number;
  timer: unknown;
}

export type {
  CheckedIn,
  Entry,
  PoolState,
  SessionIdentity,
  SessionPool,
  SessionPoolOptions,
  Taken,
  UrlState,
};
