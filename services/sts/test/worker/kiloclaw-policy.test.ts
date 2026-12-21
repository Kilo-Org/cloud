import { describe, expect, it } from 'vitest';
import { policyIndex } from '../../src/policy';
import { bundleFolder, policyFileProblems } from '../../src/policy/schema';

// The kiloclaw Worker mints scoped STS tokens over its `STS` binding for its two web-app
// internal calls (instance-ready, scheduled-action side effects) and reads no bundle secrets.
describe('shipped kiloclaw policy', () => {
  it('grants exactly the two web kiloclaw scopes and no secrets in production only', () => {
    const policy = policyIndex.get('production', 'kiloclaw');
    expect(policy).toMatchObject({
      workload: 'kiloclaw',
      environments: ['production'],
      identity: { kind: 'worker-binding' },
      secrets: [],
      audiences: ['web', 'kilo-chat'],
      scopes: [
        'web:kiloclaw.instance-ready.write',
        'web:kiloclaw.scheduled-actions.write',
        'kilo-chat:sandbox.destroy',
      ],
      dynamic: [],
      environmentGrants: {},
    });
    if (policy === null) throw new Error('kiloclaw is not served in production');
    expect(policy.aliases).toBeUndefined();
    expect(policyFileProblems(policy)).toEqual([]);
    expect(bundleFolder(policy)).toEqual({ root: '/workloads', path: '/workloads/kiloclaw' });
    expect(policyIndex.get('development', 'kiloclaw')).toBeNull();
  });
});
