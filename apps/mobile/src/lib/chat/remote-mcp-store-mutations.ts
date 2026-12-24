/**
 * The listeners told when the stored server list is asked to change, before
 * its disk write lands. Kept apart from the store so a coalesced write cannot
 * hide an intermediate state from reconciliation.
 */
const mutationListeners = new Set<() => void>();

/** Tells every listener that the requested list has moved on. */
export function notifyRemoteMcpServerMutation(): void {
  for (const listener of mutationListeners) {
    listener();
  }
}

/** Watches each requested change synchronously, before its disk write lands. */
export function subscribeRemoteMcpServerMutations(listener: () => void): () => void {
  mutationListeners.add(listener);
  return () => {
    mutationListeners.delete(listener);
  };
}
