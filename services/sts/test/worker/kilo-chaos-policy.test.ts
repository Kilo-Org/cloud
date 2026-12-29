import { describe, expect, it } from 'vitest';
import { policyIndex } from '../../src/policy';
import { policyFileProblems } from '../../src/policy/schema';

// Only the kilo-chaos workload holds the Chaos sign-in exchange scope; the web app keeps its
// production client registration disabled by default until the hosted gate approves it.
describe('shipped kilo-chaos policy', () => {
  it('grants only the chaos-auth exchange scope in production', () => {
    const policy = policyIndex.get('production', 'kilo-chaos');
    expect(policy).toMatchObject({
      workload: 'kilo-chaos',
      environments: ['production'],
      identity: { kind: 'worker-binding' },
      secrets: [],
      audiences: ['web'],
      scopes: ['web:chaos-auth.exchange'],
      dynamic: [],
      environmentGrants: {},
    });
    if (policy === null) throw new Error('kilo-chaos is not served in production');
    expect(policy.aliases).toBeUndefined();
    expect(policyFileProblems(policy)).toEqual([]);
    expect(policyIndex.get('development', 'kilo-chaos')).toBeNull();
  });

  it('grants the chaos-auth exchange scope to no other workload', () => {
    const holders = policyIndex
      .all()
      .filter(
        policy =>
          policy.environments.includes('production') &&
          policy.scopes.includes('web:chaos-auth.exchange')
      )
      .map(policy => policy.workload);
    expect(holders).toEqual(['kilo-chaos']);
  });
});
