/**
 * The redirect of a native mobile app (RFC 8252 section 7.1): a private-use URI scheme that is the
 * reverse domain name of the app, with a single slash after the scheme. The app opens the
 * authorization request in the system browser and receives the code on this URI; PKCE and the
 * DPoP-bound code (RFC 9449 section 10) keep another app that claims the same scheme from using a
 * code it intercepts, and the sign-in hand-off shows such a client's every request a sign-in or
 * confirm page (src/signin/handoff.ts), so a request it starts is never approved without the user.
 */

import { isPrivateUseRedirectUri } from '@kilocode/uts-contracts';

export { isPrivateUseRedirectUri };

/**
 * True when `redirectUri` is exactly the registered private-use redirect. The comparison is
 * exact (RFC 9700 section 2.1), so no normalization hides another target.
 */
export function matchesPrivateUseRedirect(registered: string, redirectUri: string): boolean {
  return isPrivateUseRedirectUri(registered) && redirectUri === registered;
}
