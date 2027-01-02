import { useCallback, useSyncExternalStore } from 'react';
import type { SandboxStatusSnapshot } from '@/routers/cloud-agent-next-schemas';

/**
 * The browser receives the sandbox status as a push on the shared user
 * WebSocket. This module is the one fan-out point between that socket and the
 * components that show it, so the indicator, the wakeup bar, the artifacts
 * panel and the terminal all read the same snapshot and no second connection
 * exists.
 *
 * A worktree shares one sandbox across its chats, so a frame is published under
 * the worktree scope and under the publishing chat's session. A consumer keys
 * by whichever it knows: the indicator's page scope is the worktree, while a
 * terminal tab or the wakeup bar may only know its chat.
 */

export type SandboxStatusDelivery = {
  /** When this store received the snapshot; a replay keeps its original time. */
  receivedAt: number;
  /** True when a subscriber mounted after the snapshot arrived. */
  replayed: boolean;
};

type SandboxStatusListener = {
  onSnapshot: (snapshot: SandboxStatusSnapshot, delivery: SandboxStatusDelivery) => void;
  onDisconnected: () => void;
};

const listenersByKey = new Map<string, Set<SandboxStatusListener>>();
const latestByKey = new Map<string, { snapshot: SandboxStatusSnapshot; receivedAt: number }>();
/** Listeners for `useSandboxStatus`; notified when a key's latest snapshot changes. */
const syncListenersByKey = new Map<string, Set<() => void>>();
/** A long-lived page visits many worktrees; bound idle replay without dropping subscribers. */
const LATEST_SNAPSHOT_LIMIT = 64;

function hasActiveSubscribers(scopeId: string): boolean {
  return (
    (syncListenersByKey.get(scopeId)?.size ?? 0) > 0 || (listenersByKey.get(scopeId)?.size ?? 0) > 0
  );
}

function rememberSnapshot(
  scopeId: string,
  snapshot: SandboxStatusSnapshot,
  receivedAt: number
): void {
  // Re-insert so the map stays in access order for the bound below.
  latestByKey.delete(scopeId);
  latestByKey.set(scopeId, { snapshot, receivedAt });
  while (latestByKey.size > LATEST_SNAPSHOT_LIMIT) {
    // Idle keys are evicted first: a mounted subscriber must keep its snapshot
    // (and its observedAt guard) even while unrelated keys keep arriving.
    let evicted: string | undefined;
    for (const key of latestByKey.keys()) {
      if (hasActiveSubscribers(key)) continue;
      evicted = key;
      break;
    }
    if (evicted === undefined) return;
    latestByKey.delete(evicted);
  }
}

function notifySyncListeners(scopeId: string): void {
  for (const listener of syncListenersByKey.get(scopeId) ?? []) listener();
}

function subscribeLatest(scopeId: string, listener: () => void): () => void {
  const listeners = syncListenersByKey.get(scopeId) ?? new Set();
  listeners.add(listener);
  syncListenersByKey.set(scopeId, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) syncListenersByKey.delete(scopeId);
  };
}

/** The last snapshot observed for a scope, or null when none has arrived. */
export function getLatestSandboxStatus(scopeId: string): SandboxStatusSnapshot | null {
  return latestByKey.get(scopeId)?.snapshot ?? null;
}

export function publishSandboxStatusPush(input: {
  /** The worktree id when known, else the publishing session id. */
  scopeId: string;
  sessionId: string;
  snapshot: SandboxStatusSnapshot;
}): void {
  const keys = new Set([input.scopeId, input.sessionId]);
  const receivedAt = Date.now();
  for (const key of keys) {
    // A delayed bootstrap read, or a sibling's older frame, must not replace a
    // newer observation of the same sandbox.
    const latest = latestByKey.get(key);
    if (latest !== undefined && input.snapshot.observedAt < latest.snapshot.observedAt) continue;
    rememberSnapshot(key, input.snapshot, receivedAt);
    for (const listener of listenersByKey.get(key) ?? [])
      listener.onSnapshot(input.snapshot, { receivedAt, replayed: false });
    notifySyncListeners(key);
  }
}

/** The user socket dropped: every subscriber loses live evidence until it returns. */
export function publishSandboxStatusDisconnected(): void {
  latestByKey.clear();
  for (const listeners of listenersByKey.values())
    for (const listener of listeners) listener.onDisconnected();
  for (const listeners of syncListenersByKey.values()) for (const listener of listeners) listener();
}

export function subscribeSandboxStatus(input: {
  /** The worktree scope when known, else the chat's cloud session id. */
  scopeId: string;
  onSnapshot: (snapshot: SandboxStatusSnapshot, delivery: SandboxStatusDelivery) => void;
  onDisconnected: () => void;
}): () => void {
  const listener: SandboxStatusListener = {
    onSnapshot: input.onSnapshot,
    onDisconnected: input.onDisconnected,
  };
  const listeners = listenersByKey.get(input.scopeId) ?? new Set();
  listeners.add(listener);
  listenersByKey.set(input.scopeId, listeners);
  // A component that mounts after a frame arrived still sees the current value,
  // but it carries the original receive time and is marked as a replay so it
  // cannot present itself as live evidence.
  const latest = latestByKey.get(input.scopeId);
  if (latest !== undefined)
    input.onSnapshot(latest.snapshot, { receivedAt: latest.receivedAt, replayed: true });
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) listenersByKey.delete(input.scopeId);
  };
}

/**
 * Subscribe a component to the latest sandbox snapshot for a scope. The value
 * is read synchronously on render, so switching scopes without unmounting
 * immediately yields the new scope's snapshot (or null) instead of leaking the
 * previous session's state.
 */
export function useSandboxStatus(scopeId: string | null | undefined): SandboxStatusSnapshot | null {
  const key = scopeId ?? null;
  const subscribe = useCallback(
    (listener: () => void) => (key === null ? () => undefined : subscribeLatest(key, listener)),
    [key]
  );
  const getSnapshot = useCallback(() => (key === null ? null : getLatestSandboxStatus(key)), [key]);
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}
