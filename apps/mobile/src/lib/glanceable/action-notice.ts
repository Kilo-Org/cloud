import { type GlanceableAgentsSnapshot } from '@kilocode/app-shared/glanceable-agents-snapshot';

import { getWaitingAsk, type WaitingAsk } from './waiting-ask';

/**
 * Copy key (not text) for what the widget says while its in-place Approve runs
 * or after it failed. Resolved by the widget props builder, which owns the
 * translated copy.
 */
export type GlanceableActionFeedback = 'approving' | 'couldNotApprove' | null;

/**
 * The approve state both glanceable platforms draw: idle, an Approve tap in
 * flight ("Approving…"), or the retryable-failure notice the headless approve
 * task leaves for the next republish. A notice never outlives its ask — a
 * changed ask or a zero needs-input count clears it — so a failure message
 * cannot describe a new session.
 *
 * Shared by the iOS Live Activity sink, the Android ongoing notification, and
 * the Home widget feedback so the platforms cannot drift on retry cleanup,
 * ask-identity pruning, or zero-needs-input cleanup.
 */
type ActionNoticeState =
  | { kind: 'idle' }
  | { kind: 'approving'; askKey: string }
  | { kind: 'failed'; notice: string | null; askKey: string };

let state: ActionNoticeState = { kind: 'idle' };

/** The recorded ask identity the state describes; '' means no ask was known yet. */
function askKey(ask: WaitingAsk | null): string {
  return ask === null ? '' : `${ask.kiloSessionId}|${ask.status}|${ask.statusUpdatedAt ?? ''}`;
}

function currentAskKey(): string {
  return askKey(getWaitingAsk());
}

/**
 * Drop state whose recorded ask no longer matches the current one. State
 * recorded before any ask was known binds to the first ask that appears, so a
 * cold-launch widget failure is not cleared when the publisher records the ask
 * it belongs to; a later ask change still drops it.
 */
function settledState(): ActionNoticeState {
  if (state.kind === 'idle') {
    return state;
  }
  const current = currentAskKey();
  if (state.askKey === current) {
    return state;
  }
  if (state.askKey === '' && current !== '') {
    state =
      state.kind === 'approving'
        ? { kind: 'approving', askKey: current }
        : { kind: 'failed', notice: state.notice, askKey: current };
    return state;
  }
  state = { kind: 'idle' };
  return state;
}

/**
 * Set (or clear) the notice for the next republish. Records the ask it belongs
 * to, so the prune rule can tell a stale notice from a current one.
 */
export function setGlanceableActionNotice(notice: string | null): void {
  if (notice === null) {
    if (state.kind === 'failed') {
      state = { kind: 'idle' };
    }
    return;
  }
  state = { kind: 'failed', notice, askKey: currentAskKey() };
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
    state = { kind: 'approving', askKey: currentAskKey() };
    return;
  }
  if (state.kind === 'approving') {
    state = { kind: 'idle' };
  }
}

export function isActionApproving(): boolean {
  return settledState().kind === 'approving';
}

/** The notice waiting to reach the next surface update, or null. */
export function getActionNotice(): string | null {
  const live = settledState();
  return live.kind === 'failed' ? live.notice : null;
}

/**
 * The widget-facing copy-key feedback derived from the same canonical state.
 * A widget-local failure carries no translated notice string, so only the
 * widget copies resolve `couldNotApprove` through their own translator.
 */
export function getGlanceableActionFeedback(): GlanceableActionFeedback {
  const live = settledState();
  if (live.kind === 'approving') {
    return 'approving';
  }
  return live.kind === 'failed' ? 'couldNotApprove' : null;
}

/**
 * Replace the widget-facing feedback wholesale: a null clears both approving
 * and failure state, while a copy key records the current ask identity.
 */
export function setGlanceableActionFeedback(feedback: GlanceableActionFeedback): void {
  if (feedback === null) {
    state = { kind: 'idle' };
    return;
  }
  if (feedback === 'approving') {
    state = { kind: 'approving', askKey: currentAskKey() };
    return;
  }
  state = { kind: 'failed', notice: null, askKey: currentAskKey() };
}

/** Clear both approving and failure state (terminal blanks and test resets). */
export function resetGlanceableActionState(): void {
  state = { kind: 'idle' };
}

/** Drop both states once nothing needs input; drop state whose ask changed. */
export function pruneActionNotice(snapshot: Pick<GlanceableAgentsSnapshot, 'needsInput'>): void {
  if (snapshot.needsInput === 0) {
    state = { kind: 'idle' };
    return;
  }
  settledState();
}

/** Test-only: drop the shared state between cases. */
export function _resetActionNoticeForTests(): void {
  state = { kind: 'idle' };
}
