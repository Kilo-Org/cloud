import { isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';

import { type SshHost } from '../hosts';
import { patchSession } from './session-store';
import { type SshHostKeyAwaiting, type SshPromptsAwaiting, type SshSessionPhase } from './types';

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
};

/** The sessions with a screen somewhere in the app, by the id that screen holds. */
export const live = new Map<string, LiveSession>();

/** Whether the session still has a screen: closing it forgets the entry. */
export function stillOpen(entry: LiveSession): boolean {
  return live.get(entry.id) === entry && !isSignOutActive() && isCurrentAuthEpoch(entry.authEpoch);
}

export function setPhase(entry: LiveSession, phase: SshSessionPhase): void {
  patchSession(entry.id, { phase });
}

export function clearTimer(entry: LiveSession): void {
  if (entry.timer !== null) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
}
