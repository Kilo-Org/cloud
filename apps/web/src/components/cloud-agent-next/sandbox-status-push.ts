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

type SandboxStatusListener = {
  onSnapshot: (snapshot: SandboxStatusSnapshot) => void;
  onDisconnected: () => void;
};

const listenersByKey = new Map<string, Set<SandboxStatusListener>>();
const latestByKey = new Map<string, SandboxStatusSnapshot>();

export function publishSandboxStatusPush(input: {
  /** The worktree id when known, else the publishing session id. */
  scopeId: string;
  sessionId: string;
  snapshot: SandboxStatusSnapshot;
}): void {
  const keys = new Set([input.scopeId, input.sessionId]);
  for (const key of keys) {
    // A delayed bootstrap read, or a sibling's older frame, must not replace a
    // newer observation of the same sandbox.
    const latest = latestByKey.get(key);
    if (latest !== undefined && input.snapshot.observedAt < latest.observedAt) continue;
    latestByKey.set(key, input.snapshot);
    for (const listener of listenersByKey.get(key) ?? []) listener.onSnapshot(input.snapshot);
  }
}

/** The user socket dropped: every subscriber loses live evidence until it returns. */
export function publishSandboxStatusDisconnected(): void {
  for (const listeners of listenersByKey.values())
    for (const listener of listeners) listener.onDisconnected();
}

export function subscribeSandboxStatus(input: {
  /** The worktree scope when known, else the chat's cloud session id. */
  scopeId: string;
  onSnapshot: (snapshot: SandboxStatusSnapshot) => void;
  onDisconnected: () => void;
}): () => void {
  const listener: SandboxStatusListener = {
    onSnapshot: input.onSnapshot,
    onDisconnected: input.onDisconnected,
  };
  const listeners = listenersByKey.get(input.scopeId) ?? new Set();
  listeners.add(listener);
  listenersByKey.set(input.scopeId, listeners);
  // A component that mounts after a frame arrived still sees the current value;
  // the push that follows a reconnect replaces it.
  const latest = latestByKey.get(input.scopeId);
  if (latest !== undefined) input.onSnapshot(latest);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) listenersByKey.delete(input.scopeId);
  };
}
