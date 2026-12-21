// Shared parent-domain cookie written by kilo.ai so app.kilo.ai can recover
// the Impact click ID after auth redirects. This is separate from Impact's
// native IR_<campaignId> UTT cookie.
export const IMPACT_CLICK_ID_COOKIE = 'impact_click_id';

// Marker cookie scoped to app.kilo.ai so the app only dedupes against values it
// wrote itself, not against the marketing site's visit-event dedupe marker.
export const IMPACT_APP_TRACKED_CLICK_ID_COOKIE = 'impact_app_tracked_click_id';

export function resolveImpactAffiliateTrackingId(params: {
  imRefParam: string | null;
  sharedImpactCookieValue: string | null;
  appTrackedImpactCookieValue: string | null;
  ignoreImRefParam?: boolean;
}) {
  const ignoredImRefParam = params.ignoreImRefParam ? params.imRefParam : null;
  const imRefParam = params.ignoreImRefParam ? null : params.imRefParam;
  const sharedCookieMatchesIgnoredImRef = Boolean(
    ignoredImRefParam && params.sharedImpactCookieValue === ignoredImRefParam
  );
  const impactCookieValue = imRefParam
    ? null
    : params.sharedImpactCookieValue &&
        params.sharedImpactCookieValue !== params.appTrackedImpactCookieValue &&
        !sharedCookieMatchesIgnoredImRef
      ? params.sharedImpactCookieValue
      : null;

  return {
    affiliateTrackingId: imRefParam || impactCookieValue,
    impactCookieValue,
  };
}
