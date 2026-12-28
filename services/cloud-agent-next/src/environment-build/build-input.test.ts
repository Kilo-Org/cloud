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
  it('pins the egress policy for a Containers build too', () => {
    const target: EnvironmentBuildTarget = {
      provider: 'cloudflare-containers',
      instance: 'standard-4',
    };
    expect(buildInputRecordOf(input, target).egressPolicy).toEqual({
      egressMode: 'allowlist',
      egressAllowlist: ['registry.npmjs.org'],
    });
  });

  it('omits the egress policy when the input leaves egress mode unspecified', () => {
    const target: EnvironmentBuildTarget = {
      provider: 'cloudflare-containers',
      instance: 'standard-4',
    };
    const unrestricted = { ...input };
    delete unrestricted.egressMode;
    delete unrestricted.egressAllowlist;
    expect(buildInputRecordOf(unrestricted, target)).not.toHaveProperty('egressPolicy');
  });

  it('pins the egress policy for an AWS build, which enforces it in the customer VPC', () => {
    const target = { provider: 'aws-ec2' } as EnvironmentBuildTarget;
    expect(buildInputRecordOf(input, target).egressPolicy).toEqual({
      egressMode: 'allowlist',
      egressAllowlist: ['registry.npmjs.org'],
    });
  });
});
