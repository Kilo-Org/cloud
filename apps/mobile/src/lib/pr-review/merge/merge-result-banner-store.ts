// In-memory cross-route store for the post-merge "branch delete failed"
// partial-success banner. The merge sheet writes the reason here right
// before auto-dismissing; the PR review screen reads on focus and clears
// the entry so the banner does not reappear after the user navigates
// away and back.
//
// NOT persisted to AsyncStorage / SecureStore: the banner is ephemeral
// "you just did this thing and one part of it did not complete"
// feedback, not durable state. A cold reload can safely drop it.

import { type ProviderPrRef, providerPrRefKey } from '@/lib/pr-review/provider-pr-ref';

type PartialMergeSuccess = {
  /** Human-readable branch-delete failure reason from the server. */
  reason: string;
};

const store = new Map<string, PartialMergeSuccess>();

function key(ref: ProviderPrRef): string {
  return providerPrRefKey(ref);
}

export function setMergePartialSuccess(ref: ProviderPrRef, value: PartialMergeSuccess): void {
  store.set(key(ref), value);
}

export function consumeMergePartialSuccess(ref: ProviderPrRef): PartialMergeSuccess | null {
  const k = key(ref);
  const value = store.get(k) ?? null;
  // Consume-on-read: the screen MUST render exactly once and then clear
  // so the banner does not flash on every focus.
  if (value) {
    store.delete(k);
  }
  return value;
}

/** Drop every entry at the account boundary: a result belongs to the account that merged. */
export function clearAllMergePartialSuccess(): void {
  store.clear();
}
