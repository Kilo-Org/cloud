import type { CloudAgentCodeReview } from '@kilocode/db/schema';
import {
  getManualCodeReviewConfig,
  isLocalKiloManualCodeReview,
} from '@/lib/code-reviews/manual-config';

export type ManualThreadResolutionRefusal = 'manual_review' | 'manual_platform_unsupported';

/**
 * Why a manual review may not resolve fixed threads, or null when it may.
 *
 * A manual run may resolve threads only when it publishes to GitHub. A Kilo-only
 * run has no provider summary to correct, and GitLab keeps resolution for
 * automatic reviews only. Automatic reviews do not use this check; their
 * platform adapter decides.
 */
export function manualThreadResolutionRefusal(
  review: Pick<CloudAgentCodeReview, 'manual_config' | 'platform'>
): ManualThreadResolutionRefusal | null {
  const manualConfig = getManualCodeReviewConfig(review);
  if (manualConfig === null) return null;
  if (isLocalKiloManualCodeReview(manualConfig)) return 'manual_review';
  if (review.platform !== 'github') return 'manual_platform_unsupported';
  return null;
}
