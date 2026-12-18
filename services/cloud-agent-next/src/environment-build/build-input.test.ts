import type { EnvironmentBuildInput } from '@kilocode/cloud-agent-profile';
import { describe, expect, it } from 'vitest';
import { buildInputRecordOf } from './build-input.js';
import type { EnvironmentBuildTarget } from './target.js';

const input: EnvironmentBuildInput = {
  reference: {
    environmentId: '11111111-1111-4111-8111-111111111111',
    owner: { type: 'organization', id: '22222222-2222-4222-8222-222222222222' },
    configurationRevision: 1,
    repository: { platform: 'github', repoFullName: 'acme/widgets' },
  },
  repoFullName: 'acme/widgets',
  commands: ['pnpm install'],
  plainVars: {},
  encryptedSecrets: {},
  sandboxAllocation: null,
  egressMode: 'allowlist',
  egressAllowlist: ['registry.npmjs.org'],
};

describe('buildInputRecordOf', () => {
  it('pins the egress policy for a Containers build so the builder enforces it', () => {
    const target: EnvironmentBuildTarget = {
      provider: 'cloudflare-containers',
      instance: 'standard-4',
    };
    expect(buildInputRecordOf(input, target).egressPolicy).toEqual({
      egressMode: 'allowlist',
      egressAllowlist: ['registry.npmjs.org'],
    });
  });

  it('pins the egress policy for an AWS build, which enforces it in the customer VPC', () => {
    const target = { provider: 'aws-ec2' } as EnvironmentBuildTarget;
    expect(buildInputRecordOf(input, target).egressPolicy).toEqual({
      egressMode: 'allowlist',
      egressAllowlist: ['registry.npmjs.org'],
    });
  });

  it.each([undefined, null])('omits the egress policy when egress mode is %j', egressMode => {
    const target: EnvironmentBuildTarget = {
      provider: 'cloudflare-containers',
      instance: 'standard-4',
    };
    const record = buildInputRecordOf({ ...input, egressMode }, target);
    expect(record).not.toHaveProperty('egressPolicy');
  });
});
