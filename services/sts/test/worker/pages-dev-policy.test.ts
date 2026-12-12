import { describe, expect, it } from 'vitest';
import { policyIndex } from '../../src/policy';
import { bundleFolder, policyFileProblems } from '../../src/policy/schema';

// The pages-dev Worker reads three names over its STS binding and calls the web app's pages-auth
// routes with its own scoped STS tokens (U1), not a shared deployment secret.
describe('shipped pages-dev policy', () => {
  it('grants the three bundle names and the two pages-auth web scopes in production only', () => {
    const policy = policyIndex.get('production', 'pages-dev');
    expect(policy).toMatchObject({
      workload: 'pages-dev',
      environments: ['production'],
      identity: { kind: 'worker-binding' },
      secrets: [
        'NOTEBOOK_CLOUD_APP_SESSION_KEYS',
        'PAGES_SLACK_BOT_TOKEN',
        'PAGES_SLACK_SIGNING_SECRET',
      ],
      audiences: ['web'],
      scopes: ['web:pages-auth.exchange', 'web:pages-auth.organization-members.read'],
      dynamic: [],
      environmentGrants: {},
    });
    if (policy === null) throw new Error('pages-dev is not served in production');
    expect(policy.aliases).toBeUndefined();
    expect(policyFileProblems(policy)).toEqual([]);
    expect(bundleFolder(policy)).toEqual({ root: '/workloads', path: '/workloads/pages-dev' });
    expect(policyIndex.get('development', 'pages-dev')).toBeNull();
  });
});
