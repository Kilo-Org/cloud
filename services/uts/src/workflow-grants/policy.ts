import {
  type FactoryWorkflowBinding,
  FactoryWorkflowBindingSchema,
  SANDBOX_V1_SCOPES,
  type SandboxV1Allowlist,
  type UtsEnvironment,
  UTS_WORKFLOW_GRANT_MAX_SCOPES,
  UtsAudienceSchema,
  UTS_FACTORY_WORKFLOW_PURPOSE,
  UTS_FACTORY_WORKFLOW_WORKLOAD,
  UTS_WORKFLOW_PURPOSES,
  UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS,
  UtsScopeSchema,
  UtsWorkflowPurposeSchema,
  sandboxV1AllowlistAdmits,
  workflowScopeEligible,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import type { Env } from '../env';
import { memoizePolicy } from '../policy-cache';
import type { ScopeRegistry } from '../scopes/policy';

/**
 * Workflow-token policies (`workflow-grants.ts`, design 5.3): which STS workload may mint from a
 * durable workflow grant for which purpose, with which scopes. They live in the Worker var
 * `WORKFLOW_TOKEN_POLICIES`, a JSON array per environment in `wrangler.jsonc`, so a change is a
 * reviewed config change. An absent var or an empty array turns the mint off; a var that fails any
 * rule below also keeps it off and logs the problems by rule, never by value.
 *
 * Load rules, each failing the whole var:
 * - at most one policy per workload and purpose;
 * - a policy's purpose maps to that workload in `UTS_WORKFLOW_PURPOSES`, so a policy can never
 *   grant a purpose UTS would assign to another workload;
 * - every scope is registered, can be held through a workflow grant (not a credential, step-up,
 *   privileged, staff-only or UTS account API scope; `delegable` or a first-party scope that
 *   lists `kilo-web`), and appears once.
 */

export const WorkflowTokenPolicySchema = z.strictObject({
  /** The calling workload: the STS token's `client_id`, and the grant's `requesting_workload`. */
  workload: UtsAudienceSchema,
  purpose: UtsWorkflowPurposeSchema,
  scopes: z.array(UtsScopeSchema).min(1).max(UTS_WORKFLOW_GRANT_MAX_SCOPES),
});
export type WorkflowTokenPolicy = z.infer<typeof WorkflowTokenPolicySchema>;

const WorkflowTokenPoliciesSchema = z.array(WorkflowTokenPolicySchema).max(64);

type FactoryGrant = {
  purpose: string;
  requestingWorkload: string;
  scopes: readonly string[];
  orgId: string | null;
  factory?: unknown;
};

export function factoryGrantBinding(grant: FactoryGrant): FactoryWorkflowBinding | null {
  if (
    grant.purpose !== UTS_FACTORY_WORKFLOW_PURPOSE ||
    grant.requestingWorkload !== UTS_FACTORY_WORKFLOW_WORKLOAD ||
    !z.uuid().safeParse(grant.orgId).success ||
    grant.scopes.length !== 1 ||
    grant.scopes[0] !== SANDBOX_V1_SCOPES.use
  )
    return null;
  const result = FactoryWorkflowBindingSchema.safeParse(grant.factory);
  return result.success ? result.data : null;
}

export function factoryWorkflowBinding(
  grant: FactoryGrant & {
    environment: UtsEnvironment;
    sandboxV1EnabledIds?: SandboxV1Allowlist;
    accountId: string;
  }
): FactoryWorkflowBinding | null {
  if (
    grant.environment !== 'development' ||
    !grant.sandboxV1EnabledIds ||
    !sandboxV1AllowlistAdmits(grant.sandboxV1EnabledIds, grant.accountId, grant.orgId)
  )
    return null;
  return factoryGrantBinding(grant);
}

/** The problems of a whole policy list, each as a message that names no value. */
function policyProblems(policies: readonly WorkflowTokenPolicy[], scopes: ScopeRegistry): string[] {
  const problems: string[] = [];
  for (const policy of policies) {
    const at = `policy ${policy.workload} ${policy.purpose}`;
    if (UTS_WORKFLOW_PURPOSES[policy.purpose] !== policy.workload) {
      problems.push(`${at}: the purpose belongs to another workload`);
    }
    if (
      policy.purpose === UTS_FACTORY_WORKFLOW_PURPOSE &&
      (policy.scopes.length !== 1 || policy.scopes[0] !== SANDBOX_V1_SCOPES.use)
    ) {
      problems.push(`${at}: Factory requires only Sandbox v1 use`);
    }
    if (new Set(policy.scopes).size !== policy.scopes.length) {
      problems.push(`${at}: scopes contains a duplicate`);
    }
    for (const scope of policy.scopes) {
      const entry = scopes(scope);
      if (entry === null) problems.push(`${at}: a scope is not registered`);
      else if (!workflowScopeEligible(scope, entry)) {
        problems.push(`${at}: a scope cannot be held through a workflow grant`);
      }
    }
  }
  const pairs = new Set(policies.map(policy => `${policy.workload}\u0000${policy.purpose}`));
  if (pairs.size !== policies.length) {
    problems.push('two policies share a workload and purpose');
  }
  return problems;
}

/**
 * The mint as the environment configures it: `off` without policies, `misconfigured` when the
 * var breaks a rule (the mint then stays off), `on` with the validated policies.
 */
export type WorkflowTokenPolicies =
  | { status: 'off' }
  | { status: 'misconfigured'; problems: string[] }
  | { status: 'on'; policies: readonly WorkflowTokenPolicy[] };

const cachedWorkflowTokenPolicies = memoizePolicy<ScopeRegistry, WorkflowTokenPolicies>();

/**
 * Validates `WORKFLOW_TOKEN_POLICIES` against the scope registry `scopes`, once per registry and
 * raw var (src/policy-cache.ts).
 */
export function workflowTokenPolicies(
  env: Pick<Env, 'WORKFLOW_TOKEN_POLICIES'>,
  scopes: ScopeRegistry
): WorkflowTokenPolicies {
  return cachedWorkflowTokenPolicies(scopes, env.WORKFLOW_TOKEN_POLICIES ?? '', () =>
    loadWorkflowTokenPolicies(env, scopes)
  );
}

function loadWorkflowTokenPolicies(
  env: Pick<Env, 'WORKFLOW_TOKEN_POLICIES'>,
  scopes: ScopeRegistry
): WorkflowTokenPolicies {
  const raw = env.WORKFLOW_TOKEN_POLICIES;
  if (raw === undefined || raw.trim() === '') return { status: 'off' };
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { status: 'misconfigured', problems: ['WORKFLOW_TOKEN_POLICIES is not JSON'] };
  }
  const parsed = WorkflowTokenPoliciesSchema.safeParse(json);
  if (!parsed.success) {
    return {
      status: 'misconfigured',
      problems: parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.code}`),
    };
  }
  if (parsed.data.length === 0) return { status: 'off' };
  const problems = policyProblems(parsed.data, scopes);
  return problems.length === 0
    ? { status: 'on', policies: parsed.data }
    : { status: 'misconfigured', problems };
}

/** The purposes a policy of `workload` grants for `scope`, or none. */
export function workflowTokenPoliciesFor(
  policies: readonly WorkflowTokenPolicy[],
  workload: string,
  scope: string
): string[] {
  return policies
    .filter(policy => policy.workload === workload && policy.scopes.includes(scope))
    .map(policy => policy.purpose);
}

/** How long a workflow token of a scope with `entry` lives: at most 5 minutes. */
export function workflowTokenLifetimeSeconds(entry: { maxLifetimeSeconds: number }): number {
  return Math.min(UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS, entry.maxLifetimeSeconds);
}
