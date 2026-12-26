import { type GlanceableStatusKind } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { useSyncExternalStore } from 'react';

/**
 * The session a long-press preview is showing. The target carries everything
 * the overlay and its action panel render, so the owning list row does not
 * have to stay in the render path while the preview is open.
 */
export type SessionPreviewTarget = {
  sessionId: string;
  /** The row's display title, already localized. */
  title: string;
  /** The row's `renameInitialValue`, seeded into the rename prompt. */
  initialRenameValue: string;
  /** Tray row / activeSessionIds member. */
  live: boolean;
  statusKind: GlanceableStatusKind | null;
  needsInput: boolean;
  /**
   * The row's own status at open time, so a preview that outlives the row can
   * settle its state label once the ack store hydrates. Absent on a target that
   * has no server status, which keeps `needsInput` as the answer.
   */
  status?: string | null;
  /**
   * The row's own raise time, so a preview that outlives the row reads the same
   * raise identity its row used (`statusUpdatedAt ?? status`). Absent on a
   * target that carries no status time, and on one that carries no status.
   */
  statusUpdatedAt?: string | null;
  totalCostMicrodollars: number | null;
  /** Absent → no Copy session ID item. */
  onCopySessionId?: () => void;
  /** Absent → no View PR item. Only a session with an associated PR passes this. */
  onViewPr?: () => void;
  /** Absent → no Rename item. */
  onRename?: (newTitle: string) => void;
  /** Opens the session — the row's own navigation, reused by the Open menu item. */
  onOpen: () => void;
  /** Absent → no Delete item. */
  onDelete?: () => void;
  /** Absent → no Exit item. */
  onExit?: () => void;
  /**
   * Returns accessibility focus to the row that opened the preview. Invoked
   * after the overlay has unmounted; absent when there is no row to return to.
   */
  restoreFocus?: () => void;
};

/**
 * Controls when the preview overlay is mounted and when it is visible. Keeping
 * the target after close lets `visible` transition true → false so the exit
 * animation runs before the target is released.
 */
export type SessionPreviewState = {
  target: SessionPreviewTarget | null;
  visible: boolean;
};

export const CLOSED_SESSION_PREVIEW: SessionPreviewState = { target: null, visible: false };

export function openSessionPreview(
  _current: SessionPreviewState,
  next: SessionPreviewTarget
): SessionPreviewState {
  return { target: next, visible: true };
}

/** Keeps the target mounted with `visible: false` so the close animation runs. */
export function closeSessionPreview(current: SessionPreviewState): SessionPreviewState {
  if (!current.visible) {
    return current;
  }
  return { target: current.target, visible: false };
}

/**
 * Release the target after the dismiss animation finishes. Callers schedule
 * this from the close callback. A visible preview is never released: if a
 * reopen landed before the scheduled release runs, the reopen wins and the
 * release is a no-op. The state object is returned unchanged in that case, so
 * `useSyncExternalStore` sees no change.
 */
export function releaseSessionPreview(current: SessionPreviewState): SessionPreviewState {
  if (!current.target || current.visible) {
    return current;
  }
  return { target: null, visible: false };
}

// The module-level store. The state object is replaced only when a transition
// actually changes it, so `getSessionPreviewSnapshot` keeps a stable identity
// while nothing changes — the `useSyncExternalStore` identity contract.
let state: SessionPreviewState = CLOSED_SESSION_PREVIEW;
let openEpoch = 0;
const listeners = new Set<() => void>();

/** `useSyncExternalStore` getSnapshot. Stable while the state is unchanged. */
export function getSessionPreviewSnapshot(): SessionPreviewState {
  return state;
}

/** `useSyncExternalStore` subscribe. */
export function subscribeSessionPreview(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function setSessionPreviewState(next: SessionPreviewState): void {
  if (next === state) {
    return;
  }
  state = next;
  for (const listener of listeners) {
    listener();
  }
}

export function openSessionPreviewStore(next: SessionPreviewTarget): void {
  openEpoch += 1;
  setSessionPreviewState(openSessionPreview(state, next));
}

/**
 * Monotonic count of preview opens. A deferred focus restore reads it before
 * releasing and again when its task runs, so a reopen that lands first wins.
 */
export function getSessionPreviewOpenEpoch(): number {
  return openEpoch;
}

export function closeSessionPreviewStore(): void {
  setSessionPreviewState(closeSessionPreview(state));
}

export function releaseSessionPreviewStore(): void {
  setSessionPreviewState(releaseSessionPreview(state));
}

/** Drops the preview at the account boundary: its target is the leaving account's session. */
export function clearSessionPreviewStore(): void {
  // Fence any deferred focus restore scheduled before the boundary: its row
  // belongs to the leaving account, so it must not run under the next one.
  openEpoch += 1;
  setSessionPreviewState(CLOSED_SESSION_PREVIEW);
}

export function useSessionPreview(): SessionPreviewState {
  return useSyncExternalStore(subscribeSessionPreview, getSessionPreviewSnapshot);
}
