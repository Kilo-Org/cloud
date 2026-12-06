import { MOBILE_SCOPES } from './uts-config';
import { MOBILE_UTS_PROCEDURE_SCOPES } from './uts-procedure-scopes';

/** The mobile link's opted-in procedures, grouped by the scope its grant holds. */
export function mobileUtsProcedureScopes(): ReadonlyMap<string, ReadonlySet<string>> {
  const grantScopes = new Set<string>(MOBILE_SCOPES);
  const groups = new Map<string, Set<string>>();
  for (const [path, scope] of Object.entries(MOBILE_UTS_PROCEDURE_SCOPES)) {
    if (grantScopes.has(scope)) {
      const paths = groups.get(scope) ?? new Set<string>();
      paths.add(path);
      groups.set(scope, paths);
    }
  }
  return groups;
}

/** Every procedure path the mobile UTS link routes, in any scope. */
export function mobileUtsRoutedProcedures(): ReadonlySet<string> {
  const paths = new Set<string>();
  for (const scoped of mobileUtsProcedureScopes().values()) {
    for (const path of scoped) {
      paths.add(path);
    }
  }
  return paths;
}


export { MOBILE_UTS_PROCEDURE_SCOPES };
