const listeners = new Set<() => void>();

export function subscribeHomeWidgetRefreshRequest(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function requestHomeWidgetRefresh(): void {
  for (const listener of listeners) {
    listener();
  }
}
