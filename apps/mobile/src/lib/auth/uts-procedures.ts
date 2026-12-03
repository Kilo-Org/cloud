import { kiloApiMobileSessionAcceptsProcedure } from '@kilocode/uts-contracts';

import { MOBILE_SESSION_SCOPE } from './uts-config';

/**
 * The scope that mints the token for a `/api/trpc` procedure path, or null when the mobile UTS
 * client does not route it. The Web and the app read the one checked-in policy in
 * `@kilocode/uts-contracts`: the mobile router's procedures minus the deny-list, so a path the Web
 * refuses is never sent and a deny-listed path keeps `route_not_available`.
 */
export function mobileUtsProcedureScope(path: string): string | null {
  return kiloApiMobileSessionAcceptsProcedure(path) ? MOBILE_SESSION_SCOPE : null;
}
