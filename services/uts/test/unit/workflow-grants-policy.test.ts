import {
  UTS_WORKFLOW_PURPOSES,
  UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { workflowGrantScopeRefusal } from '../../src/scopes/policy';
import {
  WorkflowTokenPolicySchema,
  workflowTokenLifetimeSeconds,
  workflowTokenPolicies,
  workflowTokenPoliciesFor,
} from '../../src/workflow-grants/policy';

/**
 * The workflow-grant policy inputs (src/workflow-grants/policy.ts, src/scopes/policy.ts): the
 * `WORKFLOW_TOKEN_POLICIES` loader, the purpose-to-workload rule and the scopes a durable grant
 * may hold.
 */

const ORG = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const SCOPE = 'cloud-agent-next:sessions.read';

const load = (value: unknown) =>
  workflowTokenPolicies(
    { WORKFLOW_TOKEN_POLICIES: typeof value === 'string' ? value : JSON.stringify(value) },
    utsScopeEntry
  );

const policy = { workload: 'web', purpose: 'code-review', scopes: [SCOPE] };

describe('workflow-token policies', () => {
  it('stay off without the var, with an empty var and with an empty list', () => {
    expect(workflowTokenPolicies({}, utsScopeEntry)).toEqual({ status: 'off' });
    expect(load('  ')).toEqual({ status: 'off' });
    expect(load([])).toEqual({ status: 'off' });
  });

  it('turn on with valid policies', () => {
    expect(load([policy])).toEqual({ status: 'on', policies: [policy] });
  });

  it('memoizes the last (raw, scopes) without leaking across registries', () => {
    const raw = JSON.stringify([policy]);
    const first = workflowTokenPolicies({ WORKFLOW_TOKEN_POLICIES: raw }, utsScopeEntry);
    expect(workflowTokenPolicies({ WORKFLOW_TOKEN_POLICIES: raw }, utsScopeEntry)).toBe(first);
    const emptyRegistry = () => null;
    expect(workflowTokenPolicies({ WORKFLOW_TOKEN_POLICIES: raw }, emptyRegistry).status).toBe(
      'misconfigured'
    );
    expect(workflowTokenPolicies({ WORKFLOW_TOKEN_POLICIES: raw }, utsScopeEntry)).toEqual(first);
    expect(workflowTokenPolicies({ WORKFLOW_TOKEN_POLICIES: '[]' }, utsScopeEntry)).not.toBe(first);
  });

  it('stay off and name the rule for a value that is not JSON or breaks the schema', () => {
    expect(load('{')).toEqual({
      status: 'misconfigured',
      problems: ['WORKFLOW_TOKEN_POLICIES is not JSON'],
    });
    for (const broken of [
      { ...policy, workload: 'Web' },
      { ...policy, purpose: 'unknown-purpose' },
      { ...policy, scopes: [] },
      { ...policy, extra: true },
    ]) {
      expect(load([broken]).status).toBe('misconfigured');
    }
  });

  it('refuse a purpose assigned to another workload, a duplicate pair and a repeated scope', () => {
    expect(load([{ ...policy, workload: 'security-auto-analysis' }])).toEqual({
      status: 'misconfigured',
      problems: [
        'policy security-auto-analysis code-review: the purpose belongs to another workload',
      ],
    });
    expect(load([policy, policy])).toEqual({
      status: 'misconfigured',
      problems: ['two policies share a workload and purpose'],
    });
    expect(load([{ ...policy, scopes: [SCOPE, SCOPE] }])).toEqual({
      status: 'misconfigured',
      problems: ['policy web code-review: scopes contains a duplicate'],
    });
  });

  it('refuse an unregistered, credential, step-up or non-workflow scope', () => {
    const at = 'policy web code-review';
    expect(load([{ ...policy, scopes: ['cloud-agent-next:unknown'] }])).toEqual({
      status: 'misconfigured',
      problems: [`${at}: a scope is not registered`],
    });
    for (const scope of [
      'uts:pats.manage',
      'uts:security.read',
      'git-token-service:github-user-authorizations.disconnect',
    ]) {
      expect(load([{ ...policy, scopes: [scope] }])).toEqual({
        status: 'misconfigured',
        problems: [`${at}: a scope cannot be held through a workflow grant`],
      });
    }
  });

  it('names every policy purpose of a workload that holds a scope', () => {
    const policies = [
      policy,
      {
        workload: 'web',
        purpose: 'git-forge',
        scopes: ['git-token-service:bitbucket.repositories.read'],
      },
      { workload: 'security-auto-analysis', purpose: 'security-auto-analysis', scopes: [SCOPE] },
    ] as const;
    const loaded = load(policies);
    if (loaded.status !== 'on') throw new Error('policies did not load');
    expect(workflowTokenPoliciesFor(loaded.policies, 'web', SCOPE)).toEqual(['code-review']);
    expect(
      workflowTokenPoliciesFor(
        loaded.policies,
        'web',
        'git-token-service:bitbucket.repositories.read'
      )
    ).toEqual(['git-forge']);
    expect(workflowTokenPoliciesFor(loaded.policies, 'web', 'uts:security.read')).toEqual([]);
  });

  it('caps every token at five minutes', () => {
    expect(workflowTokenLifetimeSeconds({ maxLifetimeSeconds: 600 })).toBe(
      UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS
    );
    expect(workflowTokenLifetimeSeconds({ maxLifetimeSeconds: 120 })).toBe(120);
  });

  it('maps every purpose to a workload named in the contract', () => {
    for (const workload of Object.values(UTS_WORKFLOW_PURPOSES)) {
      expect(workload).toMatch(/^[a-z][a-z0-9-]{0,62}$/);
    }
    expect(WorkflowTokenPolicySchema.shape.purpose.options).toEqual(
      Object.keys(UTS_WORKFLOW_PURPOSES)
    );
  });
});

describe('workflow grant scopes', () => {
  const refusal = (scopes: string[], orgId: string | null = null) =>
    workflowGrantScopeRefusal(scopes, orgId, utsScopeEntry);

  it('allows a first-party scope the web BFF may hold', () => {
    expect(refusal([SCOPE])).toBeNull();
    expect(refusal(['session-ingest:sessions.read'])).toBeNull();
  });

  it('allows a delegable scope the broker exchange mints', () => {
    expect(refusal(['kilo-api:mcp.read'])).toBeNull();
  });

  it('refuses credential and UTS account scopes', () => {
    expect(refusal(['uts:pats.manage'])).toBe('uts:pats.manage');
    expect(refusal(['uts:security.read'])).toBe('uts:security.read');
  });

  it('refuses a scope no first-party web client may hold', () => {
    expect(refusal(['kilo-api:organizations.read'])).toBe('kilo-api:organizations.read');
    expect(refusal(['kilo-gateway:inference'])).toBe('kilo-gateway:inference');
  });

  it('needs the organization a scope asks for', () => {
    const orgScope = 'git-token-service:bitbucket.repositories.read';
    expect(refusal([orgScope])).toBe(orgScope);
    expect(refusal([orgScope], ORG)).toBeNull();
  });

  it('refuses an account-only scope bound to an organization', () => {
    const accountScope = 'session-ingest:instances.read';
    expect(refusal([accountScope])).toBeNull();
    expect(refusal([accountScope], ORG)).toBe(accountScope);
  });

  it('refuses an unregistered scope', () => {
    expect(refusal(['cloud-agent-next:unknown'])).toBe('cloud-agent-next:unknown');
  });
});
