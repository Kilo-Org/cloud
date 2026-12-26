import type { OlderMessagesError } from './types';

/**
 * Decide whether `onStartReached` should trigger an older-page load.
 *
 * The guard is intentionally conservative: it blocks the call when there is no
 * older cursor, when a page is already loading, when the component's local
 * in-flight latch is still set, or when the most recent failure is a
 * non-retryable terminal state. Retryable failures are allowed to re-fire so
 * the gesture can retry without requiring an explicit tap on the Retry CTA.
 */
export function shouldTriggerOlderMessagesLoad({
  hasOlderMessages,
  isLoadingOlderMessages,
  isInFlight,
  olderMessagesError,
}: {
  hasOlderMessages: boolean;
  isLoadingOlderMessages: boolean;
  isInFlight: boolean;
  olderMessagesError: OlderMessagesError | null;
}): boolean {
  if (!hasOlderMessages) {
    return false;
  }
  if (isLoadingOlderMessages) {
    return false;
  }
  if (isInFlight) {
    return false;
  }
  if (olderMessagesError && olderMessagesError.kind !== 'retryable') {
    return false;
  }
  return true;
}

export type OlderMessagesHeaderState =
  | { kind: 'hidden' }
  | { kind: 'retryable' }
  | { kind: 'invalid_data' }
  | { kind: 'too_large' }
  | { kind: 'omitted'; count: number };

export type OlderMessagesHeaderStateInputs = {
  isLoadingOlderMessages: boolean;
  olderMessagesError: OlderMessagesError | null;
  olderMessagesOmittedItemCount: number;
};

/**
 * Select the pagination header state shared by web and mobile.
 *
 * Priority:
 *   1. The most recent typed failure wins so the user can always act on it
 *      (or, for non-retryable terminals, sees a stable final message).
 *   2. An existing omitted banner stays visible through a subsequent load so
 *      the header height does not collapse and reappear.
 *   3. Otherwise the header is hidden. A fresh load with no omitted items
 *      produces no transient placeholder state.
 */
export function selectOlderMessagesHeaderState({
  olderMessagesError,
  olderMessagesOmittedItemCount,
}: OlderMessagesHeaderStateInputs): OlderMessagesHeaderState {
  if (olderMessagesError) {
    if (olderMessagesError.kind === 'retryable') {
      return { kind: 'retryable' };
    }
    if (olderMessagesError.kind === 'invalid_data') {
      return { kind: 'invalid_data' };
    }
    return { kind: 'too_large' };
  }
  if (olderMessagesOmittedItemCount > 0) {
    return { kind: 'omitted', count: olderMessagesOmittedItemCount };
  }
  return { kind: 'hidden' };
}

/**
 * Whether assistive technology should hear that earlier messages arrived.
 *
 * Announces only on a real prepend after the list has already painted: count
 * grows while the newest item identity stays stable. Skips initial load,
 * appends (newest key changes), and empty prepends (count unchanged).
 */
export function shouldAnnounceOlderMessagesArrival({
  wasInitialized,
  previousCount,
  nextCount,
  previousNewestKey,
  nextNewestKey,
}: {
  wasInitialized: boolean;
  previousCount: number;
  nextCount: number;
  previousNewestKey: string | null;
  nextNewestKey: string | null;
}): boolean {
  if (!wasInitialized) {
    return false;
  }
  if (nextCount <= previousCount) {
    return false;
  }
  if (previousNewestKey == null || nextNewestKey == null) {
    return false;
  }
  return previousNewestKey === nextNewestKey;
}
