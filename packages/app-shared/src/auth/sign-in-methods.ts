/**
 * Stable wire codes for the sign-in method refusals.
 *
 * Unlinking a sign-in method is refused with `BAD_REQUEST` when it is the
 * account's only method, or when the row it names is already gone. The English
 * message each refusal carries is the web surface's copy; a device that has to
 * translate it cannot match on that sentence. The refusal's cause is an
 * `UpstreamApiError`, which the tRPC error formatter exposes to every client as
 * `data.upstreamCode`, so the mobile sign-in methods screen maps this code onto
 * catalog copy instead.
 */
export const SIGN_IN_METHOD_REFUSAL_CODES = {
  lastMethod: 'last_sign_in_method',
  // Another device, or the web page, unlinked this row first: the list the
  // reader sees is stale, so the screen reloads it after saying so.
  notLinked: 'sign_in_method_not_linked',
} as const;

/** The page error code for a link that the account's SSO policy refuses. */
export const SIGN_IN_METHOD_SSO_REQUIRED_ERROR = 'SIGN-IN-METHOD-SSO-REQUIRED';
