import {
  AI_ATTRIBUTION_IDENTITY_READ_SCOPE,
  SANDBOX_V1_SCOPES,
  orgMemberRoleAllowsScope,
  readSandboxV1Allowlist,
  UTS_WORKFLOW_PURPOSES,
  UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { roleAllowsScope, workflowGrantScopeRefusal } from '../../src/scopes/policy';
import { workSourceRoleAllowed } from '../../src/workflow-grants/work-source-store';
import {
  WorkflowTokenPolicySchema,
  factoryGrantBinding,
  factoryWorkflowBinding,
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

  it('admits Factory only for its one exact Sandbox use scope', () => {
    const factory = {
      workload: 'factory',
      purpose: 'factory-workflow',
      scopes: [SANDBOX_V1_SCOPES.use],
    };
    expect(load([policy, factory])).toEqual({ status: 'on', policies: [policy, factory] });
    for (const edit of [
      { workload: 'web' },
      { purpose: 'code-review' },
      { scopes: [SCOPE] },
      { scopes: [SANDBOX_V1_SCOPES.config] },
      { scopes: [...factory.scopes, SANDBOX_V1_SCOPES.read] },
      { scopes: [...factory.scopes, ...factory.scopes] },
    ])
      expect(load([{ ...factory, ...edit }]).status).toBe('misconfigured');
  });

  it('rejects drift in persisted Factory grants, even when a policy still permits use', () => {
    const factory = {
      workspaceId: crypto.randomUUID(),
      workflowId: crypto.randomUUID(),
      activationVersion: crypto.randomUUID(),
      repository: 'kilo-org/fixture',
    };
    const grant = {
      environment: 'development' as const,
      sandboxV1EnabledIds: readSandboxV1Allowlist('user'),
      purpose: 'factory-workflow',
      requestingWorkload: 'factory',
      accountId: 'user',
      scopes: [SANDBOX_V1_SCOPES.use],
      orgId: ORG,
      factory,
    };
    expect(factoryWorkflowBinding(grant)).toEqual(factory);
    expect(
      factoryWorkflowBinding({ ...grant, sandboxV1EnabledIds: readSandboxV1Allowlist(ORG) })
    ).toEqual(factory);
    for (const edit of [
      { purpose: 'git-forge' },
      { requestingWorkload: 'web' },
      { environment: 'production' as const },
      { orgId: null },
      { orgId: '' },
      { accountId: 'other' },
      { sandboxV1EnabledIds: undefined },
      { scopes: [SANDBOX_V1_SCOPES.config] },
      { scopes: [...grant.scopes, SCOPE] },
      { factory: null },
      { factory: { ...factory, repository: 'https://github.com/org/repo' } },
    ])
      expect(factoryWorkflowBinding({ ...grant, ...edit })).toBeNull();
    const rolledBack = { ...grant, sandboxV1EnabledIds: undefined };
    expect(factoryWorkflowBinding(rolledBack)).toBeNull();
    expect(factoryGrantBinding(rolledBack)).toEqual(factory);
    expect(factoryGrantBinding({ ...rolledBack, orgId: '' })).toBeNull();
    expect(factoryGrantBinding({ ...rolledBack, requestingWorkload: 'web' })).toBeNull();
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

  it('refuses a scope that forbids an organization binding when bound to an organization', () => {
    const entry = utsScopeEntry(SCOPE);
    if (entry === null) throw new Error('the test scope is not registered');
    const registry = (scope: string) =>
      scope === SCOPE ? { ...entry, forbidsOrgClaim: true as const } : utsScopeEntry(scope);
    expect(workflowGrantScopeRefusal([SCOPE], ORG, registry)).toBe(SCOPE);
    expect(workflowGrantScopeRefusal([SCOPE], null, registry)).toBeNull();
  });

  it('refuses an unregistered scope', () => {
    expect(refusal(['cloud-agent-next:unknown'])).toBe('cloud-agent-next:unknown');
  });
});

describe('organization role admission', () => {
  it('centralizes org_member scope role matching', () => {
    const entry = utsScopeEntry(AI_ATTRIBUTION_IDENTITY_READ_SCOPE);
    if (entry === null) throw new Error('the attribution scope is not registered');
    expect(orgMemberRoleAllowsScope(entry, 'owner')).toBe(true);
    expect(orgMemberRoleAllowsScope(entry, 'member')).toBe(true);
    expect(orgMemberRoleAllowsScope(entry, 'admin')).toBe(false);
    expect(orgMemberRoleAllowsScope(entry, null)).toBe(false);
    expect(roleAllowsScope(entry, 'owner')).toBe(true);
    expect(roleAllowsScope(entry, 'admin')).toBe(false);
    expect(roleAllowsScope(entry, null)).toBe(false);

    const any = utsScopeEntry('cloud-agent-next:webhook.creator.execute');
    if (any === null) throw new Error('the webhook scope is not registered');
    expect(roleAllowsScope(any, null)).toBe(true);
    expect(roleAllowsScope(any, 'member')).toBe(true);

    const personal = utsScopeEntry(SCOPE);
    if (personal === null) throw new Error('the session scope is not registered');
    expect(roleAllowsScope(personal, null)).toBe(true);
  });

  it('centralizes work-source role admission across principals', () => {
    expect(workSourceRoleAllowed('billing_manager', 'security_actor', null, false)).toBe(true);
    expect(workSourceRoleAllowed('billing_manager', 'webhook_bot', null, false)).toBe(false);
    expect(workSourceRoleAllowed('member', 'webhook_bot', null, false)).toBe(false);
    expect(workSourceRoleAllowed('member', 'session', null, false)).toBe(false);
    expect(workSourceRoleAllowed('member', 'session', null, true)).toBe(true);
    expect(workSourceRoleAllowed('admin', 'webhook_bot', null, false)).toBe(true);
    expect(
      workSourceRoleAllowed('admin', 'session', AI_ATTRIBUTION_IDENTITY_READ_SCOPE, true)
    ).toBe(false);
    expect(
      workSourceRoleAllowed('owner', 'session', AI_ATTRIBUTION_IDENTITY_READ_SCOPE, true)
    ).toBe(true);
  });
});
