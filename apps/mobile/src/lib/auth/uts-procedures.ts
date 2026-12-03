import { KILO_API_UTS_PROCEDURE_SCOPES } from '@kilocode/uts-contracts';

import { MOBILE_SCOPES } from './uts-config';

/**
 * The procedures this sign-in's grant can mint a token for, grouped by the one scope each needs.
 * The table is shared with the Web receiver, so a path is routed here exactly when the Web accepts
 * it under a scope the grant holds; a path absent from the table is not routed.
 */
export function mobileUtsProcedureScopes(): ReadonlyMap<string, ReadonlySet<string>> {
  const grantScopes = new Set<string>(MOBILE_SCOPES);
  const groups = new Map<string, Set<string>>();
  for (const [path, scope] of Object.entries(KILO_API_UTS_PROCEDURE_SCOPES)) {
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
