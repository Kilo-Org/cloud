/**
 * The closed set of local-build UTS targets. A released build always signs in with production and
 * ignores this selector; a local build bakes the selected target in and never changes it at
 * runtime: there is no custom issuer or resource URL, no issuer fallback and no way to switch
 * environments from the running extension. Anything outside this set, including an absent value,
 * leaves the legacy device-code sign-in in place in a local build.
 */
export const UTS_TARGET_SELECTORS = ['dev', 'production'] as const;

export type UtsTargetSelector = (typeof UTS_TARGET_SELECTORS)[number];

export function isUtsTargetSelector(value: string | undefined): value is UtsTargetSelector {
  return UTS_TARGET_SELECTORS.some(selector => selector === value);
}
