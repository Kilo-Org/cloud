import { kiloApiMobileSessionAcceptsProcedure } from '@kilocode/uts-contracts';

import { MOBILE_SESSION_SCOPE } from './uts-config';

/**
 * The scope that mints the token for a `/api/trpc` procedure path, or null when the mobile UTS
 * client does not route it. The Web and the app read the one checked-in allow-list in
 * `@kilocode/uts-contracts`, so a path the Web refuses is never sent and an excluded path keeps
 * `route_not_available`.
 */
export function mobileUtsProcedureScope(path: string): string | null {
  return kiloApiMobileSessionAcceptsProcedure(path) ? MOBILE_SESSION_SCOPE : null;
}
