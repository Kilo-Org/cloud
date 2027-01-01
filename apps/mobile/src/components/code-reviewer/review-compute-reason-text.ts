import { type TFunction } from 'i18next';

import { type ReviewComputeUnavailableReason } from '@/lib/code-reviewer-compute';

import { type ReviewComputeFallbackReason } from './code-review-compute-notice-helpers';

type ReviewComputeReason = ReviewComputeUnavailableReason | ReviewComputeFallbackReason;

/** The reader-facing copy for any reason the review compute section or notice can show. */
export function formatReviewComputeUnavailableReason(
  reason: ReviewComputeReason,
  t: TFunction
): string {
  switch (reason.kind) {
    case 'offer': {
      return reason.message;
    }
    case 'kilo-hosted': {
      return t('codeReviewer.compute.reason.kiloHosted');
    }
    case 'unsupported-provider': {
      return t('codeReviewer.compute.reason.unsupportedProvider');
    }
    case 'disabled':
    case 'selection-disabled': {
      return t('codeReviewer.compute.reason.disabled');
    }
    case 'not-offered': {
      return t('codeReviewer.compute.reason.notOffered');
    }
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}
