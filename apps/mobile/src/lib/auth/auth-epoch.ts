// The one auth epoch for the whole app. A bump invalidates every deferred
// write that captured an earlier epoch: the auth-context credential fence,
// the account-metadata persistence helper, and later cache/draft publication
// all skip work scheduled before a sign-out or sign-in.

let refreshSessionVersion = 0;
const listeners = new Set<() => void>();

export function currentAuthEpoch(): number {
  return refreshSessionVersion;
}

export function bumpAuthEpoch(): void {
  refreshSessionVersion += 1;
  for (const listener of listeners) {
    listener();
  }
}

/** Subscribe to auth-epoch bumps so caches can drop account material eagerly. */
export function subscribeAuthEpochChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isCurrentAuthEpoch(epoch: number): boolean {
  return epoch === refreshSessionVersion;
}
