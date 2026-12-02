import {
  createUtsUserGate,
  type UtsAccessTokenClaims,
  type UtsUserRoute,
} from '@kilocode/worker-uts-auth';
import {
  USER_DATA_EXPORT_ASSERTION_TTL_SECONDS,
  USER_DATA_EXPORT_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';

/**
 * The UTS contract of each user route (design 7: one issuer and one scope per route). The path
 * picks the route; no request value does. The web server mints these tokens from the browser
 * session it holds, so each route needs a session, and the export owner is the user alone. The
 * admin re-dispatch for another user keeps the legacy assertion: an admin holds no UTS token for
 * the export's owner.
 */
export const USER_DATA_EXPORT_UTS_ROUTES = {
  dispatch: {
    scope: `${USER_DATA_EXPORT_AUDIENCE}:exports.dispatch`,
    requiresSession: true,
    org: 'forbidden',
  },
  download: {
    scope: `${USER_DATA_EXPORT_AUDIENCE}:exports.download`,
    requiresSession: true,
    org: 'forbidden',
  },
} as const satisfies Record<string, UtsUserRoute>;

export type UserDataExportUtsRouteName = keyof typeof USER_DATA_EXPORT_UTS_ROUTES;

/** The UTS route of a request, or null when the path has none. */
export function userDataExportUtsRouteName(
  method: string,
  pathname: string
): UserDataExportUtsRouteName | null {
  if (method !== 'POST') return null;
  if (pathname === '/internal/exports/dispatch') return 'dispatch';
  if (pathname === '/internal/exports/download') return 'download';
  return null;
}

/** One gate per isolate, so its key set and feed copy serve every request. */
export const userDataExportGate = createUtsUserGate({
  audience: USER_DATA_EXPORT_AUDIENCE,
  routes: USER_DATA_EXPORT_UTS_ROUTES,
});

/** The legacy assertion's clock limit: `iat` at most 30 s ahead. */
const MAX_FUTURE_IAT_SECONDS = 30;

/**
 * Whether verified UTS claims stay inside the legacy assertion's bounds: `iat` at most 30 s ahead,
 * and at most 5 minutes from `iat` to `exp`, so a UTS token never lives longer than the assertion
 * it replaces.
 */
export function withinExportAssertionBounds(
  claims: Pick<UtsAccessTokenClaims, 'iat' | 'exp'>,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): boolean {
  return (
    claims.iat <= nowSeconds + MAX_FUTURE_IAT_SECONDS &&
    claims.exp - claims.iat <= USER_DATA_EXPORT_ASSERTION_TTL_SECONDS
  );
}
