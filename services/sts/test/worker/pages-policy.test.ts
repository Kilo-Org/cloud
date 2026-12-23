import { describe, expect, it } from 'vitest';
import { policyIndex } from '../../src/policy';
import { bundleFolder, policyFileProblems } from '../../src/policy/schema';

// The production pages Worker reads NOTEBOOK_CLOUD_APP_SESSION_KEYS over its STS binding and calls
// the web app's pages-auth routes with its own scoped STS tokens (U1), not a shared deployment secret.
describe('shipped pages policy', () => {
  it('grants the session keyring and the two pages-auth web scopes in production only', () => {
    const policy = policyIndex.get('production', 'pages');
    expect(policy).toMatchObject({
      workload: 'pages',
      environments: ['production'],
      identity: { kind: 'worker-binding' },
      secrets: ['NOTEBOOK_CLOUD_APP_SESSION_KEYS'],
      audiences: ['web'],
      scopes: ['web:pages-auth.exchange', 'web:pages-auth.organization-members.read'],
      dynamic: [],
      environmentGrants: {},
    });
    if (policy === null) throw new Error('pages is not served in production');
    expect(policy.aliases).toBeUndefined();
    expect(policyFileProblems(policy)).toEqual([]);
    expect(bundleFolder(policy)).toEqual({ root: '/workloads', path: '/workloads/pages' });
    expect(policyIndex.get('development', 'pages')).toBeNull();
  });
});
