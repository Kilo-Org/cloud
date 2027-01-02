import {
  getImpactAdvocateProgramKeyForProduct,
  ImpactReferralProduct,
  type ImpactAdvocateProgramKey,
} from '@kilocode/db/schema-types';
import {
  IMPACT_AFFILIATE_QUERY_PARAMS,
  IMPACT_REFERRAL_QUERY_PARAMS,
  IMPACT_UTM_QUERY_PARAMS,
} from '@/lib/impact/query-params';

export {
  IMPACT_AFFILIATE_QUERY_PARAMS,
  IMPACT_REFERRAL_QUERY_PARAMS,
  IMPACT_UTM_QUERY_PARAMS,
} from '@/lib/impact/query-params';

export const IMPACT_REFERRAL_PRODUCT_LABELS: Record<
  ImpactReferralProduct,
  { label: string; retired?: boolean }
> = {
  [ImpactReferralProduct.KiloClaw]: { label: 'KiloClaw', retired: true },
  [ImpactReferralProduct.KiloPass]: { label: 'Kilo Pass' },
};

export const IMPACT_OPAQUE_TRACKING_VALUE_MAX_LENGTH = 512;
export const IMPACT_REFERRAL_TOUCH_VALIDITY_MS = 30 * 24 * 60 * 60 * 1000;
export const IMPACT_CUSTOM_PROFILE_ID_STORAGE_KEY = 'impact_custom_profile_id';

export type SanitizedOpaqueTrackingValue = {
  acceptedValue: string | null;
  originalLength: number;
  isAccepted: boolean;
};

export type ParsedImpactReferralTouch = {
  product?: ImpactReferralProduct;
  programKey?: ImpactAdvocateProgramKey;
  opaqueTrackingValue: string | null;
  trackingValueLength: number;
  isTrackingValueAccepted: boolean;
  rsCode: string | null;
  rsShareMedium: string | null;
  rsEngagementMedium: string | null;
  landingPath: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmTerm: string | null;
  utmContent: string | null;
  touchedAt: Date;
  expiresAt: Date;
};

export type ParsedImpactAffiliateTouch = {
  product?: ImpactReferralProduct;
  trackingId: string | null;
  trackingValueLength: number;
  isTrackingValueAccepted: boolean;
  landingPath: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmTerm: string | null;
  utmContent: string | null;
  touchedAt: Date;
  expiresAt: Date;
};

function normalizeInput(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function sanitizeMetadataValue(value: string | null | undefined): string | null {
  const normalized = normalizeInput(value);
  if (!normalized || normalized.length > IMPACT_OPAQUE_TRACKING_VALUE_MAX_LENGTH) {
    return null;
  }
  return normalized;
}

function landingPathFromUrl(url: URL): string | null {
  const path = `${url.pathname}${url.search}`.trim();
  return path ? path : null;
}

function pathTargetsKiloPass(path: string | null | undefined): boolean {
  const pathname = path?.split(/[?#]/, 1)[0];
  return (
    pathname === '/subscriptions/kilo-pass' ||
    Boolean(pathname?.startsWith('/subscriptions/kilo-pass/'))
  );
}

function getCallbackPath(url: URL): string | null {
  const callbackPath = url.searchParams.get('callbackPath')?.trim();
  if (!callbackPath?.startsWith('/')) return null;
  return callbackPath;
}

function urlTargetsKiloPass(url: URL): boolean {
  return pathTargetsKiloPass(url.pathname) || pathTargetsKiloPass(getCallbackPath(url));
}

/**
 * Kilo Pass is the only live Advocate referral program, so a referral touch that
 * does not target it has no program to attribute to and is not recorded.
 */
function resolveImpactReferralTouchScope(url: URL): {
  product: ImpactReferralProduct;
  programKey: ImpactAdvocateProgramKey;
} | null {
  if (!urlTargetsKiloPass(url)) return null;
  const product = ImpactReferralProduct.KiloPass;
  return {
    product,
    programKey: getImpactAdvocateProgramKeyForProduct(product),
  };
}

/**
 * Affiliate tracking still covers KiloClaw, whose existing subscriptions keep
 * renewing, so affiliate touches retain the KiloClaw product scope.
 */
function resolveImpactAffiliateTouchProduct(url: URL): ImpactReferralProduct {
  return urlTargetsKiloPass(url) ? ImpactReferralProduct.KiloPass : ImpactReferralProduct.KiloClaw;
}

export function sanitizeOpaqueTrackingValue(
  value: string | null | undefined
): SanitizedOpaqueTrackingValue {
  const normalized = normalizeInput(value);
  const originalLength = normalized?.length ?? 0;

  if (!normalized) {
    return {
      acceptedValue: null,
      originalLength,
      isAccepted: false,
    };
  }

  if (normalized.length > IMPACT_OPAQUE_TRACKING_VALUE_MAX_LENGTH) {
    return {
      acceptedValue: null,
      originalLength,
      isAccepted: false,
    };
  }

  return {
    acceptedValue: normalized,
    originalLength,
    isAccepted: true,
  };
}

export function redactOpaqueTrackingValueForLogs(value: string | null | undefined): string | null {
  const normalized = normalizeInput(value);
  if (!normalized) return null;

  if (normalized.length <= 8) {
    return '[redacted]';
  }

  return `${normalized.slice(0, 4)}…${normalized.slice(-4)}`;
}

export function redactLandingPathForLogs(value: string | null | undefined): string | null {
  const normalized = normalizeInput(value);
  if (!normalized) return null;

  try {
    const url = new URL(normalized, 'http://localhost');
    const redactedSearchParams = new URLSearchParams();
    for (const [key] of url.searchParams) {
      redactedSearchParams.append(key, 'redacted');
    }
    const search = redactedSearchParams.toString();
    return `${url.pathname}${search ? `?${search}` : ''}`;
  } catch {
    return '[redacted: invalid landing path]';
  }
}

export function parseImpactReferralTouchFromUrl(
  candidateUrl: string | URL,
  now: Date = new Date()
): ParsedImpactReferralTouch | null {
  const url =
    typeof candidateUrl === 'string' ? new URL(candidateUrl, 'http://localhost') : candidateUrl;
  const searchParams = url.searchParams;

  const hasReferralSignals = Object.values(IMPACT_REFERRAL_QUERY_PARAMS).some(key =>
    normalizeInput(searchParams.get(key))
  );

  if (!hasReferralSignals) {
    return null;
  }

  const trackingValue = sanitizeOpaqueTrackingValue(
    searchParams.get(IMPACT_REFERRAL_QUERY_PARAMS.trackingValue)
  );
  const scope = resolveImpactReferralTouchScope(url);

  if (!scope) {
    return null;
  }

  return {
    ...scope,
    opaqueTrackingValue: trackingValue.acceptedValue,
    trackingValueLength: trackingValue.originalLength,
    isTrackingValueAccepted: trackingValue.isAccepted,
    rsCode: sanitizeMetadataValue(searchParams.get(IMPACT_REFERRAL_QUERY_PARAMS.rsCode)),
    rsShareMedium: sanitizeMetadataValue(
      searchParams.get(IMPACT_REFERRAL_QUERY_PARAMS.rsShareMedium)
    ),
    rsEngagementMedium: sanitizeMetadataValue(
      searchParams.get(IMPACT_REFERRAL_QUERY_PARAMS.rsEngagementMedium)
    ),
    landingPath: landingPathFromUrl(url),
    utmSource: sanitizeMetadataValue(searchParams.get(IMPACT_UTM_QUERY_PARAMS.source)),
    utmMedium: sanitizeMetadataValue(searchParams.get(IMPACT_UTM_QUERY_PARAMS.medium)),
    utmCampaign: sanitizeMetadataValue(searchParams.get(IMPACT_UTM_QUERY_PARAMS.campaign)),
    utmTerm: sanitizeMetadataValue(searchParams.get(IMPACT_UTM_QUERY_PARAMS.term)),
    utmContent: sanitizeMetadataValue(searchParams.get(IMPACT_UTM_QUERY_PARAMS.content)),
    touchedAt: now,
    expiresAt: new Date(now.getTime() + IMPACT_REFERRAL_TOUCH_VALIDITY_MS),
  };
}

export function parseImpactAffiliateTouchFromUrl(
  candidateUrl: string | URL,
  trackingIdOverride?: string | null,
  now: Date = new Date()
): ParsedImpactAffiliateTouch | null {
  const url =
    typeof candidateUrl === 'string' ? new URL(candidateUrl, 'http://localhost') : candidateUrl;
  const searchParams = url.searchParams;
  const trackingValue = sanitizeOpaqueTrackingValue(
    trackingIdOverride ?? searchParams.get(IMPACT_AFFILIATE_QUERY_PARAMS.trackingId)
  );

  if (!trackingValue.acceptedValue && trackingValue.originalLength === 0) {
    return null;
  }

  return {
    product: resolveImpactAffiliateTouchProduct(url),
    trackingId: trackingValue.acceptedValue,
    trackingValueLength: trackingValue.originalLength,
    isTrackingValueAccepted: trackingValue.isAccepted,
    landingPath: landingPathFromUrl(url),
    utmSource: sanitizeMetadataValue(searchParams.get(IMPACT_UTM_QUERY_PARAMS.source)),
    utmMedium: sanitizeMetadataValue(searchParams.get(IMPACT_UTM_QUERY_PARAMS.medium)),
    utmCampaign: sanitizeMetadataValue(searchParams.get(IMPACT_UTM_QUERY_PARAMS.campaign)),
    utmTerm: sanitizeMetadataValue(searchParams.get(IMPACT_UTM_QUERY_PARAMS.term)),
    utmContent: sanitizeMetadataValue(searchParams.get(IMPACT_UTM_QUERY_PARAMS.content)),
    touchedAt: now,
    expiresAt: new Date(now.getTime() + IMPACT_REFERRAL_TOUCH_VALIDITY_MS),
  };
}
