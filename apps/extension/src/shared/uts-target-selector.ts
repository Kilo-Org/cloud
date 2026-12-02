/**
 * The closed set of build-time UTS targets. The selector is baked into a build and never changes at
 * runtime: there is no custom issuer or resource URL, no issuer fallback and no way to switch
 * environments from the running extension. Anything outside this set, including an absent value,
 * leaves the legacy device-code sign-in in place.
 */
export const UTS_TARGET_SELECTORS = ['dev', 'production'] as const;

export type UtsTargetSelector = (typeof UTS_TARGET_SELECTORS)[number];

export function isUtsTargetSelector(value: string | undefined): value is UtsTargetSelector {
  return UTS_TARGET_SELECTORS.some(selector => selector === value);
}
