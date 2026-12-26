import { hostTarget } from '../host-target';
import { live, type LiveSession } from './live';
import { type SshCloseReason, type SshSession, type SshSessionPhase } from './types';

/**
 * UI-owned state for an open session. Everything a screen reads from the host
 * and connection (`hostId`, `label`, `target`, `nativeSessionId`, the attempt
 * counters, and the awaiting prompt/host-key payloads) is projected from the
 * live runtime entry so there is one source of truth for it. Only payloads the
 * live entry does not own are stored here.
 */
type StoredPhase =
  | Exclude<
      SshSessionPhase,
      { kind: 'awaiting-host-key' | 'awaiting-prompts' | 'connecting' | 'reconnecting' }
    >
  | { readonly kind: 'connecting' }
  | { readonly kind: 'reconnecting'; readonly reason: SshCloseReason }
  | { readonly kind: 'awaiting-host-key' }
  | { readonly kind: 'awaiting-prompts' };

type StoredSession = {
  readonly id: string;
  readonly startedAt: number;
  phase: StoredPhase;
  shellId: string | null;
  pendingCommand: string | null;
};

/** The UI-owned part of a session accepted by {@link writeSession}. */
export type SshSessionSeed = Pick<
  SshSession,
  'id' | 'startedAt' | 'phase' | 'shellId' | 'pendingCommand'
>;

/** Patchable UI-owned session fields. */
export type SshSessionPatch = Partial<Omit<SshSessionSeed, 'id'>>;

const sessions = new Map<string, StoredSession>();
const projections = new Map<string, SshSession>();
const listeners = new Set<() => void>();
let snapshot: readonly SshSession[] = [];
let rehydrated = false;

export function subscribeSessions(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Oldest first: the order the switcher lists them in. */
export function sessionList(): readonly SshSession[] {
  return snapshot;
}

/**
 * Whether this runtime has finished adopting what the native registry kept.
 *
 * The store starts empty in every runtime, so before this turns true a missing
 * session means "not read yet", not "ended": a screen restored onto a live
 * connection must not report its absence as a close.
 */
export function sessionsRehydrated(): boolean {
  return rehydrated;
}

/** Marks the adoption pass finished, so a screen may trust an absent session. */
export function markSessionsRehydrated(): void {
  if (rehydrated) {
    return;
  }
  rehydrated = true;
  publish(true);
}

export function sessionById(id: string): SshSession | null {
  return projections.get(id) ?? null;
}

export function writeSession(session: SshSessionSeed | SshSession): void {
  sessions.set(session.id, {
    id: session.id,
    startedAt: session.startedAt,
    phase: toStoredPhase(session.phase),
    shellId: session.shellId,
    pendingCommand: session.pendingCommand,
  });
  publish();
}

export function patchSession(id: string, patch: SshSessionPatch): void {
  const current = sessions.get(id);
  if (!current) {
    return;
  }
  const next: StoredSession = {
    ...current,
    ...patch,
    phase: patch.phase === undefined ? current.phase : toStoredPhase(patch.phase),
  };
  if (sameStoredSession(current, next)) {
    return;
  }
  sessions.set(id, next);
  publish();
}

export function dropSession(id: string): void {
  if (sessions.delete(id)) {
    publish();
  }
}

/** Republish a session after its live runtime state changed. */
export function refreshSession(_id: string): void {
  publish();
}

/** Update a session's phase while keeping its payload on the live entry. */
export function setPhase(entry: LiveSession, phase: SshSessionPhase): void {
  patchSession(entry.id, { phase });
  refreshSession(entry.id);
}

/**
 * Drops every session row and resets the rehydration latch so a subsequent
 * signed-in runtime re-evaluates the native registry under its own account.
 */
export function clearSessions(): void {
  if (sessions.size === 0 && !rehydrated) {
    return;
  }
  sessions.clear();
  rehydrated = false;
  publish(true);
}

function toStoredPhase(phase: SshSessionPhase): StoredPhase {
  switch (phase.kind) {
    case 'awaiting-host-key':
    case 'awaiting-prompts':
    case 'connecting': {
      return { kind: phase.kind };
    }
    case 'reconnecting': {
      return { kind: 'reconnecting', reason: phase.reason };
    }
    case 'awaiting-password':
    case 'awaiting-passphrase':
    case 'connected':
    case 'closed': {
      return phase;
    }
    default: {
      return phase;
    }
  }
}

function sameStoredSession(a: StoredSession, b: StoredSession): boolean {
  return (
    a.startedAt === b.startedAt &&
    a.shellId === b.shellId &&
    a.pendingCommand === b.pendingCommand &&
    sameStoredPhase(a.phase, b.phase)
  );
}

function sameStoredPhase(a: StoredPhase, b: StoredPhase): boolean {
  switch (a.kind) {
    case 'awaiting-host-key':
    case 'awaiting-prompts': {
      return b.kind === a.kind;
    }
    case 'connecting': {
      return b.kind === 'connecting';
    }
    case 'reconnecting': {
      return b.kind === 'reconnecting' && a.reason === b.reason;
    }
    case 'awaiting-password': {
      return b.kind === 'awaiting-password' && a.failed === b.failed && a.label === b.label;
    }
    case 'awaiting-passphrase': {
      return b.kind === 'awaiting-passphrase' && a.failed === b.failed;
    }
    case 'closed': {
      return b.kind === 'closed' && a.reason === b.reason && a.retryable === b.retryable;
    }
    case 'connected': {
      return b.kind === 'connected';
    }
    default: {
      return false;
    }
  }
}

function project(entry: LiveSession, stored: StoredSession): SshSession {
  const phase = projectPhase(entry, stored.phase);
  return {
    id: stored.id,
    hostId: entry.host.id,
    label: entry.host.label,
    target: hostTarget(entry.host),
    startedAt: stored.startedAt,
    phase,
    shellId: stored.shellId,
    nativeSessionId: entry.nativeSessionId,
    pendingCommand: stored.pendingCommand,
  };
}

function projectPhase(entry: LiveSession, phase: StoredPhase): SshSessionPhase {
  switch (phase.kind) {
    case 'connecting': {
      return { kind: 'connecting', attempt: entry.attempt };
    }
    case 'reconnecting': {
      return { kind: 'reconnecting', attempt: entry.attempt + 1, reason: phase.reason };
    }
    case 'awaiting-host-key': {
      return entry.hostKey === null
        ? { kind: 'connecting', attempt: entry.attempt }
        : { kind: 'awaiting-host-key', hostKey: entry.hostKey };
    }
    case 'awaiting-prompts': {
      return entry.prompts === null
        ? { kind: 'connecting', attempt: entry.attempt }
        : { kind: 'awaiting-prompts', prompts: entry.prompts };
    }
    case 'awaiting-password':
    case 'awaiting-passphrase':
    case 'connected':
    case 'closed': {
      return phase;
    }
    default: {
      return phase;
    }
  }
}

function samePhase(a: SshSessionPhase, b: SshSessionPhase): boolean {
  switch (a.kind) {
    case 'awaiting-host-key': {
      return b.kind === 'awaiting-host-key' && a.hostKey === b.hostKey;
    }
    case 'awaiting-prompts': {
      return b.kind === 'awaiting-prompts' && a.prompts === b.prompts;
    }
    case 'connecting': {
      return b.kind === 'connecting' && a.attempt === b.attempt;
    }
    case 'reconnecting': {
      return b.kind === 'reconnecting' && a.attempt === b.attempt && a.reason === b.reason;
    }
    case 'awaiting-password': {
      return b.kind === 'awaiting-password' && a.failed === b.failed && a.label === b.label;
    }
    case 'awaiting-passphrase': {
      return b.kind === 'awaiting-passphrase' && a.failed === b.failed;
    }
    case 'closed': {
      return b.kind === 'closed' && a.reason === b.reason && a.retryable === b.retryable;
    }
    case 'connected': {
      return b.kind === 'connected';
    }
    default: {
      return false;
    }
  }
}

function sameSession(a: SshSession, b: SshSession): boolean {
  return (
    a.id === b.id &&
    a.hostId === b.hostId &&
    a.label === b.label &&
    a.target === b.target &&
    a.startedAt === b.startedAt &&
    samePhase(a.phase, b.phase) &&
    a.shellId === b.shellId &&
    a.nativeSessionId === b.nativeSessionId &&
    a.pendingCommand === b.pendingCommand
  );
}

function publish(forceNotify = false): void {
  const nextProjections = new Map<string, SshSession>();
  const nextList: SshSession[] = [];
  let changed = false;

  for (const [id, stored] of sessions) {
    const entry = live.get(id);
    if (entry !== undefined) {
      const previous = projections.get(id);
      const candidate = project(entry, stored);
      if (previous !== undefined && sameSession(previous, candidate)) {
        nextProjections.set(id, previous);
        nextList.push(previous);
      } else {
        nextProjections.set(id, candidate);
        nextList.push(candidate);
        changed = true;
      }
    }
  }

  if (!changed) {
    if (nextList.length !== snapshot.length) {
      changed = true;
    } else {
      for (let index = 0; index < nextList.length; index += 1) {
        if (nextList[index] !== snapshot[index]) {
          changed = true;
          break;
        }
      }
    }
  }

  if (changed) {
    for (const [id, projected] of nextProjections) {
      if (projections.get(id) !== projected) {
        projections.set(id, projected);
      }
    }
    for (const id of projections.keys()) {
      if (!nextProjections.has(id)) {
        projections.delete(id);
      }
    }
    snapshot = nextList;
  }
  if (changed || forceNotify) {
    for (const listener of listeners) {
      listener();
    }
  }
}
