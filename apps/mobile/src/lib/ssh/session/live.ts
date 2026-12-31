import { isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';

import { type SshHost } from '../hosts';
import { type SshHostKeyAwaiting, type SshPromptsAwaiting } from './types';

/**
 * What the manager holds for a session beyond what the screen renders: the
 * native ids, the inputs a sheet is waiting on, and the retry timer.
 */
export type LiveSession = {
  readonly id: string;
  /** The auth epoch active when this session was opened or adopted. */
  readonly authEpoch: number;
  host: SshHost;
  nativeSessionId: string | null;
  /** The attempt in flight or last finished; the next one is one higher. */
  attempt: number;
  /** The attempt in flight retries a dropped connection, not a session start. */
  reconnecting: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  hostKey: SshHostKeyAwaiting | null;
  prompts: SshPromptsAwaiting | null;
  /** Passwords typed for this session, by the host that needed each one. */
  passwords: Map<string, string>;
  /** The host whose password the sheet is asking for. */
  authHostId: string | null;
  /** The sessions this one reaches its target through, outermost first. */
  jumpSessionIds: string[];
  /** Typed once for this session when the key needs one. */
  passphrase: string | null;
  connecting: boolean;
  attemptAbort: AbortController | null;
  connectAttemptId: string | null;
  /** The client-verified `user@host:port` of the hop whose connection is opening. */
  connectAttemptTarget?: string | null;
};

type LiveSessionInit = Pick<LiveSession, 'id' | 'authEpoch' | 'host'> &
  Partial<Omit<LiveSession, 'id' | 'authEpoch' | 'host'>>;

/** Builds a live entry with idle runtime state for every field not supplied. */
export function createLiveSession(init: LiveSessionInit): LiveSession {
  return {
    nativeSessionId: null,
    attempt: 0,
    reconnecting: false,
    timer: null,
    hostKey: null,
    prompts: null,
    passwords: new Map(),
    authHostId: null,
    jumpSessionIds: [],
    passphrase: null,
    connecting: false,
    attemptAbort: null,
    connectAttemptId: null,
    ...init,
  };
}

/** The sessions with a screen somewhere in the app, by the id that screen holds. */
export const live = new Map<string, LiveSession>();

type OpeningNativeSession = Readonly<{
  readonly appSessionId: string;
  readonly authEpoch: number;
}>;

/** Native ids connected by in-flight `openChain` hops before assignment to an entry. */
export const openingNativeSessionIds = new Map<string, OpeningNativeSession>();

/**
 * Whether the session still belongs to the active auth epoch and has a screen.
 * Deliberately does not check `isSignOutActive()` so disconnect/close events
 * remain handled if a sign-out rolls back before bumping the auth epoch.
 */
export function stillOpen(entry: LiveSession): boolean {
  return live.get(entry.id) === entry && isCurrentAuthEpoch(entry.authEpoch);
}

/** Whether active work (connecting, prompting, opening) may proceed for this session. */
export function canProceedWithSessionWork(entry: LiveSession): boolean {
  return stillOpen(entry) && !isSignOutActive();
}

export function clearTimer(entry: LiveSession): void {
  if (entry.timer !== null) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
}

/** Clears the typed credentials and pending authentication input of a session. */
export function clearCredentials(entry: LiveSession): void {
  entry.passwords.clear();
  entry.passphrase = null;
  entry.authHostId = null;
}

/** Clears the timer, in-flight work, and pending request state of one attempt. */
export function clearAttemptRuntime(entry: LiveSession): void {
  clearTimer(entry);
  entry.attemptAbort?.abort();
  entry.attemptAbort = null;
  entry.hostKey = null;
  entry.prompts = null;
  entry.connectAttemptId = null;
  entry.connectAttemptTarget = null;
}

/** Clears all ephemeral runtime state of a live session entry. */
export function clearLiveSessionRuntime(entry: LiveSession): void {
  clearAttemptRuntime(entry);
  clearCredentials(entry);
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];
  entry.connecting = false;
}
