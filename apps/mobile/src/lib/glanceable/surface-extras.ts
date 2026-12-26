import {
  getGlanceableActionFeedback,
  type GlanceableActionFeedback,
  resetGlanceableActionState,
  setGlanceableActionFeedback,
} from './action-notice';

export type { GlanceableActionFeedback };

/**
 * Per-surface values the versioned glanceable snapshot must never carry.
 *
 * The snapshot contract is privacy-minimal — it forbids a session title
 * (`packages/app-shared/src/glanceable-agents-snapshot.ts`, asserted in its
 * test) — so the newest session's title lives beside the snapshot instead of
 * inside it. A module-level value rather than a new `GlanceableSink` argument,
 * so the sink interface stays unchanged and every platform surface reads the
 * same value.
 *
 * Action progress and failure live in `action-notice.ts`, the one canonical
 * ask-scoped store; this module only exposes the existing `actionFeedback`
 * API by delegating to it.
 *
 * The widget redraws (a placed-widget task) and the publisher both run in this
 * process, so the value set on the last tray update is the one the next
 * headless render reads. It is never persisted: a fresh process renders the
 * snapshot's counts without the title until the next tray update.
 */

export type GlanceableSurfaceExtras = {
  /** Newest active session's title, or null when the tray holds no session. */
  newestSessionTitle: string | null;
  /** Widget action progress/failure, or null when no action is in flight. */
  actionFeedback: GlanceableActionFeedback;
};

let newestSessionTitle: string | null = null;

/**
 * Replace the extras. Action feedback delegates to the canonical store; when
 * the requested feedback matches the current value it is left untouched so a
 * spread update of the title cannot discard a translated failure notice.
 */
export function setSurfaceExtras(next: GlanceableSurfaceExtras): void {
  newestSessionTitle = next.newestSessionTitle;
  if (next.actionFeedback !== getGlanceableActionFeedback()) {
    setGlanceableActionFeedback(next.actionFeedback);
  }
}

/** Drop the extras with the scope they name: a terminal blank calls this. */
export function resetSurfaceExtras(): void {
  newestSessionTitle = null;
  resetGlanceableActionState();
}

export function getSurfaceExtras(): GlanceableSurfaceExtras {
  return {
    newestSessionTitle,
    actionFeedback: getGlanceableActionFeedback(),
  };
}
