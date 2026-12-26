import { useCallback, useSyncExternalStore } from 'react';

/**
 * Shared lifecycle for an in-memory, per-session boolean preference.
 *
 * Absence from the store means false. Each instance owns independent state and
 * listener sets, so separate features can reuse the exact same no-op elision,
 * per-session notification, and clear-on-sign-out semantics without sharing ids.
 */

export type SessionBooleanStore = {
  get(sessionId: string): boolean;
  set(sessionId: string, value: boolean): void;
  subscribe(sessionId: string, listener: () => void): () => void;
  clear(): void;
};

/** Create an isolated per-session boolean store. */
export function createSessionBooleanStore(): SessionBooleanStore {
  /** Session ids currently set to true. Absence means false. */
  const enabledBySession = new Map<string, true>();

  /** Per-session listener sets. A session gets an entry only while subscribed. */
  const listenersBySession = new Map<string, Set<() => void>>();

  function notifySession(sessionId: string): void {
    const listeners = listenersBySession.get(sessionId);
    if (listeners === undefined) {
      return;
    }
    for (const listener of listeners) {
      listener();
    }
  }

  function subscribe(sessionId: string, listener: () => void): () => void {
    let listeners = listenersBySession.get(sessionId);
    if (listeners === undefined) {
      listeners = new Set();
      listenersBySession.set(sessionId, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        listenersBySession.delete(sessionId);
      }
    };
  }

  function get(sessionId: string): boolean {
    return enabledBySession.has(sessionId);
  }

  function set(sessionId: string, value: boolean): void {
    if (enabledBySession.has(sessionId) === value) {
      return;
    }
    if (value) {
      enabledBySession.set(sessionId, true);
    } else {
      enabledBySession.delete(sessionId);
    }
    notifySession(sessionId);
  }

  function clear(): void {
    if (enabledBySession.size === 0) {
      return;
    }
    const sessionIds = [...enabledBySession.keys()];
    enabledBySession.clear();
    for (const sessionId of sessionIds) {
      notifySession(sessionId);
    }
  }

  return { get, set, subscribe, clear };
}

/** React binding for one session's value in the given store. */
export function useSessionBoolean(store: SessionBooleanStore, sessionId: string): boolean {
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(sessionId, listener),
    [store, sessionId]
  );
  const getSnapshot = useCallback(() => store.get(sessionId), [store, sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot);
}
