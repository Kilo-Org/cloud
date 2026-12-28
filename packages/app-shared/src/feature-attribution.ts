/**
 * Feature attribution for microdollar usage.
 *
 * Every caller sends `X-KILOCODE-FEATURE` with a value from FEATURE_VALUES.
 * The gateway validates the header and stores it in `microdollar_usage_metadata.feature_id`.
 * No header = NULL (unattributed).
 *
 * The header name and allow-list are defined once in the dependency-free
 * `feature-attribution-constants` module and re-exported here unchanged.
 */

import { z } from 'zod';
import { FEATURE_HEADER, FEATURE_VALUES } from './feature-attribution-constants';
import type { FeatureValue } from './feature-attribution-constants';

export { FEATURE_HEADER, FEATURE_VALUES };
export type { FeatureValue };

const featureSchema = z.enum(FEATURE_VALUES);

export function validateFeatureHeader(headerValue: string | null): FeatureValue | null {
  if (!headerValue) return null;
  const result = featureSchema.safeParse(headerValue.trim().toLowerCase());
  return result.success ? result.data : null;
}

/**
 * Server-side products that reach the gateway from shared Kilo infrastructure
 * (Cloudflare Workers), so their source IP says nothing about the user.
 */
const SERVER_SIDE_PRODUCT_FEATURES: ReadonlySet<FeatureValue> = new Set([
  'cloud-agent',
  'code-review',
  'gastown',
]);

export function isServerSideProductFeature(feature: FeatureValue | null): boolean {
  if (!feature) return false;
  return SERVER_SIDE_PRODUCT_FEATURES.has(feature);
}
