import type { Policy } from './schema';

/**
 * The grants a local run serves for one workload: every environment's, unioned, plus the
 * local-only names. Most policies carry their grants at the top level, while a Vercel policy and
 * some Worker policies add environment grants, so the union is what a local Worker would receive
 * from any deployed environment. One function builds the Worker's local policies and the local
 * manager's fixtures, so the two cannot drift apart.
 */
export type LocalGrants = { secrets: string[]; scopes: string[] };

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

export function localGrants(policy: Policy): LocalGrants {
  const grants = [
    policy,
    ...Object.values(policy.environmentGrants).filter(grant => grant !== undefined),
  ];
  return {
    secrets: unique([
      ...grants.flatMap(grant => grant.secrets),
      ...(policy.localOnlySecrets ?? []),
    ]),
    scopes: unique(grants.flatMap(grant => grant.scopes)),
  };
}

export function mergeLocalGrants(left: LocalGrants, right: LocalGrants): LocalGrants {
  return {
    secrets: unique([...left.secrets, ...right.secrets]),
    scopes: unique([...left.scopes, ...right.scopes]),
  };
}
