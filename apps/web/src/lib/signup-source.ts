/**
 * Shared parsing for the callback paths that attribute a signup to a
 * specific product. Used by the after-sign-in analytics route, which tags
 * the signup_product_attributed PostHog event.
 *
 * This is attribution only and must never grant credit: the caller chooses
 * the callback path, and anyone can mint a device-auth code. The OpenClaw
 * signup bonus is granted by `grantOpenclawSignupBonus`.
 *
 * Matching uses an exact pathname check rather than a prefix check.
 * A naive `callbackPath.startsWith('/openclaw-advisor')` would also
 * match `/openclaw-advisor-fake`, `/openclaw-advisory`, or any sibling
 * path that happens to share the prefix. Exact matching requires the
 * pathname to terminate after `/openclaw-advisor` with one of: end-of-
 * string, `/`, `?`, or `#`.
 *
 * For the OpenClaw Security Advisor attribution we also require a valid
 * `code` query parameter in the callback path, so a bare
 * `/openclaw-advisor` visit is not counted as plugin traffic.
 */

/**
 * Matches exactly the `/openclaw-advisor` pathname, optionally followed
 * by a trailing slash, query string, or fragment. Intentionally not
 * exported: callers should use `isOpenclawAdvisorCallback`, which also
 * gates on a valid device-auth code. Exposing the pathname regex on its
 * own would invite callers to skip the code check.
 */
const OPENCLAW_ADVISOR_PATH_RE = /^\/openclaw-advisor(?:[/?#]|$)/;

/**
 * Device-auth code shape: unambiguous alphanumeric with optional dashes,
 * 1 to 16 chars. Exported so `apps/web/src/app/openclaw-advisor/page.tsx`
 * (which also validates the raw `?code=` query param before kicking off
 * the auth redirect) can consume the single source of truth instead of
 * carrying its own copy.
 */
export const DEVICE_AUTH_CODE_FORMAT = /^[A-Za-z0-9-]{1,16}$/;

/**
 * True when the callback path attributes the signup to the OpenClaw
 * Security Advisor plugin: pathname exact-matches `/openclaw-advisor`
 * AND the path carries a `code` query parameter matching the device-auth
 * code format. Only the format is checked, not that the code was issued.
 *
 * Parses the callback path as if it were relative to an arbitrary
 * origin so query-string extraction uses the standard URL API. Returns
 * false on any parse failure.
 */
export function isOpenclawAdvisorCallback(callbackPath: string | null | undefined): boolean {
  if (typeof callbackPath !== 'string' || callbackPath.length === 0) return false;
  if (!OPENCLAW_ADVISOR_PATH_RE.test(callbackPath)) return false;

  let url: URL;
  try {
    url = new URL(callbackPath, 'https://placeholder.invalid');
  } catch {
    return false;
  }

  const code = url.searchParams.get('code');
  if (code === null) return false;
  return DEVICE_AUTH_CODE_FORMAT.test(code);
}
