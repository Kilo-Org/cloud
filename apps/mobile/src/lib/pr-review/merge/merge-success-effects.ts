import { type ProviderPrRef } from '@/lib/pr-review/provider-pr-ref';

import { setMergePartialSuccess } from './merge-result-banner-store';
import { assertMergeResult, type MergePullRequestResult } from './merge-result-gate';

type MergeSuccessEffects = {
  /** Whether the sheet should celebrate (haptic + refetch + dismiss). */
  celebrate: boolean;
};

/**
 * Pure helper that wires the post-merge success side effects.
 *
 * - `clean` and `partial` both return `{ celebrate: true }`.
 * - `partial` also writes the persistent banner to `merge-result-banner-store`.
 * - `incomplete` throws `MergeNotCompletedError` and writes nothing.
 */
export function applyMergeSuccessEffects(
  result: MergePullRequestResult,
  ref: ProviderPrRef
): MergeSuccessEffects {
  const gate = assertMergeResult(result);
  if (gate.kind === 'partial') {
    setMergePartialSuccess(ref, { reason: gate.reason });
  }
  return { celebrate: true };
}
