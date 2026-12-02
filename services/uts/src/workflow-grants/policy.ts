import {
  KILO_WEB_CLIENT_ID,
  UTS_ACCOUNT_AUDIENCE,
  UTS_CREDENTIAL_SCOPES,
  UTS_WORKFLOW_PURPOSES,
  UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS,
  UtsScopeSchema,
  UtsWorkflowPurposeSchema,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import type { Env } from '../env';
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

/** An STS workload name, as STS policy files spell it. */
const WorkloadSchema = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);

export const WorkflowTokenPolicySchema = z.strictObject({
  /** The calling workload: the STS token's `client_id`, and the grant's `requesting_workload`. */
  workload: WorkloadSchema,
  purpose: UtsWorkflowPurposeSchema,
  scopes: z.array(UtsScopeSchema).min(1).max(8),
});
export type WorkflowTokenPolicy = z.infer<typeof WorkflowTokenPolicySchema>;

const WorkflowTokenPoliciesSchema = z.array(WorkflowTokenPolicySchema).max(64);

/** Whether a scope can be held through a workflow grant; mirrors `workflowGrantScopeRefusal`. */
function scopeHoldable(scope: string, scopes: ScopeRegistry): boolean {
  const entry = scopes(scope);
  if (entry === null) return false;
  if (
    UTS_CREDENTIAL_SCOPES.includes(scope) ||
    entry.stepUp ||
    entry.privileged ||
    entry.subjects.kind === 'staff' ||
    entry.audience === UTS_ACCOUNT_AUDIENCE
  ) {
    return false;
  }
  if (entry.delegable) return true;
  return entry.issuance === 'grant' && entry.allowedClients.includes(KILO_WEB_CLIENT_ID);
}

/** The problems of a whole policy list, each as a message that names no value. */
function policyProblems(
  policies: readonly WorkflowTokenPolicy[],
  scopes: ScopeRegistry
): string[] {
  const problems: string[] = [];
  for (const policy of policies) {
    const at = `policy ${policy.workload} ${policy.purpose}`;
    if (UTS_WORKFLOW_PURPOSES[policy.purpose] !== policy.workload) {
      problems.push(`${at}: the purpose belongs to another workload`);
    }
    if (new Set(policy.scopes).size !== policy.scopes.length) {
      problems.push(`${at}: scopes contains a duplicate`);
    }
    for (const scope of policy.scopes) {
      if (scopes(scope) === null) problems.push(`${at}: a scope is not registered`);
      else if (!scopeHoldable(scope, scopes)) {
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

/** Validates `WORKFLOW_TOKEN_POLICIES` against the scope registry `scopes`. */
export function workflowTokenPolicies(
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
