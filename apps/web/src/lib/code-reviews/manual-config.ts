import {
  MANUAL_CODE_REVIEW_OUTPUT_MODE_KILO,
  MANUAL_CODE_REVIEW_OUTPUT_MODE_PROVIDER,
  ManualCodeReviewConfigSchema,
  type ManualCodeReviewConfig,
  type ManualCodeReviewOutputMode,
} from '@kilocode/db/schema-types';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

export type ReviewWithManualConfig = {
  manual_config: unknown;
  /** Present on real review rows; callers that wrap partial shapes may omit it. */
  id?: string;
};

export function parseManualCodeReviewConfig(value: unknown): ManualCodeReviewConfig | null {
  if (value === null || value === undefined) return null;
  return ManualCodeReviewConfigSchema.parse(value);
}

export function getManualCodeReviewConfig(
  review: ReviewWithManualConfig
): ManualCodeReviewConfig | null {
  return parseManualCodeReviewConfig(review.manual_config);
}

/**
 * Detail-read tolerance: legacy rows can carry a `manual_config` that fails the
 * strict schema, and the review detail screen must open for them. A parse
 * failure here is logged and read as "no manual config", matching how the
 * screen already treats a review whose config is absent. Read paths that drive
 * publish or dispatch decisions keep the strict `getManualCodeReviewConfig` —
 * a silent reclassification there can disable Code Reviewer at the owner level
 * or dispatch with different config.
 */
export function getManualCodeReviewConfigForDetail(
  review: ReviewWithManualConfig
): ManualCodeReviewConfig | null {
  try {
    return parseManualCodeReviewConfig(review.manual_config);
  } catch (error) {
    warnExceptInTest('[codeReviews.get] Stored manual_config failed the strict schema', {
      reviewId: review.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** An absent manual config keeps the provider-publishing default. */
export function resolveManualCodeReviewOutputMode(
  manualConfig: ManualCodeReviewConfig | null
): ManualCodeReviewOutputMode {
  return manualConfig?.outputMode ?? MANUAL_CODE_REVIEW_OUTPUT_MODE_PROVIDER;
}

export function isProviderPublishingOutputMode(outputMode: ManualCodeReviewOutputMode): boolean {
  return outputMode === MANUAL_CODE_REVIEW_OUTPUT_MODE_PROVIDER;
}

export function isLocalKiloOutputMode(outputMode: ManualCodeReviewOutputMode): boolean {
  return outputMode === MANUAL_CODE_REVIEW_OUTPUT_MODE_KILO;
}

export function shouldPublishManualCodeReviewToProvider(
  manualConfig: ManualCodeReviewConfig | null
): boolean {
  return isProviderPublishingOutputMode(resolveManualCodeReviewOutputMode(manualConfig));
}

export function isLocalKiloManualCodeReview(manualConfig: ManualCodeReviewConfig | null): boolean {
  return isLocalKiloOutputMode(resolveManualCodeReviewOutputMode(manualConfig));
}

export function isLocalKiloCodeReview(review: ReviewWithManualConfig): boolean {
  return isLocalKiloManualCodeReview(getManualCodeReviewConfig(review));
}

export function shouldPublishCodeReviewToProvider(review: ReviewWithManualConfig): boolean {
  return shouldPublishManualCodeReviewToProvider(getManualCodeReviewConfig(review));
}
