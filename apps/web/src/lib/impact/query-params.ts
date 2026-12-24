/**
 * Single source of truth for Impact attribution query parameter names.
 * Key order in these objects is the canonical sign-in callback emission order.
 * Kept dependency-free so it is safe to import from client and server bundles.
 */
export const IMPACT_REFERRAL_QUERY_PARAMS = {
  trackingValue: '_saasquatch',
  rsCode: 'rsCode',
  rsShareMedium: 'rsShareMedium',
  rsEngagementMedium: 'rsEngagementMedium',
} as const;

export const IMPACT_AFFILIATE_QUERY_PARAMS = { trackingId: 'im_ref' } as const;

export const IMPACT_UTM_QUERY_PARAMS = {
  source: 'utm_source',
  medium: 'utm_medium',
  campaign: 'utm_campaign',
  term: 'utm_term',
  content: 'utm_content',
} as const;
