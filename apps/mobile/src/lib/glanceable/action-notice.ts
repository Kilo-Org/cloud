import { type GlanceableAgentsSnapshot } from '@kilocode/app-shared/glanceable-agents-snapshot';

import { getWaitingAsk, type WaitingAsk } from './waiting-ask';

/**
 * The approve state both glanceable platforms draw: idle, an Approve tap in
 * flight ("Approving…"), or the retryable-failure notice the headless approve
 * task leaves for the next republish. A notice never outlives its ask — a
 * changed ask or a zero needs-input count clears it — so a failure message
 * cannot describe a new session.
 *
 * Shared by the iOS Live Activity sink and the Android ongoing notification so
 * the two platforms cannot drift on retry cleanup or zero-needs-input cleanup.
 */
type ActionNoticeState =
  | { kind: 'idle' }
  | { kind: 'approving' }
  | { kind: 'notice'; notice: string; askKey: string };

let state: ActionNoticeState = { kind: 'idle' };

/** The recorded ask identity the notice describes; '' means "no ask". */
function askKey(ask: WaitingAsk | null): string {
  return ask === null ? '' : `${ask.kiloSessionId}|${ask.status}`;
}

/**
 * Set (or clear) the notice for the next republish. Records the ask it belongs
 * to, so the prune rule can tell a stale notice from a current one.
 */
export function setGlanceableActionNotice(notice: string | null): void {
  if (notice === null) {
    if (state.kind === 'notice') {
      state = { kind: 'idle' };
    }
    return;
  }
  state = { kind: 'notice', notice, askKey: askKey(getWaitingAsk()) };
}

/**
 * Mark (or clear) the in-flight answer. A new answer supersedes the last
 * failure: the notice outranks "Approving…" on the card, so a retry would
 * otherwise keep showing the old failure line. Clearing the in-flight mark
 * preserves an active failure notice, because a `finally` cleanup after a
 * failed press runs after the notice is recorded.
 */
export function setGlanceableActionApproving(value: boolean): void {
  if (value) {
    state = { kind: 'approving' };
    return;
  }
  if (state.kind === 'approving') {
    state = { kind: 'idle' };
  }
}

export function isActionApproving(): boolean {
  return state.kind === 'approving';
}

/** The notice waiting to reach the next surface update, or null. */
export function getActionNotice(): string | null {
  return state.kind === 'notice' ? state.notice : null;
}

/** Drop both states once nothing needs input; drop a notice whose ask changed. */
export function pruneActionNotice(snapshot: Pick<GlanceableAgentsSnapshot, 'needsInput'>): void {
  if (snapshot.needsInput === 0) {
    state = { kind: 'idle' };
    return;
  }
  if (state.kind === 'notice' && askKey(getWaitingAsk()) !== state.askKey) {
    state = { kind: 'idle' };
  }
}

/** Test-only: drop the shared state between cases. */
export function _resetActionNoticeForTests(): void {
  state = { kind: 'idle' };
}
