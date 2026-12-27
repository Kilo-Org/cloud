/**
 * Canonical transient provider diagnostic predicates shared by CLI event parsing, CLI retry
 * classification, and profile rejection classification.
 *
 * A throttle or provider outage is a transient condition, never a capability rejection or a
 * model failure. Keeping the patterns in one module stops the classifiers from drifting.
 */

export const THROTTLE_DIAGNOSTIC = /(?:\b429\b|rate.?limit|throttl|too many requests)/i;

export const PROVIDER_UNAVAILABLE_DIAGNOSTIC =
  /\b(?:internal server error|bad gateway|service unavailable|gateway timeout|temporarily unavailable|overloaded|(?:HTTP|status|code)\s*:?\s*5\d\d)\b/i;

export const TRANSIENT_PROVIDER_DIAGNOSTIC = new RegExp(
  `(?:${THROTTLE_DIAGNOSTIC.source})|(?:${PROVIDER_UNAVAILABLE_DIAGNOSTIC.source})`,
  'i'
);
