// The single in-process operation key for agent-start intents, shared by the
// headless `StartAgent` action and the in-app new-session/continue creators.
// Kept in its own dependency-light module so the account boundary (imported at
// app startup) can rotate it without pulling the headless runtime's native
// graph — secure storage, the encrypted outbox, tRPC — into the React tree.

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { createHoistedOperationKey } from '@/lib/operation-key';

/**
 * In-process hoisted key, sharing the same state machine as
 * `useHoistedOperationKey`: one key per intent fingerprint, kept across a
 * retryable failure so a second action run in the same process replays the
 * same key, and rotated when the fingerprint changes. The persisted safe-retry
 * row is what carries the key across launches.
 */
const intentKey = createHoistedOperationKey();
let intentKeyEpoch = currentAuthEpoch();

/**
 * Drops a key minted under a prior auth epoch, so a key from one account can
 * never be reused after a sign-out or an account switch.
 */
function syncIntentKeyEpoch(): void {
  const epoch = currentAuthEpoch();
  if (epoch !== intentKeyEpoch) {
    intentKeyEpoch = epoch;
    intentKey.rotateKey();
  }
}

export function getKey(fingerprint: string): string {
  syncIntentKeyEpoch();
  return intentKey.getKey(fingerprint);
}

/** Ends the current intent, so the next submit mints a fresh key. */
export function rotateKey(): void {
  intentKeyEpoch = currentAuthEpoch();
  intentKey.rotateKey();
}
