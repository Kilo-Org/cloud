import { isNeedsInputAttentionKind } from '@kilocode/notifications';

/**
 * The one hydration phase the store publishes beside its entries.
 *
 * `loading` — module init until the KV read settles.
 * `ready` — the read completed: persisted entries applied, or genuinely empty.
 * `failed` — the KV is unavailable, the read rejected, or the blob does not
 * parse. Settled: never retried, so consumers must not wait on it; they fail
 * open instead.
 */
export type SessionAttentionHydration = 'loading' | 'ready' | 'failed';

export function sessionNeedsInput(status: string | null | undefined): boolean {
  return isNeedsInputAttentionKind(status);
}

/** What a needs-input surface does with its affordance for one row. */
export type NeedsInputVisibility = 'show' | 'hold' | 'hide';

/**
 * Decide one row's needs-input affordance from the server status, the store's
 * hydration phase, and whether this raise is acked.
 *
 * - `loading` — the ack store has not settled, so it answers "not acked" for
 *   every raise including one the person already dismissed: hold the
 *   affordance rather than draw a badge that would disappear a moment later.
 * - `failed` — the restored acks are unknowable, because the read failed and
 *   never retries. An ack this run recorded is a different matter: the entry
 *   map is authoritative for everything the process has learned, so a raise
 *   the person answered after the failed read stays hidden. With no ack, the
 *   badge derives from the server status alone — fail open, because a missing
 *   ack may add a badge the person dismissed but can never suppress a genuine
 *   raise.
 * - `ready` — hide only the raise the store knows was answered.
 *
 * `failed` therefore answers exactly as `ready` does; the phase stays distinct
 * because consumers must know the read settled (so they stop holding) and
 * because the failure itself is worth reporting.
 */
export function needsInputVisibility({
  status,
  hydration,
  isAcked,
}: {
  status: string | null | undefined;
  hydration: SessionAttentionHydration;
  isAcked: boolean;
}): NeedsInputVisibility {
  if (hydration === 'loading') {
    return 'hold';
  }
  if (!sessionNeedsInput(status)) {
    return 'hide';
  }
  return isAcked ? 'hide' : 'show';
}

/**
 * The visibility reader for a non-React caller that already holds the
 * hydration state (a widget, a notification planner, a background republish).
 * A component reads `needsInputVisibility` with `useSessionAttentionHydration`
 * so it re-renders when the phase settles.
 */
export function shouldShowNeedsInput(input: {
  status: string | null | undefined;
  hydration: SessionAttentionHydration;
  isAcked: boolean;
}): boolean {
  return needsInputVisibility(input) === 'show';
}
