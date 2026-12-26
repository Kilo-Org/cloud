// Route-scoped bridge for the current diff selection (path + side + line
// range + the actual selected line text). The diff side calls
// `setDiffSelection` when the user taps a line range; the comment composer
// route reads it via `getDiffSelection` on focus and the diff view clears it
// on blur so a stale selection never leaks into the next visit.
//
// The selection is stored in the route registry under the PR's route key, so
// a selection made in one PR can never be consumed by another PR's composer
// if both entries remain mounted in the navigation stack: `getDiffSelection`
// returns null unless the requested PR matches the stored selection.

import { type ReviewSide } from '@kilocode/app-shared/pr-review';
import { providerPrScopedKey } from '@kilocode/app-shared/provider-review';
import { prDiffSelectionSlot, prRouteKey, type RouteKey } from '../route-registry';
import { type ProviderPrRef } from '@/lib/pr-review/provider-pr-ref';

type DiffSelectionSide = ReviewSide;

export type PrIdentity = {
  owner: string;
  repo: string;
  number: number;
  /**
   * The provider ref (identity rule 17) this identity belongs to, when the
   * caller is on a provider surface. Present, the bridge key folds the
   * `providerPrRefKey` identity in — exactly like the viewed-files and draft
   * keys — so every slot key resolves under the full provider identity.
   * Absent, the key stays the legacy GitHub bytes.
   */
  ref?: ProviderPrRef;
};

export type DiffSelection = PrIdentity & {
  path: string;
  side: DiffSelectionSide;
  line: number;
  startLine?: number;
  /** Hunk identity for extending a selection range across taps. */
  hunkKey?: string;
  selectedText: string;
};

/**
 * The bridge slot key for one PR identity: the legacy bytes, plus
 * `@<providerPrRefKey>` for a non-GitHub ref, so every slot resolves under
 * the full provider identity (rule 17).
 */
export function prBridgeRouteKey(pr: PrIdentity): RouteKey {
  const legacy = prRouteKey(pr);
  return pr.ref ? providerPrScopedKey(pr.ref, legacy) : legacy;
}

export function setDiffSelection(next: DiffSelection) {
  prDiffSelectionSlot.set(prBridgeRouteKey(next), next);
}

export function getDiffSelection(pr: PrIdentity): DiffSelection | null {
  return prDiffSelectionSlot.get(prBridgeRouteKey(pr)) ?? null;
}

/**
 * Drops the selection stored for one PR. Scoped, not global: two PR entries
 * can sit on the navigation stack at once, and clearing the one on top must
 * not discard the selection the entry underneath is still holding.
 */
export function clearDiffSelection(pr: PrIdentity) {
  prDiffSelectionSlot.clear(prBridgeRouteKey(pr));
}

/**
 * Observe changes to any diff selection slot. Consumers re-read their own
 * selection with `getDiffSelection`, so unrelated PR updates are harmless.
 */
export function subscribeDiffSelection(listener: () => void): () => void {
  return prDiffSelectionSlot.subscribe(listener);
}
