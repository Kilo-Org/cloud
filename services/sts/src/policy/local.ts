import { STS_SCOPE_REGISTRY, scopeAudience, type StsScopeRegistry } from '@kilocode/sts-contracts';
import { z } from 'zod';
import type { Policy } from './schema';

export const LOCAL_FACTORY_WORKLOAD = 'factory';

/**
 * The grants a local run serves for one workload: every environment's, unioned, plus the
 * local-only names. Most policies carry their grants at the top level, while a Vercel policy and
 * some Worker policies add environment grants, so the union is what a local Worker would receive
 * from any deployed environment. One function builds the Worker's local policies and the local
 * manager's fixtures, so the two cannot drift apart.
 */
export type LocalGrants = { secrets: string[]; scopes: string[] };

/**
 * `dev/local/auth/workloads.json`: the local-only drivers, and the secrets and scopes a local
 * Worker reads beside its STS bundle. Every real workload's grants come from its policy file.
 */
export const LocalWorkloadOverridesSchema = z.record(
  z.string(),
  z.strictObject({
    secrets: z.array(z.string()).default([]),
    scopes: z.array(z.string()).default([]),
  })
);

export type LocalWorkloadOverrides = z.infer<typeof LocalWorkloadOverridesSchema>;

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

function mergeLocalGrants(left: LocalGrants, right: LocalGrants): LocalGrants {
  return {
    secrets: unique([...left.secrets, ...right.secrets]),
    scopes: unique([...left.scopes, ...right.scopes]),
  };
}

/**
 * What a local run serves, for the Worker's policies and the local manager's fixtures. Only
 * `worker-binding` and `vercel-oidc` workloads run in the local stack; external OIDC policies
 * (`github-oidc`, `gcp-oidc`) are skipped so no local Worker rewrites them or emits unused
 * `/workloads/*` fixtures. Local Factory takes only its mint-only override, never its hosted
 * grants. The overrides also add local-only drivers and scopes.
 */
export function buildLocalWorkloads(
  policies: readonly Policy[],
  overrides: unknown
): Record<string, LocalGrants> {
  const workloads = new Map<string, LocalGrants>();
  for (const policy of policies) {
    if (policy.workload === LOCAL_FACTORY_WORKLOAD) continue;
    if (policy.identity.kind === 'worker-binding' || policy.identity.kind === 'vercel-oidc') {
      workloads.set(policy.workload, localGrants(policy));
    }
  }
  for (const [workload, extra] of Object.entries(LocalWorkloadOverridesSchema.parse(overrides))) {
    workloads.set(
      workload,
      mergeLocalGrants(workloads.get(workload) ?? { secrets: [], scopes: [] }, extra)
    );
  }
  return Object.fromEntries(workloads);
}

/** The policy sources `loadPolicies` reads: each local workload bound to a Worker, in development. */
export function localPolicySources(
  workloads: Readonly<Record<string, LocalGrants>>
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(workloads).map(([workload, { secrets, scopes }]) => [
      `${workload}.yaml`,
      JSON.stringify({
        workload,
        environments: ['development'],
        identity: { kind: 'worker-binding' },
        secrets,
        scopes,
      }),
    ])
  );
}

/**
 * The scope registry a local run checks its grants against: the shipped registry, plus the two
 * audiences `dev-stack`'s fixtures name. No shipped policy grants their scopes, so a local run
 * registers them from the override list or the loader refuses the grants.
 */
export function localScopeRegistry(overrides: LocalWorkloadOverrides): StsScopeRegistry {
  const devStackScopes = overrides['dev-stack']?.scopes ?? [];
  return {
    ...STS_SCOPE_REGISTRY,
    'fake-llm': { scopes: devStackScopes.filter(scope => scopeAudience(scope) === 'fake-llm') },
    'cloud-agent-e2e': {
      scopes: devStackScopes.filter(scope => scopeAudience(scope) === 'cloud-agent-e2e'),
    },
  };
}
