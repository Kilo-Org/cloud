import {
  USER_DATA_EXPORT_AUDIENCE,
  USER_DATA_EXPORT_UTS_ROUTES,
  createUtsUserGate,
  type UserDataExportUtsRouteName,
  type UtsUserRoute,
} from '@kilocode/worker-uts-auth';
import { withinExportAssertionBounds } from '@kilocode/worker-utils/internal-service-token-audiences';

export { USER_DATA_EXPORT_UTS_ROUTES, type UserDataExportUtsRouteName };
export { withinExportAssertionBounds };

/** The UTS route of a request, or null when the path has none. */
export function userDataExportUtsRouteName(
  method: string,
  pathname: string
): UserDataExportUtsRouteName | null {
  if (method !== 'POST') return null;
  const route = (Object.keys(USER_DATA_EXPORT_UTS_ROUTES) as UserDataExportUtsRouteName[]).find(
    name => USER_DATA_EXPORT_UTS_ROUTES[name].path === pathname
  );
  return route ?? null;
}

/** One gate per isolate, so its key set and feed copy serve every request. */
export const userDataExportGate = createUtsUserGate({
  audience: USER_DATA_EXPORT_AUDIENCE,
  routes: USER_DATA_EXPORT_UTS_ROUTES satisfies Record<UserDataExportUtsRouteName, UtsUserRoute>,
});
