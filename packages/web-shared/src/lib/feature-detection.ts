/**
 * Feature attribution for microdollar usage.
 *
 * The canonical definition lives in `@kilocode/app-shared/utils`; this module
 * keeps the existing `@kilocode/web-shared/lib/feature-detection` entrypoint
 * for web and AI-gateway callers.
 */

export {
  FEATURE_HEADER,
  FEATURE_VALUES,
  isServerSideProductFeature,
  validateFeatureHeader,
  type FeatureValue,
} from '@kilocode/app-shared/utils';
